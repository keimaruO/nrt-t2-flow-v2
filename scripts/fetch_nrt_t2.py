#!/usr/bin/env python3
"""
NRT T2 FLOW v2 — Narita Airport Terminal 2 International Departures Scraper
Fetches yesterday (-1), today (0), tomorrow (+1), and day after tomorrow (+2) in JST,
retaining up to 14 recent days in data/flights_by_date.json.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

JST = timezone(timedelta(hours=9))
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT_DIR / "data" / "flights_by_date.json"
NARITA_DEP_URL = "https://www.narita-airport.jp/ja/flight/dep-search/"
MIN_VALID_FLIGHTS = 8
RETENTION_DAYS = 14

# Standard seat capacity map per aircraft type
AIRCRAFT_SEATS: dict[str, int] = {
    "A380": 484,
    "B777-300": 310,
    "B777": 290,
    "A350": 310,
    "A330": 290,
    "B787-9": 239,
    "B787-8": 186,
    "B787": 220,
    "B767": 199,
    "A321": 210,
    "A320": 180,
    "B737": 165,
}

# Known LCC carriers operating at NRT T2 (and broader NRT)
LCC_AIRLINES = {
    "IT",  # Tigerair Taiwan
    "UO",  # HK Express
    "HB",  # Greater Bay Airlines
    "5J",  # Cebu Pacific
    "FD",  # Thai AirAsia
    "XJ",  # Thai AirAsia X
    "VJ",  # VietJet Air
    "VZ",  # Thai VietJet Air
    "TW",  # T'way / Trinity
    "OD",  # Batik Air Malaysia
    "TR",  # Scoot
    "GK",  # Jetstar Japan
    "JQ",  # Jetstar
    "MM",  # Peach
    "IJ",  # Spring Japan
    "ZG",  # ZIPAIR
    "7C",  # Jeju Air
    "LJ",  # Jin Air
    "ZE",  # Eastar Jet
    "BX",  # Air Busan
    "RS",  # Air Seoul
    "YP",  # Air Premia (hybrid LCC)
    "AK",  # AirAsia
    "D7",  # AirAsia X
    "Z2",  # Philippines AirAsia
    "9C",  # Spring Airlines
}

# IATA airport code -> Region mapping
AIRPORT_REGION: dict[str, str] = {
    # 中国圏 (Mainland China, Hong Kong, Macau, Taiwan)
    "TPE": "中国圏", "KHH": "中国圏", "RMQ": "中国圏", "TSA": "中国圏",
    "HKG": "中国圏", "MFM": "中国圏",
    "PVG": "中国圏", "SHA": "中国圏", "PEK": "中国圏", "PKX": "中国圏",
    "CAN": "中国圏", "SZX": "中国圏", "DLC": "中国圏", "TAO": "中国圏",
    "SHE": "中国圏", "HRB": "中国圏", "NGB": "中国圏", "HGH": "中国圏",
    "NKG": "中国圏", "CKG": "中国圏", "CTU": "中国圏", "TFU": "中国圏",
    "XIY": "中国圏", "WUH": "中国圏", "XMN": "中国圏", "FOC": "中国圏",
    "TSN": "中国圏", "CGO": "中国圏", "KMG": "中国圏", "CSX": "中国圏",
    # 韓国
    "ICN": "韓国", "GMP": "韓国", "PUS": "韓国", "TAE": "韓国", "CJU": "韓国", "CJJ": "韓国",
    # 東南アジア
    "BKK": "東南アジア", "DMK": "東南アジア", "CNX": "東南アジア", "HKT": "東南アジア",
    "SIN": "東南アジア", "KUL": "東南アジア", "BKI": "東南アジア", "PEN": "東南アジア",
    "MNL": "東南アジア", "CEB": "東南アジア", "CRK": "東南アジア",
    "SGN": "東南アジア", "HAN": "東南アジア", "DAD": "東南アジア",
    "CGK": "東南アジア", "DPS": "東南アジア", "PNH": "東南アジア", "RGN": "東南アジア",
    # 北米 (incl. Hawaii / Canada / Mexico)
    "LAX": "北米", "SFO": "北米", "SEA": "北米", "SAN": "北米", "SJC": "北米",
    "ORD": "北米", "DFW": "北米", "IAH": "北米", "BOS": "北米", "JFK": "北米",
    "EWR": "北米", "IAD": "北米", "ATL": "北米", "DEN": "北米", "DTW": "北米",
    "MSP": "北米", "HNL": "北米", "KOA": "北米", "YVR": "北米", "YYZ": "北米",
    "YUL": "北米", "YYC": "北米", "MEX": "北米",
    # オセアニア (incl. Guam / Pacific islands)
    "SYD": "オセアニア", "MEL": "オセアニア", "BNE": "オセアニア", "CNS": "オセアニア",
    "PER": "オセアニア", "AKL": "オセアニア", "PPT": "オセアニア", "NAN": "オセアニア",
    "GUM": "オセアニア", "SPN": "オセアニア",
    # 欧州
    "FRA": "欧州", "LHR": "欧州", "CDG": "欧州", "HEL": "欧州", "AMS": "欧州",
    "ZRH": "欧州", "MUC": "欧州", "VIE": "欧州", "WAW": "欧州", "FCO": "欧州",
    "MXP": "欧州", "MAD": "欧州", "BCN": "欧州", "CPH": "欧州", "ARN": "欧州",
    "IST": "欧州", "BRU": "欧州",
}

MIDDLE_EAST_AIRPORTS = {"DXB", "DOH", "AUH", "RUH", "JED", "MCT", "BAH", "KWI"}


def normalize_aircraft(raw: str | None) -> str | None:
    if not raw:
        return None
    s = raw.upper().strip()
    if "380" in s or "A38" in s:
        return "A380"
    if "77W" in s or "773" in s or "777-300" in s:
        return "B777-300"
    if "777" in s or "772" in s or "77L" in s or "77X" in s:
        return "B777"
    if "350" in s or "359" in s or "35K" in s or "A35" in s:
        return "A350"
    if "330" in s or "332" in s or "333" in s or "339" in s or "A33" in s:
        return "A330"
    if "789" in s or "787-9" in s or "78X" in s or "787-10" in s:
        return "B787-9"
    if "788" in s or "787-8" in s:
        return "B787-8"
    if "787" in s or "B78" in s:
        return "B787"
    if "767" in s or "763" in s or "76W" in s:
        return "B767"
    if "321" in s or "32Q" in s:
        return "A321"
    if "320" in s or "32N" in s or "319" in s:
        return "A320"
    if "737" in s or "738" in s or "73H" in s or "73M" in s or "7M8" in s or "739" in s:
        return "B737"
    return None


def infer_aircraft(airline_code: str, dest_code: str, region: str) -> str:
    """Infer typical operating aircraft for NRT T2 carriers when not provided by BFF."""
    ac = airline_code.upper()
    dc = dest_code.upper()

    if ac == "EK" and dc == "DXB":
        return "A380"
    if ac == "QR" and dc == "DOH":
        return "B777-300"
    if ac == "JL":
        if region in ("北米", "欧州") and dc not in ("HNL", "YVR", "SAN", "SEA"):
            return "B777-300" if dc in ("ORD", "DFW", "LAX") else "B787-9"
        if dc in ("HNL", "YVR", "SAN", "SEA", "MEL", "SYD", "BNE"):
            return "B787-9"
        if dc in ("BKK", "SIN", "CGK", "KUL", "SGN", "HAN", "DEL", "BLR", "MNL"):
            return "B787-8"
        if dc in ("TPE", "HKG", "PVG", "GUM"):
            return "B767"
        return "B737"
    if ac == "AA":
        return "B787-9" if dc == "DFW" else "B777-300"
    if ac == "AS":
        return "B787-9"
    if ac == "QF":
        return "A330" if dc in ("BNE", "MEL") else "B787-9"
    if ac == "TN":
        return "B787-9"
    if ac == "CX":
        return "A350" if dc == "HKG" else "A330"
    if ac == "CI":
        return "A350" if dc == "TPE" else "A321"
    if ac == "JX":
        return "A350" if dc == "TPE" else "A321"
    if ac == "MH":
        return "A350"
    if ac == "PR":
        return "A330" if dc == "MNL" else "A321"
    if ac == "XJ":
        return "A330"
    if ac == "YP":
        return "B787-9"
    if ac == "MU":
        return "A330" if dc == "PVG" else "A321"
    if ac == "HO":
        return "A321"
    if ac in ("IT", "UO", "FD", "NX", "RA", "KC"):
        return "A320"
    if ac in ("VJ", "VZ", "5J"):
        return "A321"
    if ac in ("HB", "TW", "OD", "OM", "WE"):
        return "B737"

    if region in ("北米", "欧州", "オセアニア") or dc in MIDDLE_EAST_AIRPORTS:
        return "B787-9"
    if ac in LCC_AIRLINES:
        return "A320"
    return "B787-8"


def infer_region(dest_code: str, dest_name: str) -> str:
    dc = dest_code.upper().strip()
    if dc in AIRPORT_REGION:
        return AIRPORT_REGION[dc]
    name = dest_name or ""
    if any(k in name for k in ("台北", "高雄", "台中", "香港", "マカオ", "上海", "北京", "広州", "深セン", "成都", "青島", "大連", "廈門", "南京", "杭州")):
        return "中国圏"
    if any(k in name for k in ("ソウル", "釜山", "大邱", "済州", "清州")):
        return "韓国"
    if any(k in name for k in ("バンコク", "シンガポール", "クアラルンプール", "マニラ", "セブ", "クラーク", "ホーチミン", "ハノイ", "ダナン", "ジャカルタ", "バリ")):
        return "東南アジア"
    if any(k in name for k in ("ロサンゼルス", "サンフランシスコ", "シアトル", "サンディエゴ", "シカゴ", "ダラス", "ボストン", "ニューヨーク", "ホノルル", "バンクーバー", "トロント", "メキシコ")):
        return "北米"
    if any(k in name for k in ("シドニー", "メルボルン", "ブリスベン", "オークランド", "タヒチ", "グアム", "ケアンズ", "パース")):
        return "オセアニア"
    if any(k in name for k in ("フランクフルト", "ロンドン", "パリ", "ヘルシンキ", "アムステルダム", "チューリッヒ", "ウィーン", "ワルシャワ", "イスタンブール")):
        return "欧州"
    return "その他国際"


def parse_hhmm(val: str | None) -> int | None:
    if not val:
        return None
    m = re.search(r"(\d{1,2}):(\d{2})", str(val))
    if not m:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def compute_delay_minutes(sched: str | None, changed: str | None) -> int:
    s_min = parse_hhmm(sched)
    c_min = parse_hhmm(changed)
    if s_min is None or c_min is None:
        return 0
    diff = c_min - s_min
    if diff < -720:
        diff += 1440
    elif diff > 720:
        diff -= 1440
    return max(0, diff)


def parse_gate_number(gate_field: Any) -> int | None:
    if not gate_field:
        return None
    if isinstance(gate_field, list):
        for item in gate_field:
            if isinstance(item, dict):
                raw = str(item.get("gateNo") or item.get("name") or "")
            else:
                raw = str(item)
            m = re.search(r"(\d{2,3})", raw)
            if m:
                return int(m.group(1))
    else:
        m = re.search(r"(\d{2,3})", str(gate_field))
        if m:
            return int(m.group(1))
    return None


def normalize_flight_code(code: str) -> str:
    code = (code or "").strip().upper()
    m = re.match(r"^([A-Z0-9]{2})0+(\d+)$", code)
    if m:
        return f"{m.group(1)}{m.group(2)}"
    return code


def transform_narita_item(item: dict[str, Any], date_str: str) -> dict[str, Any] | None:
    if item.get("terminalKey") != "T2" and item.get("displayTerminal") != "T2":
        return None
    if item.get("domInter") and item.get("domInter") != "I":
        return None

    sched_time = (item.get("scheduledTime") or "").strip()
    if not re.match(r"^\d{2}:\d{2}$", sched_time):
        return None

    airline_obj = item.get("airline") or {}
    airline_code = (airline_obj.get("2LetterCode") or "").upper().strip()
    airline_name = (airline_obj.get("name") or airline_code or "不明").strip()

    raw_code = item.get("displayFlightCode") or item.get("flightCode") or ""
    flight_code = normalize_flight_code(raw_code)
    if not airline_code and len(flight_code) >= 2:
        airline_code = flight_code[:2]

    airport_orig = (item.get("airport") or {}).get("original") or {}
    dest_code = (airport_orig.get("3LetterCode") or "").upper().strip()
    dest_name = (airport_orig.get("name") or dest_code or "不明").strip()

    region = infer_region(dest_code, dest_name)
    is_middle_east = dest_code in MIDDLE_EAST_AIRPORTS
    aircraft = normalize_aircraft(item.get("aircraft")) or infer_aircraft(airline_code, dest_code, region)
    seats = AIRCRAFT_SEATS.get(aircraft, 220)
    gate_num = parse_gate_number(item.get("gate"))
    delay_min = compute_delay_minutes(sched_time, item.get("changeScheduledTime"))

    status_obj = item.get("status") or {}
    status_text = str(status_obj.get("status") or "")
    status_code = str(status_obj.get("statusCode") or "")
    canceled = status_code == "1" or "欠航" in status_text or "cancel" in status_text.lower()

    return {
        "id": f"{date_str}_{flight_code}_{sched_time.replace(':', '')}",
        "time": sched_time,
        "code": flight_code,
        "airline": airline_name,
        "airlineCode": airline_code,
        "dest": dest_name,
        "destCode": dest_code,
        "region": region,
        "middleEast": is_middle_east,
        "gate": gate_num,
        "aircraft": aircraft,
        "seats": seats,
        "lcc": airline_code in LCC_AIRLINES,
        "delay": delay_min,
        "canceled": canceled,
        "status": status_text or "定刻",
    }


async def scrape_narita_dates(dates: list[str]) -> dict[str, list[dict[str, Any]]]:
    from playwright.async_api import async_playwright

    results: dict[str, list[dict[str, Any]]] = {}
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        ctx = await browser.new_context(
            locale="ja-JP",
            timezone_id="Asia/Tokyo",
            user_agent=(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
        )
        page = await ctx.new_page()
        await page.goto(NARITA_DEP_URL, wait_until="domcontentloaded", timeout=35000)
        await page.wait_for_timeout(2500)

        for d in dates:
            t2_flights: list[dict[str, Any]] = []
            for attempt in range(1, 3):
                try:
                    all_raw: list[dict[str, Any]] = []
                    page_idx = 0
                    while page_idx < 5:
                        url = (
                            f"/api/bff/searchFlight/?locale=ja&domInter=I&flightDepArr=D"
                            f"&date={d}&page={page_idx}&size=500"
                        )
                        payload = await page.evaluate(
                            """async (u) => {
                                const r = await fetch(u, { credentials: 'include' });
                                if (!r.ok) return { ok: false, status: r.status };
                                const j = await r.json();
                                return { ok: true, status: r.status, flights: j.flights || {} };
                            }""",
                            url,
                        )
                        if not payload.get("ok"):
                            print(f"[narita] {d} attempt={attempt} page={page_idx} HTTP {payload.get('status')}", file=sys.stderr)
                            break
                        flights_block = payload.get("flights") or {}
                        chunk = flights_block.get("data") or []
                        all_raw.extend(chunk)
                        if not flights_block.get("hasNextPage"):
                            break
                        page_idx += 1

                    seen_ids: set[str] = set()
                    parsed_list: list[dict[str, Any]] = []
                    for item in all_raw:
                        parsed = transform_narita_item(item, d)
                        if parsed and parsed["id"] not in seen_ids:
                            seen_ids.add(parsed["id"])
                            parsed_list.append(parsed)
                    parsed_list.sort(key=lambda x: (x["time"], x["code"]))
                    if len(parsed_list) >= MIN_VALID_FLIGHTS:
                        t2_flights = parsed_list
                        break
                    await page.wait_for_timeout(1500 * attempt)
                except Exception as exc:
                    print(f"[narita] {d} attempt={attempt} failed: {exc}", file=sys.stderr)
                    await page.wait_for_timeout(1500 * attempt)

            results[d] = t2_flights
            print(f"[narita] {d}: {len(t2_flights)} T2 international departures")

        await browser.close()
    return results


def fetch_airlabs_fallback(date_str: str, api_key: str) -> list[dict[str, Any]]:
    """Optional fallback using AirLabs schedules API (free tier)."""
    url = (
        f"https://airlabs.co/api/v9/schedules?dep_iata=NRT"
        f"&api_key={urllib.parse.quote(api_key)}"
    )
    req = urllib.request.Request(url, headers={"User-Agent": "NRT-T2-FLOW/2.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    out: list[dict[str, Any]] = []
    for item in data.get("response") or []:
        dep_time = str(item.get("dep_time") or "")
        if not dep_time.startswith(date_str):
            continue
        term = str(item.get("dep_terminal") or "")
        if term != "2":
            continue
        hhmm = dep_time[11:16]
        if not re.match(r"^\d{2}:\d{2}$", hhmm):
            continue
        airline_code = str(item.get("airline_iata") or "").upper()
        flight_code = normalize_flight_code(str(item.get("flight_iata") or ""))
        dest_code = str(item.get("arr_iata") or "").upper()
        region = infer_region(dest_code, dest_code)
        aircraft = normalize_aircraft(item.get("aircraft_icao")) or infer_aircraft(airline_code, dest_code, region)
        gate_num = parse_gate_number(item.get("dep_gate"))
        delay = int(item.get("delayed") or 0)
        status = str(item.get("status") or "")
        out.append({
            "id": f"{date_str}_{flight_code}_{hhmm.replace(':', '')}",
            "time": hhmm,
            "code": flight_code,
            "airline": airline_code,
            "airlineCode": airline_code,
            "dest": dest_code,
            "destCode": dest_code,
            "region": region,
            "middleEast": dest_code in MIDDLE_EAST_AIRPORTS,
            "gate": gate_num,
            "aircraft": aircraft,
            "seats": AIRCRAFT_SEATS.get(aircraft, 220),
            "lcc": airline_code in LCC_AIRLINES,
            "delay": max(0, delay),
            "canceled": "cancel" in status.lower(),
            "status": status or "scheduled",
        })
    out.sort(key=lambda x: (x["time"], x["code"]))
    return out


def fetch_aerodatabox_fallback(date_str: str, api_key: str) -> list[dict[str, Any]]:
    """Optional fallback using AeroDataBox (RapidAPI) departures endpoint."""
    out: list[dict[str, Any]] = []
    windows = [("00:00", "11:59"), ("12:00", "23:59")]
    for start_t, end_t in windows:
        url = (
            f"https://aerodatabox.p.rapidapi.com/flights/airports/iata/NRT/"
            f"{date_str}T{start_t}/{date_str}T{end_t}?direction=Departure&withCancelled=true"
        )
        req = urllib.request.Request(
            url,
            headers={
                "X-RapidAPI-Key": api_key,
                "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com",
            },
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        for item in data.get("departures") or []:
            dep = item.get("departure") or {}
            if str(dep.get("terminal") or "") != "2":
                continue
            sched_local = str((dep.get("scheduledTime") or {}).get("local") or "")
            m = re.search(r"(\d{2}:\d{2})", sched_local)
            if not m:
                continue
            hhmm = m.group(1)
            rev_local = str((dep.get("revisedTime") or {}).get("local") or "")
            rev_m = re.search(r"(\d{2}:\d{2})", rev_local)
            delay = compute_delay_minutes(hhmm, rev_m.group(1) if rev_m else None)
            flight_code = normalize_flight_code(str(item.get("number") or "").replace(" ", ""))
            airline_obj = item.get("airline") or {}
            airline_code = str(airline_obj.get("iata") or flight_code[:2]).upper()
            arr_airport = (item.get("arrival") or {}).get("airport") or {}
            dest_code = str(arr_airport.get("iata") or "").upper()
            dest_name = str(arr_airport.get("name") or dest_code)
            region = infer_region(dest_code, dest_name)
            ac_raw = (item.get("aircraft") or {}).get("model")
            aircraft = normalize_aircraft(ac_raw) or infer_aircraft(airline_code, dest_code, region)
            status = str(item.get("status") or "")
            out.append({
                "id": f"{date_str}_{flight_code}_{hhmm.replace(':', '')}",
                "time": hhmm,
                "code": flight_code,
                "airline": str(airline_obj.get("name") or airline_code),
                "airlineCode": airline_code,
                "dest": dest_name,
                "destCode": dest_code,
                "region": region,
                "middleEast": dest_code in MIDDLE_EAST_AIRPORTS,
                "gate": parse_gate_number(dep.get("gate")),
                "aircraft": aircraft,
                "seats": AIRCRAFT_SEATS.get(aircraft, 220),
                "lcc": airline_code in LCC_AIRLINES,
                "delay": delay,
                "canceled": "cancel" in status.lower(),
                "status": status or "scheduled",
            })
    out.sort(key=lambda x: (x["time"], x["code"]))
    return out


def load_existing_cache() -> dict[str, Any]:
    if DATA_PATH.exists():
        try:
            return json.loads(DATA_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"meta": {}, "dates": {}}


def main() -> int:
    now_jst = datetime.now(JST)
    target_dates = [
        (now_jst + timedelta(days=offset)).strftime("%Y-%m-%d")
        for offset in (-1, 0, 1, 2)
    ]

    cache = load_existing_cache()
    existing_dates: dict[str, Any] = cache.get("dates") or {}

    try:
        scraped = asyncio.run(scrape_narita_dates(target_dates))
    except Exception as exc:
        print(f"[error] Playwright scraping failed: {exc}", file=sys.stderr)
        scraped = {d: [] for d in target_dates}

    airlabs_key = os.environ.get("AIRLABS_API_KEY", "").strip()
    adb_key = os.environ.get("AERODATABOX_API_KEY", "").strip()

    updated_any = False
    date_sources: dict[str, str] = {}

    for d in target_dates:
        flights = scraped.get(d) or []
        source = "narita-official"

        if len(flights) < MIN_VALID_FLIGHTS and airlabs_key:
            try:
                fb = fetch_airlabs_fallback(d, airlabs_key)
                if len(fb) >= MIN_VALID_FLIGHTS:
                    flights = fb
                    source = "airlabs-fallback"
            except Exception as exc:
                print(f"[airlabs] {d} fallback failed: {exc}", file=sys.stderr)

        if len(flights) < MIN_VALID_FLIGHTS and adb_key:
            try:
                fb = fetch_aerodatabox_fallback(d, adb_key)
                if len(fb) >= MIN_VALID_FLIGHTS:
                    flights = fb
                    source = "aerodatabox-fallback"
            except Exception as exc:
                print(f"[aerodatabox] {d} fallback failed: {exc}", file=sys.stderr)

        if len(flights) >= MIN_VALID_FLIGHTS:
            gate_known = sum(1 for f in flights if f.get("gate") is not None)
            existing_dates[d] = {
                "date": d,
                "source": source,
                "fetchedAt": now_jst.isoformat(timespec="seconds"),
                "flightCount": len(flights),
                "totalSeats": sum(f["seats"] for f in flights if not f["canceled"]),
                "gateCoverage": round(gate_known / len(flights), 3),
                "flights": flights,
            }
            date_sources[d] = source
            updated_any = True
        else:
            if d in existing_dates:
                print(f"[fallback] {d}: <{MIN_VALID_FLIGHTS} flights scraped; keeping cached data.")
                date_sources[d] = "cached"
            else:
                print(f"[warn] {d}: <{MIN_VALID_FLIGHTS} flights scraped and no cache available.", file=sys.stderr)
                date_sources[d] = "missing"

    # Prune dates older than RETENTION_DAYS from today JST
    cutoff_date = (now_jst - timedelta(days=RETENTION_DAYS)).strftime("%Y-%m-%d")
    pruned_dates = {
        k: v for k, v in sorted(existing_dates.items()) if k >= cutoff_date
    }

    output = {
        "meta": {
            "app": "NRT T2 FLOW v2",
            "terminal": "T2",
            "scope": "international-departures",
            "updatedAt": now_jst.isoformat(timespec="seconds"),
            "todayJst": now_jst.strftime("%Y-%m-%d"),
            "targetDates": target_dates,
            "dateSources": date_sources,
        },
        "dates": pruned_dates,
    }

    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    DATA_PATH.write_text(
        json.dumps(output, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[done] Wrote {DATA_PATH} ({len(pruned_dates)} dates retained, updated_any={updated_any})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
