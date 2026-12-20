# 線上猫治村訪客測試矩陣

推到 `main` 時，GitHub Actions 與 CircleCI 預設各跑 beta 的 20 組小矩陣。GitHub 分 4 台，CircleCI 以 `CIRCLE_NODE_INDEX` 和 `CIRCLE_NODE_TOTAL` 分 8 台。兩邊各由第 0 台在矩陣後跑一次每站 5 分鐘的 monkey。全量仍分成同樣的邏輯分片，GitHub 每片再切 8 批、同時最多 4 台，CircleCI 分 4 波、每波 8 台，以配合單一 job 的時限。用相同 commit 與參數重跑，可重現測試組合、三個地點的抽樣方式與 monkey 的隨機數序列。網站依狀態改變時，實際可按的按鈕也會不同。

| 參數 | 預設 | 選項 |
| --- | --- | --- |
| `FULL` | `0`，每站 20 組 | `1`，每站 768 組 |
| `TARGET` | `beta` | `both`，beta 與 prod，各自覆蓋完整的語言、尺寸、日期及天氣 |
| `MONKEY_SEED` | `village-monkey-v1` | 直接執行 `monkey.mjs` 時可指定其他種子 |

全矩陣每站為 4 種語言 × 3 種尺寸 × 4 個月 × 4 個時段 × 4 種天氣。日期為 2026 年 1、4、7、10 月 15 日，JST 08:00、12:00、17:00、23:00。`TARGET=both FULL=1` 為 1,536 組，加上兩段 monkey。

## TKair 的 `~/bin/cloudtest`

呼叫端把環境變數轉成兩邊的手動執行參數。`FULL=1` 轉成布林 `true`，未設定或 `FULL=0` 轉成 `false`。`TARGET` 原樣送出，未設定時送 `beta`。

```sh
# GitHub Actions
gh workflow run cloud-test.yml --repo sstklen/nekotoji-cloud-tests --ref main \
  -f full=true -f target=both
```

CircleCI 的 Run Pipeline 面板選 `main`，設定 `full=true`、`target=both`。既有程式若使用 CircleCI GitHub OAuth 專案的 API，對 `POST /api/v2/project/gh/sstklen/nekotoji-cloud-tests/pipeline` 送以下 JSON，沿用該機器既有授權：

```json
{"branch":"main","parameters":{"full":true,"target":"both"}}
```

本機只驗兩組，使用 Node.js 22：

```sh
npm ci --ignore-scripts
npx playwright install chromium
LOCAL_LIMIT=2 TARGET=beta OUT_DIR=cloud-out/local node matrix.mjs
node summarize.mjs cloud-out/local
```

## 指標與報告

- Chromium 使用 SwiftShader。每組開一個無登入資料的 context，阻擋外部寫入、登入通道、WebSocket、服務工作者及外站頁面。匿名遊戲遙測也不送出。只允許村網站與明列的靜態資產來源，以及會員狀態和登入方式的唯讀查詢。只排除訪客的 `member/me` HTTP 401。
- 每個 worker 的對外 HTTP 開始至少間隔 200 ms，跨主機的重導向也走同一節流。多台執行時會各自計速，因此 CircleCI 8 台與 GitHub 4 台同跑的理論上限是每秒 60 個請求。村鐘與天氣的模擬回覆不出網。報告統計實際出網次數及最小間距。
- Beta 村鐘攔截 `HEAD /village-clock.js?sync=…`，回傳合規的 `Date` 和 `Age: 0`。Playwright 也固定瀏覽器的壁鐘，覆蓋目前 prod 的舊版時間來源。天氣以本地回覆讓日本氣象廳資料走既有 Open-Meteo 備援，再注入晴、雨、雪、陰天。矩陣核對遊戲實際時間、語言與天氣文字。站上版本沒有提供選定語言時，會寫入報告。
- 進村時間以導航開始到按鈕通過 Playwright 可點擊性檢查為準。按下後立即以正常速度按住 W 三秒，然後使用遊戲內建測試快轉，點三個不同地點並等角色走完全程。角色取 `W3.actorHead()`，由 `W3.proj` 投影至畫面。W 後與最後一站保留原始座標、下方可見場景的 RGB 樣本統計與 PNG。地面檢查是螢幕下方的畫面抽樣，效果接近玩家看到的畫面。
- Monkey 在正常速度下五分鐘內隨機按可見按鈕與走路，連續兩次採樣幾乎全白或全黑、逾時、請求錯誤和 JS 錯誤都記錄。報告附可取得的事件截圖。瀏覽器完全無反應時，會記錄事件及截圖失敗原因。
- GitHub 下載 `cloud-test-report` artifact。CircleCI 開 `report` job 的 Artifacts。保留 `report.html` 和旁邊的 shard 目錄一起開，縮圖才有資料。報告順序為失敗、每組數字、縮圖。CI 結論代表分片與最小操作流程執行完成，各組的遊戲缺陷、HTTP 錯誤與截圖以報告為準。
- `estimate.json` 用已完成三段步行的樣本估算全矩陣的請求數、時間及 CircleCI Docker Medium 點數。缺完整樣本會標示完成數。估算採 [CircleCI Docker Medium 10 點／分鐘](https://circleci.com/pricing/price-list/)，另有排隊、安裝、彙總、儲存等用量。
