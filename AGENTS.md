# LINE Personal Agent 開發指引

## 改之前看哪份文件

- 全部文件與分類：[文件導覽](docs/README.md)。
- 案件、模型工具、補問與批准：[Agent 設計](docs/design/agent-design.md)。
- LINE 收件與重送：[本機收件原型](docs/guides/line-webhook-prototype.md)。
- Workers、Durable Object、背景工作與派送：[Workers 本機驗證](docs/guides/cloudflare-test-worker.md)。
- 改部署或執行環境：[部署架構](docs/design/deployment-architecture.md)；正式完成條件：[需求與驗收](docs/design/requirements-and-acceptance.md)。
- 以目前程式、測試及已確認的設計為準。README 裡的 LangGraph、PostgreSQL、Render／Cloud Run 是歷史研究，不是目前的實作。

## 不可破壞的行為

- 維持單一 Agent 與受限工具。模型只能查證、補問、回答或提案；後端核定身分、案件與來源範圍，保存批准，並執行外部動作。
- LINE 先用原始請求內容驗簽，再解析。身分取自伺服器端綁定；訊息、附件、工具結果和模型輸出都不能授予權限。
- 案件不明或來源與目標不符時先補問。明確選案後才建立待批准提案；收到獨立批准才將歸檔工作排入佇列。批准歸檔不等於同意公開給客戶。
- 執行與派送前重驗當前權限、來源版本及適用的批准與期限；LINE 派送也要重驗收件者。重送事件、重複點擊或重啟不得重複執行。
- 傳送結果不明時保留待核對，不自動換操作鍵或傳送方式重送。API 受理不等於實際送達。
- Node.js 和 Workers 共用案件、批准與交付規則。不為了修單一入口就複製一套規則；測試路由留在測試入口。

## 本機驗證

- 環境：Node.js 24.15.0 以上；初次安裝用 `npm ci --ignore-scripts`。
- 改 TypeScript 行為：跑 `npm run check` 和受影響的測試，並補相關回歸案例。改動共用流程或跨模組時，跑 `npm test` 驗證完整本機測試。
- 改 Worker 入口、儲存、alarm 或 LINE 交付：加跑 `npm run test:cloudflare`。需要本機 workerd；缺少時明講，不用 Node 測試代替。
- 依變更測相關反例：跨案件或跨帳號、來源變版、重複批准、重啟恢復、結果不明時不重送。
- 預設用合成資料與本機替身。未明確授權，不跑 live smoke、不用真實憑證或外部服務、不發真實 LINE 訊息、不寫入 Drive。不得把真實案件、對話、識別碼或憑證放進 repo、fixture 或測試日誌。
- 回報實際跑了什麼，分開標示離線、本機 workerd、真模型和真實整合；未跑、逾時或跳過就照實寫。不可把其中一種通過當成另一種已驗收。

## 協作

- 回覆、審查和 commit message 使用繁體中文。程式碼和註解沿用專案慣例。
- 需要分工時，由 Luna Max 實作、Sol Max 審查。
- 推送和部署依使用者當次指示執行。
