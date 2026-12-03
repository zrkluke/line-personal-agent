# Cloudflare Workers 本機測試版

這個測試版驗證 Workers 接收 LINE 事件，交給 SQLite Durable Object 保存，再由 alarm 取出待辦。Alarm 只寫入合成完成時間。案件查詢、選案與批准、模型呼叫和 LINE 交付仍在本機 Node.js 原型，尚待轉接。

## 重跑驗證

安裝專案鎖定的開發依賴，以及 Cloudflare 的 `workerd` 執行檔。本輪使用 `workerd 1.20260430.1`、相容日期 `2026-04-30`。如果 `workerd` 已在 PATH，可直接執行：

```powershell
npm run test:cloudflare
```

或把可執行檔路徑傳給測試指令：

```powershell
npm run test:cloudflare -- C:/path/to/workerd.exe
```

測試分別載入 `wrangler.jsonc` 指定的入口及本機觀察入口。它們使用合成 LINE 設定、臨時 SQLite 目錄與 localhost 連接埠。workerd 的 outbound service 會攔截外部連線。測試結束會清除臨時目錄。

## 驗證範圍

- 正式入口接受簽章事件，測試觀察路由只存在測試入口。
- 用 Web Crypto 核對原始位元組。缺少或重複簽章、錯誤帳號與超過 64 KiB 的串流各有固定回應。
- 沿用 Node.js 入口的白名單及事件解析。相同事件重送只保存一次，文字和按鈕共用事件鍵。任一事件衝突就整批回滾，既有 alarm 時間保留。
- 重開 workerd 後，在第一次向 Durable Object 查詢前，兩次自然 alarm 已處理 32 筆事件。再次送入相同事件，完成時間不變。

接收事件和排定 alarm 使用同一筆儲存交易。Alarm 每次最多更新 25 筆。還有待辦才排下一輪。詳細語意見 Cloudflare 文件。[SQLite 交易](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transaction) · [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

`wrangler.jsonc` 已定義 Worker 入口與 SQLite 類別，預設關閉公開 `workers.dev` 及預覽網址。本輪只執行本機 workerd。Cloudflare 帳號上的綁定、CPU、免費用量和實際 LINE 連線須另行驗證。
