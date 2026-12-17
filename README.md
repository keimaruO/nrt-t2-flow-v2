# NRT T2 FLOW v2

成田空港 第2ターミナル本館2F（国際線・出国審査後エリア）「JAPAN FOOD HALL」ラーメン店向け **全自動・来客＆杯数予測Webアプリ**。

## 特徴
- **維持費0円・全自動更新**: GitHub Actions（`05:30 / 09:30 / 13:30 / 17:30 JST` の1日4回＋手動実行）が Playwright で成田国際空港公式の T2 国際線出発便を取得し、`data/flights_by_date.json` を自動コミット → GitHub Pages に即時反映。
- **iPhone Safari PWA対応**: 「共有 → ホーム画面に追加」でログイン不要・常に最新データ（`cache: "no-store"`）を表示。
- **物理整合性厳守**: すべての時間帯・日計で `総供給座席数 >= 推定搭乗者数 >= フードホール来訪者数 >= 自店来店人数 >= 会計組数` を検証し、画面上に「物理整合性 OK」を表示。
- **曜日倍率の完全廃止**: 根拠のない経験則の曜日倍率は一切使わず、実出発便数・座席数・ゲート動線（本館61–75 / サテライト81–99）・LCC/長距離・遅延ブースト・2026–2027年連休カレンダーのみで算出。
- **安全フォールバック**: 1日8便未満の場合は取得失敗とみなし、任意設定の `AIRLABS_API_KEY` / `AERODATABOX_API_KEY`（GitHub Secrets）へフォールバック。それも不可なら直近の正常キャッシュを保持。

## リポジトリ構成
- `index.html` / `styles.css` / `app.js` / `manifest.json` / `icon.svg`: 静的フロントエンド（GitHub Pages配信）
- `scripts/fetch_nrt_t2.py`: 成田T2国際線出発便スクレイパー（昨日・今日・明日・明後日＋直近14日保持）
- `.github/workflows/update_flights.yml`: 1日4回自動更新ワークフロー
- `data/flights_by_date.json`: 自動更新される出発便データJSON
