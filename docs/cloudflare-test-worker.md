# Cloudflare Workers 本機測試版

這個測試版驗證 LINE 事件從 Workers 進入 SQLite Durable Object，再由 alarm 執行案件查詢、選案與批准，保存並模擬交付回覆。Node.js 和 Workers 共用案件、按鈕、批准與交付規則。模型、案件與傳送端由本機測試入口注入。公開入口仍待配置外部模型、實際 LINE 傳送及 Drive 歸檔。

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
- 重開 workerd 後，在第一次向 Durable Object 查詢前，兩次自然 alarm 已處理 32 筆事件並保存草稿。再次送入相同事件，完成時間不變。
- 透過同一個 Agent 循環讀取來源、核對案件並保存選案按鈕。使用者選案後才建立待批准提案，獨立批准後才入列歸檔工作。完成答覆、補問與操作狀態都保存為待送草稿。
- 跨帳號使用按鈕會被拒絕，來源改版後不能用舊選案建立提案。重複點批准及 webhook 重送均只有一筆歸檔工作。
- 用舊版資料庫狀態重啟後，未完成事件會產生草稿，已完成事件保留原紀錄。缺少模型時保存的文字，在切換成本機模型後會由既有 alarm 自行處理。

接收事件和排定 alarm 使用同一筆儲存交易。每個 Durable Object 依入列順序處理，領取時排定租約到期的恢復時間。模型呼叫在交易外執行。工作者必須持有有效租約才能保存案件異動、按鈕與回覆。草稿和事件完成狀態同交易提交。升級時只替尚未完成的舊收件補上工作。隊首需要模型時，若模型尚未配置，會保留待辦並延後喚醒。[SQLite 交易](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transaction) · [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

## 派送與交付紀錄

派送前讀回原始已驗簽事件，重新核對收件者、案件權限、來源版本、提案期限與按鈕。重驗、記錄 `sending` 和排定進一步喚醒同交易提交，之後才呼叫傳送端。受理時保存回執，撤權時取消，確認未送出時記錄失敗。無法確認結果，或受理後尚未保存回執就中斷時，保留待核對狀態，不自動重送。

同一個 alarm 管理案件待辦、可派送草稿與傳送中紀錄的到期檢查。未配置傳送端時保留待送草稿，等下一個有效事件或本機啟動訊號喚醒。已在傳送中的紀錄即使傳送端無法使用，也會按租約到期時間恢復。

`wrangler.jsonc` 已定義 Worker 入口與 SQLite 類別，預設關閉公開 `workers.dev` 及預覽網址。本輪只執行本機 workerd。Cloudflare 帳號上的綁定、CPU、免費用量和實際 LINE 連線須另行驗證。
