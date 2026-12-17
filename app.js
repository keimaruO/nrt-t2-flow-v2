(() => {
  "use strict";

  const DATA_URL = "./data/flights_by_date.json";
  const STORAGE_KEYS = {
    params: "nrt_t2_flow_v2_2_params",
    actuals: "nrt_t2_flow_v2_actuals",
    profile: "nrt_t2_flow_v2_profile",
    taxInclusive: "nrt_t2_flow_v2_tax_incl",
  };

  const TAX_RATE = 0.10;

  // Operating-hour (07:30–21:30 L.O.) & meal-time appetite multiplier
  // 06:00 and 22:00 are outside JAPAN FOOD HALL operating hours (0.00)
  const HOUR_APPETITE = {
    6: 0.00,
    7: 0.35,  // 07:30 open (half hour, light morning appetite)
    8: 0.65,
    9: 0.78,
    10: 0.90,
    11: 1.08,
    12: 1.15,
    13: 1.15,
    14: 1.12,
    15: 1.08,
    16: 1.05,
    17: 1.15,
    18: 1.18,
    19: 1.15,
    20: 1.05,
    21: 0.55, // 21:30 L.O. (half hour)
    22: 0.00,
  };

  // Default parameters (calibrated to real store benchmarks: avg 160-180M JPY, peak 200-220M JPY; no day-of-week multipliers)
  const DEFAULT_PARAMS = {
    baseLoadFactor: 0.80,
    baseFhRate: 0.22,
    baseRamenShare: 0.32,
    avgPartySize: 1.28,
    bowlsPerGroup: 1.25,
    avgCheck: 3589, // 税抜ベース（税込+10%で ¥3,948/組）
    registerCapacity: 80,
    storeCalib: 0.45,
  };

  // Meal timing distribution kernels (minutes before effective departure)
  const TIMING_PROFILES = {
    A: {
      name: "A・早め (90–210分前)",
      weights: [
        { offsetMin: 210, w: 0.14 },
        { offsetMin: 180, w: 0.26 },
        { offsetMin: 150, w: 0.26 },
        { offsetMin: 120, w: 0.20 },
        { offsetMin: 90, w: 0.10 },
        { offsetMin: 60, w: 0.04 },
      ],
    },
    B: {
      name: "B・通常 (45–180分前・推奨)",
      weights: [
        { offsetMin: 180, w: 0.10 },
        { offsetMin: 150, w: 0.20 },
        { offsetMin: 120, w: 0.28 },
        { offsetMin: 90, w: 0.24 },
        { offsetMin: 60, w: 0.14 },
        { offsetMin: 30, w: 0.04 },
      ],
    },
    C: {
      name: "C・遅め (30–120分前)",
      weights: [
        { offsetMin: 120, w: 0.12 },
        { offsetMin: 90, w: 0.32 },
        { offsetMin: 60, w: 0.38 },
        { offsetMin: 30, w: 0.18 },
      ],
    },
  };

  // Built-in 2026–2027 domestic & inbound holiday calendar (load factor proxy, no external API)
  const HOLIDAY_PERIODS = [
    { start: "2026-07-25", end: "2026-08-18", mult: 1.15, label: "夏季・お盆繁忙期" },
    { start: "2027-07-25", end: "2027-08-18", mult: 1.15, label: "夏季・お盆繁忙期" },
    { start: "2026-09-24", end: "2026-09-27", mult: 1.15, label: "韓国 秋夕連休" },
    { start: "2027-09-14", end: "2027-09-16", mult: 1.15, label: "韓国 秋夕連休" },
    { start: "2026-10-01", end: "2026-10-07", mult: 1.20, label: "中国 国慶節" },
    { start: "2027-10-01", end: "2027-10-07", mult: 1.20, label: "中国 国慶節" },
    { start: "2026-12-23", end: "2027-01-04", mult: 1.18, label: "クリスマス・年末年始" },
    { start: "2027-02-05", end: "2027-02-13", mult: 1.22, label: "中国春節(9連休)・韓国旧正月" },
    { start: "2027-04-03", end: "2027-04-05", mult: 1.08, label: "中国 清明節" },
    { start: "2027-04-29", end: "2027-05-05", mult: 1.16, label: "日本GW・中国労働節" },
  ];

  // Built-in store actual benchmarks
  const BUILTIN_BENCHMARKS = [
    {
      date: "2026-07-29",
      groups: 516,
      bowls: Math.round(516 * 1.25),
      avgCheck: 3589,
      note: "内蔵ベンチマーク（複峰型：14時74組 / 15時81組 / 18時58組）",
      builtin: true,
    },
    {
      date: "2026-07-30",
      groups: 487,
      bowls: Math.round(487 * 1.25),
      avgCheck: 3589,
      note: "内蔵ベンチマーク（13–16時高止まり型）",
      builtin: true,
    },
  ];

  const LONG_HAUL_REGIONS = new Set(["北米", "欧州", "オセアニア"]);
  const MIDDLE_EAST_CODES = new Set(["DXB", "DOH", "AUH", "RUH", "JED", "MCT", "BAH", "KWI"]);
  const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"];

  const state = {
    dataset: null,
    gatePriors: { byCode: new Map(), byAirline: new Map() },
    selectedDate: null,
    profile: loadProfile(),
    params: loadParams(),
    actuals: loadActuals(),
    taxInclusive: loadTaxInclusive(),
    actual16Man: null,
    latestForecast: null,
    selectedHour: null,
    activeTab: "forecast",
  };

  function loadTaxInclusive() {
    const saved = localStorage.getItem(STORAGE_KEYS.taxInclusive);
    return saved === null ? true : saved === "1";
  }

  function taxMult() {
    return state.taxInclusive ? 1 + TAX_RATE : 1.0;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function buildGatePriors(datesMap) {
    const codeAcc = new Map();
    const airAcc = new Map();
    for (const entry of Object.values(datesMap || {})) {
      for (const f of entry.flights || []) {
        const g = Number(f.gate);
        if (!g || Number.isNaN(g)) continue;
        let w = null;
        if (g >= 61 && g <= 75) w = 1.15;
        else if (g >= 81 && g <= 99) w = 0.78;
        if (w == null) continue;
        if (f.code) {
          const prev = codeAcc.get(f.code) || { sum: 0, n: 0 };
          prev.sum += w;
          prev.n += 1;
          codeAcc.set(f.code, prev);
        }
        const ac = f.airlineCode || (f.code || "").slice(0, 2);
        if (ac) {
          const prev = airAcc.get(ac) || { sum: 0, n: 0 };
          prev.sum += w;
          prev.n += 1;
          airAcc.set(ac, prev);
        }
      }
    }
    const byCode = new Map();
    for (const [k, v] of codeAcc.entries()) byCode.set(k, v.sum / v.n);
    const byAirline = new Map();
    for (const [k, v] of airAcc.entries()) byAirline.set(k, v.sum / v.n);
    return { byCode, byAirline };
  }

  function loadProfile() {
    const saved = localStorage.getItem(STORAGE_KEYS.profile);
    return saved && TIMING_PROFILES[saved] ? saved : "B";
  }

  function loadParams() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.params);
      if (raw) {
        return { ...DEFAULT_PARAMS, ...JSON.parse(raw) };
      }
    } catch (_) {}
    return { ...DEFAULT_PARAMS };
  }

  function saveParams() {
    localStorage.setItem(STORAGE_KEYS.params, JSON.stringify(state.params));
  }

  function loadActuals() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.actuals);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return [];
  }

  function saveActuals() {
    localStorage.setItem(STORAGE_KEYS.actuals, JSON.stringify(state.actuals));
  }

  function getHolidayInfo(dateStr) {
    if (!dateStr) return { mult: 1.0, label: null };
    let best = { mult: 1.0, label: null };
    for (const p of HOLIDAY_PERIODS) {
      if (dateStr >= p.start && dateStr <= p.end && p.mult > best.mult) {
        best = { mult: p.mult, label: p.label };
      }
    }
    return best;
  }

  function getJstDateString(offsetDays = 0) {
    const now = new Date();
    const jstMs = now.getTime() + 9 * 3600 * 1000 + offsetDays * 86400 * 1000;
    const d = new Date(jstMs);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatDateShort(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const wd = WEEKDAYS_JA[dt.getUTCDay()];
    return `${m}/${d}(${wd})`;
  }

  function parseHHMM(str) {
    if (!str) return null;
    const m = String(str).match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function formatMinToHHMM(totalMin) {
    const wrapped = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    const h = String(Math.floor(wrapped / 60)).padStart(2, "0");
    const m = String(wrapped % 60).padStart(2, "0");
    return `${h}:${m}`;
  }

  function getGateInfo(flight) {
    const gate = flight?.gate;
    if (gate != null && !Number.isNaN(Number(gate))) {
      const g = Number(gate);
      if (g >= 61 && g <= 75) {
        return { zone: "MAIN", label: `本館 ${g}`, weight: 1.15, inferred: false };
      }
      if (g >= 81 && g <= 99) {
        return { zone: "SAT", label: `サテライト ${g}`, weight: 0.78, inferred: false };
      }
      return { zone: "OTHER", label: `G${g}`, weight: 1.0, inferred: false };
    }
    // Use historical flight-code or airline gate-zone prior to avoid +6% bias on tomorrow/day-after-tomorrow
    const codeW = flight?.code ? state.gatePriors.byCode.get(flight.code) : undefined;
    const ac = flight?.airlineCode || (flight?.code || "").slice(0, 2);
    const airW = ac ? state.gatePriors.byAirline.get(ac) : undefined;
    const estW = codeW ?? airW ?? 0.95;
    if (estW >= 1.05) {
      return { zone: "MAIN", label: "未定(本館傾向)", weight: estW, inferred: true };
    }
    if (estW <= 0.88) {
      return { zone: "SAT", label: "未定(サテ傾向)", weight: estW, inferred: true };
    }
    return { zone: "UNKNOWN", label: "未定(T2平均)", weight: estW, inferred: true };
  }

  function isLongHaulFlight(f) {
    return (
      LONG_HAUL_REGIONS.has(f.region) ||
      Boolean(f.middleEast) ||
      MIDDLE_EAST_CODES.has((f.destCode || "").toUpperCase())
    );
  }

  /**
   * Core physics-consistent forecast engine (v2.2, no day-of-week multipliers).
   * - Respects JAPAN FOOD HALL operating window (07:30–21:30 L.O.) & meal-time appetite
   * - Uses flight/airline gate-zone priors when gates are unpublished
   * - Guarantees exact arithmetic consistency (daily totals === sum of hourly buckets)
   * - Enforces physical invariant everywhere: seats >= pax >= fhVisitors >= ramenVisitors >= groups
   */
  function computeForecast(flights, dateStr, params, profileKey) {
    const holiday = getHolidayInfo(dateStr);
    const loadFactor = clamp(params.baseLoadFactor * holiday.mult, 0.55, 0.96);
    const kernel = TIMING_PROFILES[profileKey]?.weights || TIMING_PROFILES.B.weights;
    const safeStoreCalib = clamp(params.storeCalib, 0.30, 1.35);
    const safePartySize = Math.max(1.0, Number(params.avgPartySize || 1.28));

    const hours = {};
    for (let h = 7; h <= 21; h++) {
      hours[h] = {
        hour: h,
        seats: 0,
        pax: 0,
        fhVisitors: 0,
        ramenVisitors: 0,
        groups: 0,
        bowls: 0,
        bowlsMin: 0,
        bowlsMax: 0,
        sales: 0,
        salesExcl: 0,
        salesIncl: 0,
        loadRate: 0,
        invariantOk: true,
        topFlights: [],
      };
    }

    const enrichedFlights = [];
    const majorDelays = [];
    let activeCount = 0;
    let canceledCount = 0;
    let delayedCount = 0;
    let knownGateCount = 0;

    for (const f of flights) {
      const depMin = parseHHMM(f.time);
      const gateInfo = getGateInfo(f);
      const longHaul = isLongHaulFlight(f);
      const delayMin = Math.max(0, Number(f.delay || 0));
      const effectiveDepMin = depMin != null ? depMin + delayMin : null;

      if (f.canceled || depMin == null) {
        canceledCount += 1;
        enrichedFlights.push({
          ...f,
          effectiveTime: f.time,
          gateInfo,
          longHaul,
          carrierWeight: f.lcc ? 1.25 : longHaul ? 1.12 : 1.0,
          delayBoost: 1.0,
          pax: 0,
          fhVisitors: 0,
          ramenVisitors: 0,
          groups: 0,
        });
        continue;
      }

      activeCount += 1;
      if (!gateInfo.inferred) knownGateCount += 1;
      if (delayMin >= 15) delayedCount += 1;

      const seats = Math.max(0, Number(f.seats || 0));
      const pax = Math.min(seats, seats * loadFactor);
      const gateWeight = gateInfo.weight;
      const carrierWeight = f.lcc ? 1.25 : longHaul ? 1.12 : 1.0;
      const delayBoost = delayMin >= 120 ? 1.30 : delayMin >= 60 ? 1.18 : 1.0;

      const baseFhCapture = clamp(
        params.baseFhRate * gateWeight * carrierWeight * delayBoost * safeStoreCalib,
        0.08,
        0.58
      );
      const ramenShare = clamp(
        params.baseRamenShare * (longHaul ? 1.08 : 1.0),
        0.10,
        0.60
      );

      let fFh = 0;
      let fRamen = 0;
      let fGroups = 0;

      // Distribute strictly across operating hours (07:30–21:30, 365 days)
      for (const k of kernel) {
        const mealMin = effectiveDepMin - k.offsetMin;
        const mealHour = Math.floor(mealMin / 60);
        if (mealHour < 7 || mealHour > 21) continue;
        const appetite = HOUR_APPETITE[mealHour] ?? 0;
        const wSeats = seats * k.w;
        const wPax = pax * k.w;
        const bucket = hours[mealHour];

        const effCapture = clamp(baseFhCapture * appetite, 0, 0.58);
        const wFh = Math.min(wPax, wPax * effCapture);
        const wRamen = Math.min(wFh, wFh * ramenShare);
        const wGroups = Math.min(wRamen, wRamen / safePartySize);

        bucket.seats += wSeats;
        bucket.pax += wPax;
        bucket.fhVisitors += wFh;
        bucket.ramenVisitors += wRamen;
        bucket.groups += wGroups;
        if (wGroups > 0.05) {
          bucket.topFlights.push({
            code: f.code,
            dest: f.dest,
            time: formatMinToHHMM(effectiveDepMin),
            contrib: wGroups,
          });
        }
        fFh += wFh;
        fRamen += wRamen;
        fGroups += wGroups;
      }

      if (delayMin >= 60) {
        majorDelays.push({
          code: f.code,
          dest: f.dest,
          origTime: f.time,
          effTime: formatMinToHHMM(effectiveDepMin),
          delay: delayMin,
          groups: fGroups,
        });
      }

      enrichedFlights.push({
        ...f,
        effectiveTime: formatMinToHHMM(effectiveDepMin),
        gateInfo,
        longHaul,
        carrierWeight,
        delayBoost,
        pax,
        fhVisitors: fFh,
        ramenVisitors: fRamen,
        groups: fGroups,
      });
    }

    const hourlyList = [];
    let totalSeats = 0;
    let totalPax = 0;
    let totalFh = 0;
    let totalRamen = 0;
    let totalGroups = 0;
    let peakHour = null;
    let maxLoadRate = 0;
    let allHourlyInvariantsOk = true;

    const bowlsPerGroup = Math.max(1.0, Number(params.bowlsPerGroup || 1.25));
    const minBpg = Math.max(1.0, bowlsPerGroup - 0.10);
    const maxBpg = bowlsPerGroup + 0.18;
    const avgCheck = Math.max(500, Number(params.avgCheck || 3589));
    const regCap = Math.max(20, Number(params.registerCapacity || 80));

    let cp16Groups = 0;
    let cp16Bowls = 0;
    let cp16SalesExcl = 0;

    for (let h = 7; h <= 21; h++) {
      const b = hours[h];
      b.bowls = b.groups * bowlsPerGroup;
      b.bowlsMin = b.groups * minBpg;
      b.bowlsMax = b.groups * maxBpg;
      b.sales = b.groups * avgCheck;
      b.salesExcl = b.sales;
      b.salesIncl = b.sales * (1 + TAX_RATE);
      b.loadRate = (b.groups / regCap) * 100;
      b.invariantOk =
        b.seats + 1e-6 >= b.pax &&
        b.pax + 1e-6 >= b.fhVisitors &&
        b.fhVisitors + 1e-6 >= b.ramenVisitors &&
        b.ramenVisitors + 1e-6 >= b.groups;
      if (!b.invariantOk) allHourlyInvariantsOk = false;

      totalSeats += b.seats;
      totalPax += b.pax;
      totalFh += b.fhVisitors;
      totalRamen += b.ramenVisitors;
      totalGroups += b.groups;

      if (h <= 15) {
        cp16Groups += b.groups;
        cp16Bowls += b.bowls;
        cp16SalesExcl += b.salesExcl;
      }

      const map = new Map();
      for (const tf of b.topFlights) {
        const prev = map.get(tf.code);
        if (prev) prev.contrib += tf.contrib;
        else map.set(tf.code, { ...tf });
      }
      b.topFlights = [...map.values()].sort((a, c) => c.contrib - a.contrib).slice(0, 4);

      if (!peakHour || b.groups > peakHour.groups) peakHour = b;
      if (b.loadRate > maxLoadRate) maxLoadRate = b.loadRate;
      hourlyList.push(b);
    }

    const dailyInvariantOk =
      totalSeats + 1e-6 >= totalPax &&
      totalPax + 1e-6 >= totalFh &&
      totalFh + 1e-6 >= totalRamen &&
      totalRamen + 1e-6 >= totalGroups &&
      allHourlyInvariantsOk;

    const totalBowls = totalGroups * bowlsPerGroup;
    const totalBowlsMin = totalGroups * minBpg;
    const totalBowlsMax = totalGroups * maxBpg;
    const totalSalesExcl = totalGroups * avgCheck;
    const totalSalesIncl = totalSalesExcl * (1 + TAX_RATE);
    const cp16SalesIncl = cp16SalesExcl * (1 + TAX_RATE);

    return {
      date: dateStr,
      holiday,
      loadFactor,
      activeCount,
      canceledCount,
      delayedCount,
      knownGateCount,
      majorDelays,
      totals: {
        seats: totalSeats,
        pax: totalPax,
        fhVisitors: totalFh,
        ramenVisitors: totalRamen,
        groups: totalGroups,
        bowls: totalBowls,
        bowlsMin: totalBowlsMin,
        bowlsMax: totalBowlsMax,
        sales: totalSalesExcl,
        salesExcl: totalSalesExcl,
        salesIncl: totalSalesIncl,
      },
      checkpoint16: {
        groups: cp16Groups,
        bowls: cp16Bowls,
        salesExcl: cp16SalesExcl,
        salesIncl: cp16SalesIncl,
        sharePct: totalGroups > 0 ? (cp16Groups / totalGroups) * 100 : 0,
      },
      peakHour,
      maxLoadRate,
      invariantOk: dailyInvariantOk,
      hourly: hourlyList,
      flights: enrichedFlights,
    };
  }

  async function fetchDataset() {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) {
      throw new Error(`データ取得失敗 (HTTP ${res.status})`);
    }
    return await res.json();
  }

  function getTargetFourDates() {
    if (state.dataset?.meta?.targetDates?.length === 4) {
      return state.dataset.meta.targetDates;
    }
    return [-1, 0, 1, 2].map((o) => getJstDateString(o));
  }

  function renderDateControls() {
    const strip = document.getElementById("dateStrip");
    const targetDates = getTargetFourDates();
    const labels = ["昨日", "今日", "明日", "明後日"];
    const datesMap = state.dataset?.dates || {};

    strip.innerHTML = "";
    targetDates.forEach((d, idx) => {
      const entry = datesMap[d];
      const count = entry ? entry.flightCount : 0;
      const holiday = getHolidayInfo(d);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `date-chip ${state.selectedDate === d ? "active" : ""}`;
      btn.innerHTML = `
        <div class="date-chip-top">
          <span>${labels[idx] || ""}</span>
          ${holiday.label ? `<span class="date-chip-badge">${holiday.mult.toFixed(2)}×</span>` : ""}
        </div>
        <div class="date-chip-main num">${formatDateShort(d)}</div>
        <div class="date-chip-meta num">${count > 0 ? `${count}便` : "データなし"}</div>
      `;
      btn.addEventListener("click", () => selectDate(d, true));
      strip.appendChild(btn);
    });

    // History dropdown (up to 14 days)
    const select = document.getElementById("historyDateSelect");
    const allDates = Object.keys(datesMap).sort().reverse();
    select.innerHTML = "";
    for (const d of allDates) {
      const opt = document.createElement("option");
      opt.value = d;
      opt.textContent = `${d} (${formatDateShort(d)}) · ${datesMap[d].flightCount}便`;
      if (d === state.selectedDate) opt.selected = true;
      select.appendChild(opt);
    }
  }

  function renderHolidayBanner(holiday, loadFactor) {
    const wrap = document.getElementById("holidayBannerWrap");
    if (holiday.label) {
      wrap.innerHTML = `<span class="holiday-banner">連休繁忙期: ${holiday.label}（満席率係数 ${holiday.mult.toFixed(2)}× → 推定搭乗率 ${(loadFactor * 100).toFixed(1)}%）</span>`;
    } else {
      wrap.innerHTML = `<span style="font-weight:600;">通常期（連休係数 1.00× → 推定搭乗率 ${(loadFactor * 100).toFixed(1)}%）</span>`;
    }
  }

  function renderKPIs(fc) {
    const invBadge = document.getElementById("invariantBadge");
    const funnelPill = document.getElementById("funnelCheckPill");
    if (fc.invariantOk) {
      invBadge.className = "status-pill ok";
      invBadge.textContent = "● 物理整合性 OK";
      funnelPill.className = "status-pill ok";
      funnelPill.textContent = "● 物理不変条件 100% 適合";
    } else {
      invBadge.className = "status-pill danger";
      invBadge.textContent = "▲ 物理整合性エラー";
      funnelPill.className = "status-pill danger";
      funnelPill.textContent = "▲ 物理不変条件 違反あり";
    }

    document.getElementById("kpiBowls").textContent = Math.round(fc.totals.bowls).toLocaleString();
    document.getElementById("kpiBowlsRange").textContent =
      `仕込みレンジ: ${Math.round(fc.totals.bowlsMin).toLocaleString()}〜${Math.round(fc.totals.bowlsMax).toLocaleString()}杯`;

    document.getElementById("kpiGroups").textContent = Math.round(fc.totals.groups).toLocaleString();
    document.getElementById("kpiPeakInfo").textContent = fc.peakHour
      ? `ピーク: ${String(fc.peakHour.hour).padStart(2, "0")}:00台 (${Math.round(fc.peakHour.groups)}組 / ${Math.round(fc.peakHour.bowls)}杯)`
      : "ピーク: —";

    const primarySales = state.taxInclusive ? fc.totals.salesIncl : fc.totals.salesExcl;
    const altSales = state.taxInclusive ? fc.totals.salesExcl : fc.totals.salesIncl;
    const unitCheckPrimary = Math.round(state.params.avgCheck * taxMult());
    const taxBtn = document.getElementById("taxToggleBtn");
    if (taxBtn) taxBtn.textContent = state.taxInclusive ? "税込 (+10%)" : "税抜表示";

    document.getElementById("kpiSalesLabel").textContent = state.taxInclusive
      ? "予測売上（税込 +10%）"
      : "予測売上（税抜）";
    document.getElementById("kpiSales").textContent = `¥${Math.round(primarySales).toLocaleString()}`;
    document.getElementById("kpiSalesAlt").textContent = state.taxInclusive
      ? `税抜 ¥${Math.round(altSales).toLocaleString()} · 単価¥${unitCheckPrimary.toLocaleString()}/組`
      : `税込 ¥${Math.round(altSales).toLocaleString()} · 単価¥${unitCheckPrimary.toLocaleString()}/組`;

    const salesTierEl = document.getElementById("kpiSalesTier");
    if (primarySales >= 2000000) {
      salesTierEl.innerHTML = `<span class="load-pill load-high">200万超・過去最大級(〜220万圏)</span>`;
    } else if (primarySales >= 1800000) {
      salesTierEl.innerHTML = `<span class="load-pill load-mid">混雑日レンジ (180〜200万)</span>`;
    } else if (primarySales >= 1600000) {
      salesTierEl.innerHTML = `<span class="load-pill load-low">通常平均レンジ (160〜180万)</span>`;
    } else {
      salesTierEl.innerHTML = `<span class="load-pill load-low">穏やかレンジ (〜160万)</span>`;
    }

    // 16:00 intermediate checkpoint card
    const cp = fc.checkpoint16;
    const cpPrimary = state.taxInclusive ? cp.salesIncl : cp.salesExcl;
    const cpAlt = state.taxInclusive ? cp.salesExcl : cp.salesIncl;
    document.getElementById("kpi16Sales").textContent = `¥${Math.round(cpPrimary).toLocaleString()}`;
    document.getElementById("kpi16SalesAlt").textContent = state.taxInclusive
      ? `(税抜 ¥${Math.round(cpAlt).toLocaleString()})`
      : `(税込 ¥${Math.round(cpAlt).toLocaleString()})`;
    document.getElementById("kpi16Meta").textContent =
      `16時時点累計: ${Math.round(cp.groups).toLocaleString()}組 / ${Math.round(cp.bowls).toLocaleString()}杯（日計の ${cp.sharePct.toFixed(0)}% · 対象${fc.activeCount}便）`;

    const cpBadgeWrap = document.getElementById("kpi16BadgeWrap");
    if (cpPrimary >= 1000000) {
      cpBadgeWrap.innerHTML = `
        <span class="load-pill load-high">混雑ペース（16時 100万到達圏）</span>
        <span class="kpi-sub">目安: 100万超 → 日計190〜220万警戒</span>`;
    } else if (cpPrimary >= 800000) {
      cpBadgeWrap.innerHTML = `
        <span class="load-pill load-mid">通常〜ちょい混み（16時 80万基準）</span>
        <span class="kpi-sub">目安: 80万前後 → 日計160〜180万圏</span>`;
    } else {
      cpBadgeWrap.innerHTML = `
        <span class="load-pill load-low">落ち着きペース（80万未満）</span>
        <span class="kpi-sub">目安: 通常80万 / 混雑100万</span>`;
    }

    const maxLoad = fc.maxLoadRate;
    document.getElementById("kpiMaxLoad").textContent = maxLoad.toFixed(0);
    const loadEl = document.getElementById("kpiLoadStatus");
    if (maxLoad >= 100) {
      loadEl.innerHTML = `<span class="load-pill load-high">2台稼働必須（上限超過）</span>`;
    } else if (maxLoad >= 85) {
      loadEl.innerHTML = `<span class="load-pill load-high">混雑ピーク（応援・2台推奨）</span>`;
    } else if (maxLoad >= 65) {
      loadEl.innerHTML = `<span class="load-pill load-mid">やや混雑（レジ1台で対応可）</span>`;
    } else {
      loadEl.innerHTML = `<span class="load-pill load-low">余裕あり（レジ1台標準）</span>`;
    }
  }

  function renderFunnel(fc) {
    const t = fc.totals;
    const base = Math.max(1, t.seats);
    const rows = [
      { label: "1. 総供給座席数", val: t.seats, unit: "席", pct: 100, color: "#1d3a5f" },
      { label: "2. 推定搭乗者数", val: t.pax, unit: "人", pct: (t.pax / base) * 100, color: "#2d5a8a" },
      { label: "3. FH来訪者数", val: t.fhVisitors, unit: "人", pct: (t.fhVisitors / base) * 100, color: "#4b7b9e" },
      { label: "4. 自店来店人数", val: t.ramenVisitors, unit: "人", pct: (t.ramenVisitors / base) * 100, color: "#d97706" },
      { label: "5. 会計組数", val: t.groups, unit: "組", pct: (t.groups / base) * 100, color: "#c85a17" },
    ];

    const container = document.getElementById("funnelList");
    container.innerHTML = rows
      .map(
        (r) => `
      <div class="funnel-row">
        <div class="funnel-label">${r.label}</div>
        <div class="funnel-track">
          <div class="funnel-fill" style="width:${Math.max(2, r.pct).toFixed(1)}%; background:${r.color};"></div>
        </div>
        <div class="funnel-val">${Math.round(r.val).toLocaleString()}${r.unit}<small>(${r.pct.toFixed(1)}%)</small></div>
      </div>`
      )
      .join("");
  }

  function renderHourlyChart(fc) {
    const svg = document.getElementById("hourlyChart");
    const W = 760;
    const H = 270;
    const pad = { top: 24, right: 20, bottom: 34, left: 44 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const regCap = Math.max(20, Number(state.params.registerCapacity || 80));
    const maxVal = Math.max(
      regCap * 1.15,
      ...fc.hourly.map((h) => Math.max(h.bowls, h.groups))
    );
    const yMax = Math.ceil(maxVal / 20) * 20;
    const yOf = (v) => pad.top + plotH - (v / yMax) * plotH;

    const stepX = plotW / fc.hourly.length;
    const barW = Math.max(8, stepX * 0.34);

    if (state.selectedHour == null && fc.peakHour) {
      state.selectedHour = fc.peakHour.hour;
    }

    let parts = [];
    // Horizontal gridlines
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const val = (yMax / ticks) * i;
      const y = yOf(val);
      parts.push(
        `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#e7e5dc" stroke-width="1"/>`
      );
      parts.push(
        `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#7b808d">${Math.round(val)}</text>`
      );
    }

    // Register 100% capacity line (80 groups/hr)
    const capY = yOf(regCap);
    parts.push(
      `<line x1="${pad.left}" y1="${capY}" x2="${W - pad.right}" y2="${capY}" stroke="#b91c1c" stroke-width="1.5" stroke-dasharray="5 4"/>`
    );
    parts.push(
      `<text x="${W - pad.right}" y="${capY - 5}" text-anchor="end" font-size="10.5" font-weight="700" fill="#b91c1c">レジ上限 ${regCap}組/時</text>`
    );

    // Bars per hour
    fc.hourly.forEach((b, idx) => {
      const cx = pad.left + idx * stepX + stepX / 2;
      const isSelected = state.selectedHour === b.hour;
      const gH = (b.groups / yMax) * plotH;
      const bowlH = (b.bowls / yMax) * plotH;

      if (isSelected) {
        parts.push(
          `<rect x="${pad.left + idx * stepX + 2}" y="${pad.top}" width="${stepX - 4}" height="${plotH}" rx="6" fill="rgba(200,90,23,0.09)"/>`
        );
      }

      // Groups bar (navy)
      parts.push(
        `<rect x="${cx - barW - 1}" y="${pad.top + plotH - gH}" width="${barW}" height="${Math.max(1, gH)}" rx="3" fill="${b.loadRate >= 85 ? "#b91c1c" : "#1d3a5f"}"/>`
      );
      // Bowls bar (amber)
      parts.push(
        `<rect x="${cx + 1}" y="${pad.top + plotH - bowlH}" width="${barW}" height="${Math.max(1, bowlH)}" rx="3" fill="#c85a17"/>`
      );

      // Value label on top of bowls bar if notable
      if (b.bowls >= 8) {
        parts.push(
          `<text x="${cx}" y="${Math.min(pad.top + plotH - Math.max(gH, bowlH) - 4, pad.top + plotH - 6)}" text-anchor="middle" font-size="10" font-weight="700" fill="#535865">${Math.round(b.bowls)}</text>`
        );
      }

      // X-axis label
      const xLbl = b.hour === 7 ? "7:30" : b.hour === 21 ? "21:00" : String(b.hour).padStart(2, "0");
      parts.push(
        `<text x="${cx}" y="${H - 12}" text-anchor="middle" font-size="11" font-weight="${isSelected ? "800" : "600"}" fill="${isSelected ? "#c85a17" : "#535865"}">${xLbl}</text>`
      );

      // Clickable hit target
      parts.push(
        `<rect class="chart-hit" data-hour="${b.hour}" x="${pad.left + idx * stepX}" y="${pad.top}" width="${stepX}" height="${plotH + 26}" fill="transparent" style="cursor:pointer;"/>`
      );
    });

    svg.innerHTML = parts.join("");
    svg.querySelectorAll(".chart-hit").forEach((el) => {
      el.addEventListener("click", () => {
        state.selectedHour = Number(el.getAttribute("data-hour"));
        renderHourlyChart(fc);
        renderHourInspector(fc);
      });
    });

    renderHourInspector(fc);
  }

  function formatHourRange(h) {
    if (h === 7) return "07:30〜07:59";
    if (h === 21) return "21:00〜21:30";
    const hh = String(h).padStart(2, "0");
    return `${hh}:00〜${hh}:59`;
  }

  function renderHourInspector(fc) {
    const box = document.getElementById("hourInspector");
    const b = fc.hourly.find((x) => x.hour === state.selectedHour) || fc.peakHour;
    if (!b) {
      box.textContent = "時間帯データがありません";
      return;
    }
    const flightChips = b.topFlights.length
      ? b.topFlights
          .map((tf) => `<span class="tag">${tf.code} ${tf.dest}(${tf.time})</span>`)
          .join("")
      : `<span class="tag">該当便なし</span>`;
    const hrSales = state.taxInclusive ? b.salesIncl : b.salesExcl;
    box.innerHTML = `
      <div>
        <strong>${formatHourRange(b.hour)}</strong>
        &nbsp;会計 <b>${Math.round(b.groups)}組</b> /
        杯数 <b>${Math.round(b.bowls)}杯</b> (${Math.round(b.bowlsMin)}〜${Math.round(b.bowlsMax)}) /
        売上${state.taxInclusive ? "(税込)" : "(税抜)"} <b>¥${Math.round(hrSales).toLocaleString()}</b> /
        レジ負荷 <b>${b.loadRate.toFixed(0)}%</b>
      </div>
      <div>主な寄与便: ${flightChips}</div>
    `;
  }

  function renderHourlyTable(fc) {
    const tbody = document.getElementById("hourlyTableBody");
    const peakHourNum = fc.peakHour ? fc.peakHour.hour : -1;
    tbody.innerHTML = fc.hourly
      .map((b) => {
        const loadCls =
          b.loadRate >= 85 ? "load-high" : b.loadRate >= 65 ? "load-mid" : "load-low";
        const rowSales = state.taxInclusive ? b.salesIncl : b.salesExcl;
        const rowLbl = b.hour === 7 ? "07:30〜" : b.hour === 21 ? "21:00–21:30" : `${String(b.hour).padStart(2, "0")}:00`;
        return `
        <tr class="${b.hour === peakHourNum ? "peak-row" : ""}">
          <td><strong>${rowLbl}</strong></td>
          <td>${Math.round(b.seats).toLocaleString()}</td>
          <td>${Math.round(b.pax).toLocaleString()}</td>
          <td>${Math.round(b.fhVisitors).toLocaleString()}</td>
          <td>${Math.round(b.ramenVisitors).toLocaleString()}</td>
          <td><strong>${Math.round(b.groups).toLocaleString()}</strong></td>
          <td><strong>${Math.round(b.bowls).toLocaleString()}</strong> <span style="color:#7b808d;">(${Math.round(b.bowlsMin)}–${Math.round(b.bowlsMax)})</span></td>
          <td>¥${Math.round(rowSales).toLocaleString()}</td>
          <td><span class="load-pill ${loadCls}">${b.loadRate.toFixed(0)}%</span></td>
          <td>${b.invariantOk ? '<span style="color:#157a3c;font-weight:800;">OK</span>' : '<span style="color:#b91c1c;font-weight:800;">NG</span>'}</td>
        </tr>`;
      })
      .join("");
  }

  function renderFlightsTable(fc) {
    const q = (document.getElementById("flightSearchInput").value || "").trim().toLowerCase();
    const regionVal = document.getElementById("regionFilter").value;
    const gateVal = document.getElementById("gateFilter").value;

    const filtered = fc.flights.filter((f) => {
      if (regionVal !== "ALL" && f.region !== regionVal) return false;
      if (gateVal === "MAIN" && f.gateInfo.zone !== "MAIN") return false;
      if (gateVal === "SAT" && f.gateInfo.zone !== "SAT") return false;
      if (gateVal === "LCC" && !f.lcc) return false;
      if (gateVal === "DELAY" && !(f.delay > 0)) return false;
      if (q) {
        const hay = `${f.code} ${f.airline} ${f.dest} ${f.destCode || ""} ${f.region} ${f.aircraft}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    document.getElementById("flightsSummaryText").textContent =
      `対象日 ${fc.date}：表示 ${filtered.length} / 全 ${fc.flights.length}便（有効 ${fc.activeCount}便・欠航 ${fc.canceledCount}便・遅延15分以上 ${fc.delayedCount}便）`;

    const tbody = document.getElementById("flightsTableBody");
    tbody.innerHTML = filtered
      .map((f) => {
        const gateTagCls =
          f.gateInfo.zone === "MAIN" ? "main-gate" : f.gateInfo.zone === "SAT" ? "sat-gate" : "";
        const timeCell =
          f.delay > 0
            ? `<strong>${f.effectiveTime}</strong> <span class="tag delay">+${f.delay}分</span><br/><small style="color:#7b808d;">定刻 ${f.time}</small>`
            : `<strong>${f.time}</strong>`;
        const badges = [
          f.lcc ? `<span class="tag lcc">LCC 1.25×</span>` : "",
          !f.lcc && f.longHaul ? `<span class="tag long">長距離 1.12×</span>` : "",
          f.delay >= 60 ? `<span class="tag delay">遅延 ${f.delayBoost.toFixed(2)}×</span>` : "",
          f.canceled ? `<span class="tag delay">欠航(除外)</span>` : "",
        ]
          .filter(Boolean)
          .join("");

        return `
        <tr class="${f.canceled ? "canceled-row" : ""}">
          <td>${timeCell}</td>
          <td style="text-align:left;"><strong>${f.code}</strong><br/><small style="color:#535865;">${f.airline}</small></td>
          <td style="text-align:left;">${f.dest} <small style="color:#7b808d;">(${f.region})</small></td>
          <td><span class="tag ${gateTagCls}">${f.gateInfo.label}</span></td>
          <td>${f.aircraft} / ${f.seats}席</td>
          <td style="text-align:left;">${badges || '<span class="tag">標準 1.00×</span>'}</td>
          <td>${Math.round(f.pax)}人</td>
          <td><strong>${f.groups.toFixed(1)}組</strong></td>
        </tr>`;
      })
      .join("");
  }

  function getAllActualRecords() {
    const userDates = new Set(state.actuals.map((a) => a.date));
    const merged = [
      ...state.actuals.map((a) => ({ ...a, builtin: false })),
      ...BUILTIN_BENCHMARKS.filter((b) => !userDates.has(b.date)),
    ];
    return merged.sort((a, b) => b.date.localeCompare(a.date));
  }

  function computeCalibrationStats() {
    const records = getAllActualRecords();
    const datesMap = state.dataset?.dates || {};
    const baseParams = { ...state.params, storeCalib: 1.0 };

    let absErrSum = 0;
    let actualSum = 0;
    let matchedCount = 0;
    const ratios = [];

    const rows = records.map((rec) => {
      const entry = datesMap[rec.date];
      let predGroups = null;
      let predBaseGroups = null;
      if (entry && entry.flights?.length) {
        const fcCurrent = computeForecast(entry.flights, rec.date, state.params, state.profile);
        const fcBase = computeForecast(entry.flights, rec.date, baseParams, state.profile);
        predGroups = fcCurrent.totals.groups;
        predBaseGroups = fcBase.totals.groups;
        absErrSum += Math.abs(rec.groups - predGroups);
        actualSum += rec.groups;
        matchedCount += 1;
        if (predBaseGroups > 10) {
          ratios.push(rec.groups / predBaseGroups);
        }
      }
      return { ...rec, predGroups, predBaseGroups };
    });

    const wape = actualSum > 0 ? (absErrSum / actualSum) * 100 : null;
    const recommendedCalib = ratios.length
      ? clamp(ratios.reduce((a, b) => a + b, 0) / ratios.length, 0.30, 1.35)
      : null;

    return { rows, matchedCount, wape, recommendedCalib };
  }

  function renderCalibration() {
    const stats = computeCalibrationStats();
    document.getElementById("calibStatusPill").textContent =
      `storeCalib: ${state.params.storeCalib.toFixed(2)}×`;

    const summaryBox = document.getElementById("calibSummaryBox");
    if (stats.matchedCount > 0) {
      summaryBox.className = "alert-box ok";
      summaryBox.innerHTML = `
        照合済み実測日数: <b>${stats.matchedCount}日</b> ·
        現在WAPE: <b>${stats.wape.toFixed(1)}%</b> ·
        推奨 storeCalib: <b>${stats.recommendedCalib.toFixed(2)}×</b>（安全クランプ 0.30〜1.35×）
      `;
    } else {
      summaryBox.className = "alert-box";
      summaryBox.innerHTML = `
        直近14日以内の取得済み日付（例: <b>${state.selectedDate || ""}</b>）の実測組数を登録すると、
        モデル予測との誤差（WAPE）と推奨 <code>storeCalib</code> を自動計算します。
      `;
    }

    const tbody = document.getElementById("actualsTableBody");
    tbody.innerHTML = stats.rows
      .map((r) => {
        const predTxt = r.predGroups != null ? `${Math.round(r.predGroups)}組` : "便データ期間外";
        const errTxt =
          r.predGroups != null
            ? `${(r.groups - r.predGroups >= 0 ? "+" : "")}${Math.round(r.groups - r.predGroups)}組 (${((r.groups / r.predBaseGroups) || 1).toFixed(2)}×)`
            : "—";
        const actionBtn = r.builtin
          ? `<span style="color:#7b808d;">内蔵</span>`
          : `<button type="button" class="btn-secondary" data-del-date="${r.date}" style="padding:3px 8px;font-size:11px;">削除</button>`;
        return `
        <tr>
          <td><strong>${r.date}</strong></td>
          <td>${r.builtin ? '<span class="tag long">ベンチマーク</span>' : '<span class="tag main-gate">実測登録</span>'}</td>
          <td><strong>${r.groups}組</strong></td>
          <td>${predTxt}</td>
          <td>${errTxt}</td>
          <td style="text-align:left;white-space:normal;max-width:260px;">${r.note || (r.avgCheck ? `単価¥${r.avgCheck}` : "—")}</td>
          <td>${actionBtn}</td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("[data-del-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = btn.getAttribute("data-del-date");
        state.actuals = state.actuals.filter((a) => a.date !== d);
        saveActuals();
        renderAll();
      });
    });

    renderParamSliders();
  }

  function renderParamSliders() {
    const defs = [
      { key: "baseLoadFactor", label: "基準搭乗率 (baseLoadFactor)", min: 0.60, max: 0.94, step: 0.01, fmt: (v) => `${(v * 100).toFixed(0)}%` },
      { key: "baseFhRate", label: "基準FH来訪率 (baseFhRate)", min: 0.10, max: 0.45, step: 0.01, fmt: (v) => `${(v * 100).toFixed(0)}%` },
      { key: "baseRamenShare", label: "ラーメン店シェア (baseRamenShare)", min: 0.12, max: 0.55, step: 0.01, fmt: (v) => `${(v * 100).toFixed(0)}%` },
      { key: "storeCalib", label: "店舗校正係数 (storeCalib)", min: 0.30, max: 1.35, step: 0.01, fmt: (v) => `${v.toFixed(2)}×` },
      { key: "avgPartySize", label: "平均1組人数 (avgPartySize)", min: 1.00, max: 2.00, step: 0.02, fmt: (v) => `${v.toFixed(2)}人/組` },
      { key: "bowlsPerGroup", label: "1組あたり杯数 (bowlsPerGroup)", min: 1.00, max: 1.80, step: 0.01, fmt: (v) => `${v.toFixed(2)}杯/組` },
      { key: "avgCheck", label: "平均会計単価・税抜 (税込+10%自動加算)", min: 1500, max: 6000, step: 50, fmt: (v) => `税抜¥${Math.round(v).toLocaleString()} (税込¥${Math.round(v * (1 + TAX_RATE)).toLocaleString()})` },
      { key: "registerCapacity", label: "レジ1台能力 (組/時)", min: 40, max: 120, step: 5, fmt: (v) => `${Math.round(v)}組/時` },
    ];

    const wrap = document.getElementById("paramSliders");
    wrap.innerHTML = defs
      .map(
        (d) => `
      <div class="field">
        <label for="param_${d.key}">
          <span>${d.label}</span>
          <strong id="val_${d.key}" class="num">${d.fmt(state.params[d.key])}</strong>
        </label>
        <input id="param_${d.key}" type="range" min="${d.min}" max="${d.max}" step="${d.step}" value="${state.params[d.key]}" />
      </div>`
      )
      .join("");

    defs.forEach((d) => {
      const input = document.getElementById(`param_${d.key}`);
      input.addEventListener("input", () => {
        state.params[d.key] = Number(input.value);
        document.getElementById(`val_${d.key}`).textContent = d.fmt(state.params[d.key]);
        saveParams();
        renderForecastViews();
      });
    });
  }

  function renderLive16Reforecast(fc) {
    const out = document.getElementById("live16Result");
    const val = state.actual16Man;
    if (!val || val <= 0) {
      out.innerHTML =
        "16時時点のレジ売上(万円)を入れると、夕方残り杯数と最終着地を自動修正します";
      return;
    }
    const actual16Yen = val * 10000;
    const fc16Yen = state.taxInclusive ? fc.checkpoint16.salesIncl : fc.checkpoint16.salesExcl;
    const fcTotalYen = state.taxInclusive ? fc.totals.salesIncl : fc.totals.salesExcl;
    const fcRemYen = Math.max(0, fcTotalYen - fc16Yen);
    const fcRemBowls = Math.max(0, fc.totals.bowls - fc.checkpoint16.bowls);

    const rawRatio = fc16Yen > 0 ? actual16Yen / fc16Yen : 1.0;
    const adjRatio = clamp(rawRatio, 0.60, 1.50);
    const diffPct = (rawRatio - 1) * 100;

    const projRemYen = fcRemYen * adjRatio;
    const projFinalYen = actual16Yen + projRemYen;
    const projRemBowls = fcRemBowls * adjRatio;
    const deltaBowls = Math.round(projRemBowls - fcRemBowls);
    const signPct = diffPct >= 0 ? `+${diffPct.toFixed(1)}%` : `${diffPct.toFixed(1)}%`;
    const deltaTxt =
      deltaBowls >= 10
        ? `<b style="color:#b91c1c;">夕方追加仕込み推奨 +${deltaBowls}杯</b>`
        : deltaBowls <= -10
          ? `<b style="color:#157a3c;">夕方余剰見込み ${deltaBowls}杯（追加控えめ）</b>`
          : `<b>ほぼ予定通り（${deltaBowls >= 0 ? "+" : ""}${deltaBowls}杯）</b>`;

    out.innerHTML = `
      16時予測比 <b>${signPct}</b> →
      最終着地予測 <b>¥${Math.round(projFinalYen).toLocaleString()}</b>（残り16時〜閉店 <b>約${Math.round(projRemBowls)}杯</b>）· ${deltaTxt}
    `;
  }

  function computePrepMetrics(fc) {
    const bowls = Math.round(fc.totals.bowls);
    const bowlsMax = Math.round(fc.totals.bowlsMax);
    const noodles = Math.ceil(bowls * 1.12); // 大盛り12%想定
    const noodlesMax = Math.ceil(bowlsMax * 1.12);
    const soupL = (bowls * 0.30).toFixed(0); // 1杯300ml換算
    const soupMaxL = (bowlsMax * 0.30).toFixed(0);
    const chickenSlices = Math.ceil(bowls * 3.2); // 標準2枚 / Special5枚加重
    const eggs = Math.ceil(bowls * 0.55); // Special・Truffle・トッピング加重
    const roastBeef = Math.ceil(bowls * 0.75); // Special A 4枚・トッピング加重
    return { bowls, bowlsMax, noodles, noodlesMax, soupL, soupMaxL, chickenSlices, eggs, roastBeef };
  }

  function detectRushWaves(fc) {
    const lunchHours = fc.hourly.filter((h) => h.hour >= 11 && h.hour <= 15);
    const dinnerHours = fc.hourly.filter((h) => h.hour >= 16 && h.hour <= 20);
    const peakOf = (arr) => arr.reduce((a, b) => (b.bowls > a.bowls ? b : a), arr[0]);
    const lunchPeak = peakOf(lunchHours);
    const dinnerPeak = peakOf(dinnerHours);

    const busyHours = fc.hourly.filter((h) => h.bowls >= 45 || h.loadRate >= 60);
    return { lunchPeak, dinnerPeak, busyHours };
  }

  function renderMorningPrep(fc) {
    const m = computePrepMetrics(fc);
    const gatePct = fc.activeCount > 0 ? Math.round((fc.knownGateCount / fc.activeCount) * 100) : 0;
    document.getElementById("prepSubDesc").textContent =
      `対象 ${fc.date}（${fc.activeCount}便 · ゲート確定率 ${gatePct}%${gatePct < 50 ? "／未定便は過去実績で補正済" : ""}）`;

    document.getElementById("prepGrid").innerHTML = `
      <div class="prep-item primary">
        <div class="prep-item-label">麺（大盛12%込）</div>
        <div class="prep-item-val">${m.noodles.toLocaleString()}玉</div>
        <div class="prep-item-sub">安全上限 ${m.noodlesMax.toLocaleString()}玉</div>
      </div>
      <div class="prep-item primary">
        <div class="prep-item-label">鶏白湯スープ (0.3L/杯)</div>
        <div class="prep-item-val">${m.soupL} L</div>
        <div class="prep-item-sub">安全上限 ${m.soupMaxL} L (${m.bowlsMax}杯)</div>
      </div>
      <div class="prep-item">
        <div class="prep-item-label">鶏チャーシュー目安</div>
        <div class="prep-item-val">${m.chickenSlices.toLocaleString()}枚</div>
        <div class="prep-item-sub">平均3.2枚/杯換算</div>
      </div>
      <div class="prep-item">
        <div class="prep-item-label">味玉 目安</div>
        <div class="prep-item-val">${m.eggs.toLocaleString()}個</div>
        <div class="prep-item-sub">構成比55%換算</div>
      </div>
      <div class="prep-item">
        <div class="prep-item-label">ローストビーフ目安</div>
        <div class="prep-item-val">${m.roastBeef.toLocaleString()}枚</div>
        <div class="prep-item-sub">Special A/追加換算</div>
      </div>
    `;

    const { lunchPeak, dinnerPeak, busyHours } = detectRushWaves(fc);
    const rows = [];
    const paceSec = (bowls) => (bowls > 0 ? Math.round(3600 / bowls) : 0);

    if (lunchPeak && lunchPeak.bowls >= 20) {
      const hot = lunchPeak.loadRate >= 75 || lunchPeak.bowls >= 65;
      rows.push(`
        <div class="rush-row ${hot ? "hot" : "warm"}">
          <span><b>昼ピーク波</b>：${String(lunchPeak.hour).padStart(2, "0")}:00台 最大 <b>${Math.round(lunchPeak.groups)}組 / ${Math.round(lunchPeak.bowls)}杯</b>（約${paceSec(lunchPeak.bowls)}秒に1杯）</span>
          <span>${hot ? "レジ2台＋麺茹で応援推奨" : "通常ピーク体制"}</span>
        </div>`);
    }
    if (dinnerPeak && dinnerPeak.bowls >= 20) {
      const hot = dinnerPeak.loadRate >= 75 || dinnerPeak.bowls >= 65;
      rows.push(`
        <div class="rush-row ${hot ? "hot" : "warm"}">
          <span><b>夕方ピーク波</b>：${String(dinnerPeak.hour).padStart(2, "0")}:00台 最大 <b>${Math.round(dinnerPeak.groups)}組 / ${Math.round(dinnerPeak.bowls)}杯</b>（約${paceSec(dinnerPeak.bowls)}秒に1杯）</span>
          <span>${hot ? "レジ2台＋洗い場応援推奨" : "夕方シフト標準"}</span>
        </div>`);
    }
    if (busyHours.length > 0) {
      const hrs = busyHours.map((h) => `${String(h.hour).padStart(2, "0")}時`).join("・");
      rows.push(`
        <div class="rush-row">
          <span><b>高稼働時間帯</b>（45杯/時以上）：${hrs}</span>
          <span>計 ${busyHours.length}時間</span>
        </div>`);
    }
    if (fc.majorDelays.length > 0) {
      const list = fc.majorDelays
        .slice(0, 3)
        .map((d) => `${d.code} ${d.dest}(+${d.delay}分→${d.effTime}発)`)
        .join(" / ");
      rows.push(`
        <div class="rush-row hot">
          <span><b>遅延ブースト警戒（60分+遅延 ${fc.majorDelays.length}便）</b>：${list}</span>
          <span>後ろ倒し波に注意</span>
        </div>`);
    }
    document.getElementById("rushAlertBox").innerHTML = rows.join("");
  }

  function buildPrepMemoText(fc) {
    const m = computePrepMetrics(fc);
    const { lunchPeak, dinnerPeak } = detectRushWaves(fc);
    const salesIncl = Math.round(fc.totals.salesIncl).toLocaleString();
    const salesExcl = Math.round(fc.totals.salesExcl).toLocaleString();
    const cp16Incl = Math.round(fc.checkpoint16.salesIncl).toLocaleString();
    return [
      `【NRT T2 朝仕込みメモ】${fc.date} (${formatDateShort(fc.date)})`,
      `対象: T2国際線出発 ${fc.activeCount}便${fc.holiday.label ? ` / ${fc.holiday.label}(${fc.holiday.mult}×)` : ""}`,
      `予測: ${Math.round(fc.totals.groups)}組 / ${m.bowls}杯 (上限${m.bowlsMax}杯)`,
      `予測売上: 税込 ¥${salesIncl} (税抜 ¥${salesExcl})`,
      `16時中間点検予測: 税込 ¥${cp16Incl} (${Math.round(fc.checkpoint16.bowls)}杯)`,
      `--- 朝の仕込み目安 ---`,
      `・麺(大盛込): ${m.noodles}玉 (上限 ${m.noodlesMax}玉)`,
      `・鶏白湯スープ: ${m.soupL}L (上限 ${m.soupMaxL}L)`,
      `・鶏チャーシュー: ${m.chickenSlices}枚 / 味玉: ${m.eggs}個 / ローストビーフ: ${m.roastBeef}枚`,
      `--- 混雑ピーク ---`,
      `・昼: ${String(lunchPeak.hour).padStart(2, "0")}:00台 ${Math.round(lunchPeak.bowls)}杯/時`,
      `・夕: ${String(dinnerPeak.hour).padStart(2, "0")}:00台 ${Math.round(dinnerPeak.bowls)}杯/時`,
    ].join("\n");
  }

  function renderForecastViews() {
    const entry = state.dataset?.dates?.[state.selectedDate];
    const notice = document.getElementById("dataNotice");
    const flights = entry?.flights || [];

    if (!entry || flights.length < 8) {
      notice.style.display = "block";
      notice.className = "alert-box warn";
      notice.textContent =
        "選択日の出発便データが未取得または不足しています。GitHub Actionsの自動更新または右上の「更新」をお試しください。";
    } else {
      notice.style.display = "none";
    }

    const fc = computeForecast(flights, state.selectedDate, state.params, state.profile);
    state.latestForecast = fc;
    renderHolidayBanner(fc.holiday, fc.loadFactor);
    renderKPIs(fc);
    renderLive16Reforecast(fc);
    renderMorningPrep(fc);
    renderFunnel(fc);
    renderHourlyChart(fc);
    renderHourlyTable(fc);
    renderFlightsTable(fc);
  }

  function renderAll() {
    renderDateControls();
    renderForecastViews();
    renderCalibration();
  }

  async function refreshData(keepSelected = true) {
    const badge = document.getElementById("updatedAtBadge");
    badge.textContent = "取得中…";
    try {
      state.dataset = await fetchDataset();
      state.gatePriors = buildGatePriors(state.dataset?.dates);
      const updated = state.dataset?.meta?.updatedAt;
      if (updated) {
        const m = String(updated).match(/^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
        if (m) {
          badge.textContent = `更新 ${m[1]}/${m[2]} ${m[3]}:${m[4]} JST`;
        } else {
          badge.textContent = "更新済";
        }
      } else {
        badge.textContent = "更新済";
      }

      const todayJst = state.dataset?.meta?.todayJst || getJstDateString(0);
      const datesMap = state.dataset?.dates || {};
      if (!keepSelected || !state.selectedDate || !datesMap[state.selectedDate]) {
        state.selectedDate = datesMap[todayJst] ? todayJst : Object.keys(datesMap).sort().pop() || todayJst;
      }
      document.getElementById("actualDate").value = state.selectedDate;
      renderAll();
    } catch (err) {
      badge.textContent = "読込エラー";
      const notice = document.getElementById("dataNotice");
      notice.style.display = "block";
      notice.className = "alert-box warn";
      notice.textContent = `出発便JSONの読み込みに失敗しました: ${err.message}`;
    }
  }

  async function selectDate(dateStr, reloadFresh = false) {
    state.selectedDate = dateStr;
    state.selectedHour = null;
    document.getElementById("actualDate").value = dateStr;
    if (reloadFresh) {
      await refreshData(true);
    } else {
      renderAll();
    }
  }

  function bindEvents() {
    document.getElementById("reloadBtn").addEventListener("click", () => refreshData(true));

    document.getElementById("taxToggleBtn").addEventListener("click", () => {
      state.taxInclusive = !state.taxInclusive;
      localStorage.setItem(STORAGE_KEYS.taxInclusive, state.taxInclusive ? "1" : "0");
      renderForecastViews();
    });

    document.getElementById("actual16Input").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      state.actual16Man = v > 0 ? v : null;
      if (state.latestForecast) renderLive16Reforecast(state.latestForecast);
    });

    document.getElementById("clear16Btn").addEventListener("click", () => {
      state.actual16Man = null;
      document.getElementById("actual16Input").value = "";
      if (state.latestForecast) renderLive16Reforecast(state.latestForecast);
    });

    document.getElementById("copyPrepBtn").addEventListener("click", async () => {
      if (!state.latestForecast) return;
      const text = buildPrepMemoText(state.latestForecast);
      const btn = document.getElementById("copyPrepBtn");
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "コピーしました！";
      } catch (_) {
        window.prompt("以下をコピーして共有してください:", text);
        btn.textContent = "表示しました";
      }
      setTimeout(() => {
        btn.textContent = "仕込みメモをコピー";
      }, 1800);
    });

    document.getElementById("historyDateSelect").addEventListener("change", (e) => {
      selectDate(e.target.value, true);
    });

    document.querySelectorAll(".view-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.getAttribute("data-tab");
        state.activeTab = tab;
        document.querySelectorAll(".view-tab").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".tab-panel").forEach((p) => {
          p.classList.toggle("active", p.id === `panel-${tab}`);
        });
      });
    });

    document.querySelectorAll("[data-profile]").forEach((btn) => {
      const p = btn.getAttribute("data-profile");
      btn.classList.toggle("active", p === state.profile);
      btn.addEventListener("click", () => {
        state.profile = p;
        localStorage.setItem(STORAGE_KEYS.profile, p);
        document.querySelectorAll("[data-profile]").forEach((b) => b.classList.toggle("active", b === btn));
        renderForecastViews();
        renderCalibration();
      });
    });

    ["flightSearchInput", "regionFilter", "gateFilter"].forEach((id) => {
      document.getElementById(id).addEventListener("input", () => renderForecastViews());
      document.getElementById(id).addEventListener("change", () => renderForecastViews());
    });

    document.getElementById("saveActualBtn").addEventListener("click", () => {
      const date = document.getElementById("actualDate").value;
      const groups = Number(document.getElementById("actualGroups").value);
      const bowls = Number(document.getElementById("actualBowls").value) || null;
      const avgCheck = Number(document.getElementById("actualAvgCheck").value) || null;
      if (!date || !groups || groups <= 0) {
        alert("対象日と実測会計組数を入力してください。");
        return;
      }
      state.actuals = state.actuals.filter((a) => a.date !== date);
      state.actuals.push({
        date,
        groups: Math.round(groups),
        bowls: bowls ? Math.round(bowls) : null,
        avgCheck: avgCheck ? Math.round(avgCheck) : null,
        note: bowls ? `実測 ${Math.round(bowls)}杯 (${(bowls / groups).toFixed(2)}杯/組)` : "実測レジ登録",
      });
      if (avgCheck && avgCheck >= 500) {
        state.params.avgCheck = Math.round(avgCheck);
      }
      if (bowls && bowls >= groups) {
        state.params.bowlsPerGroup = Number(clamp(bowls / groups, 1.0, 1.8).toFixed(2));
      }
      saveActuals();
      saveParams();
      renderAll();
    });

    document.getElementById("applyCalibBtn").addEventListener("click", () => {
      const stats = computeCalibrationStats();
      if (stats.recommendedCalib == null) {
        alert("取得済み便データと照合できる実測データがありません。");
        return;
      }
      state.params.storeCalib = Number(stats.recommendedCalib.toFixed(2));
      saveParams();
      renderAll();
    });

    document.getElementById("resetCalibBtn").addEventListener("click", () => {
      state.params.storeCalib = DEFAULT_PARAMS.storeCalib;
      saveParams();
      renderAll();
    });

    document.getElementById("resetParamsBtn").addEventListener("click", () => {
      state.params = { ...DEFAULT_PARAMS };
      saveParams();
      renderAll();
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    refreshData(false);
  });
})();
