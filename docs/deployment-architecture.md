# 外部模型與 LINE Agent 的部署設計

更新日期為 2026-12-06。Workers Free 測試版已完成部署與一則 LINE 私訊收發。

## 決策與費用界線

使用者需要可靠的 AI Agent 與合適的託管平台，可提供 OpenAI 或 OpenRouter API。模型品質與平台能力分開驗收，不再以 Workers AI 模型通過為部署前提。部署仍以零新增費用為目標；供應商、模型、測試額度與資料政策確定後，才做外部模型實測。

建議先實作 TypeScript、既有 AI SDK 單一循環、薄 Cloudflare Worker 入口，以及 SQLite Durable Object。每個事務所一個 Object，首版只開放伺服器設定的一個事務所。案件、權限、來源、批准及工作放在同一份權威資料中，方便原子核對；不按 LINE 聊天或案件拆庫。這限制單一事務所的吞吐，若實測不足再調整分區。

SQLite Durable Objects 支援 Workers Free，超過免費限制會拒絕相關操作。普通 Free Worker HTTP 與 Cron 的 CPU 限制為 10 ms；DO 有自己的執行限制，不能用本機測試推定雲端額度足夠。等待模型不計 Worker CPU，但活躍 DO 的等待時間仍會消耗 duration 額度。[DO 定價](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[DO 限制](https://developers.cloudflare.com/durable-objects/platform/limits/)。

| 候選 | 本案判斷 | 採用前要證明 |
| --- | --- | --- |
| Workers + SQLite DO | 第一個部署原型。案件核對與持久工作可共用一個交易邊界。 | 實際 Free CPU、SQL 與 alarm 交易、重啟、工作領取及回覆交付。 |
| Workers + D1 | 同平台備案，跨事務所 SQL 查詢需求變強時重評。 | 將互動式交易改為條件 SQL 與 batch；條件更新零列時不能留下執行工作。 |
| Render Free | 不作持久法務助理的首選。閒置休眠、暫存檔案與短期免費資料庫不符合目前需求。 | 若未來接受付費，另評常駐容器及持久資料庫。 |

D1 的 batch 可提供交易，但條件更新零列不等於 SQL 失敗，後續寫入也必須受同一批准條件約束。[D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)。Render Free 閒置 15 分鐘休眠，重啟會失去本機檔案，免費 Postgres 30 天到期。[Render Free](https://render.com/docs/free)。十一月的 Cloud Run 與 Render 評估保留為歷史；Netlify 不列本輪實作，若 Cloudflare 實測失敗再重新核對備案。

## 一個 Agent，後端管理執行權限

```mermaid
flowchart TD
    L[LINE 私訊或確認事件] --> W[Worker 驗簽與身分核對]
    W --> D[事務所 DO 保存事件與待辦]
    D --> A[單一 Agent 查詢與補問]
    A <--> M[OpenAI 或 OpenRouter API]
    A <--> T[可見案件與來源查詢工具]
    A --> P[保存回答、補問或提案]
    P --> O[持久回覆待辦]
    O --> L
    L --> C[獨立確認事件]
    C --> V[後端重驗權限與版本]
    V --> E[執行歸檔並記錄回執]
    E --> O
```

沿用 `assess` 現有的 `LanguageModel` 注入點。設定層選定供應商、模型與固定 API 端點，金鑰只放伺服器秘密設定。模型不能提供任意 API URL、切換供應商或擴大額度。先接一個供應商，用同一批繁中案例測工具選擇、歧義補問與來源衝突，無須新增第二套 Agent 框架。

若採 OpenRouter，固定模型 ID 不代表固定實際推理供應商。設定層須用 `provider.only` 等限制選定且已核准的下游供應商，沒有符合端點時停止，驗收另記錄實際供應商；資料政策及用量評估以實際路由為準。[OpenRouter 供應商限制](https://openrouter.ai/docs/guides/routing/provider-selection#allowing-only-specific-providers)。

| 責任 | 所有者與限制 |
| --- | --- |
| 理解語意與查詢 | Agent 在有限步數與時間內使用工具。文件內容僅是證據，不能增加權限。 |
| 可見案件與來源 | 後端依操作者核定範圍，回傳來源 ID、版本及可引用片段。 |
| 使用者選案 | 保存原請求與選案依據。有歧義時顯示可見選案卡，模型不能自行把第一筆結果當成選擇。 |
| 回答與補問 | 保存結果及來源版本；缺證據、超時或額度不足時留下明確未完成狀態。 |
| 動作提案與批准 | 選案和批准是兩個動作。批准綁定操作者、原請求、提案、來源版本與期限；自然語言「好」不直接批准。 |
| 外部操作 | 後端在派送前再驗權限與版本。以穩定操作 ID 查回執，成功卻未回寫時進入待核對狀態。 |

首版最保守的選案依據是伺服器產生的結構化選擇。選案卡的 opaque token 綁定操作者、原請求、案件、來源及版本，確認卡另有批准 token。只讀問題不能因模型呼叫提案工具就變成歸檔授權。每份回答附可核對的來源，不把流暢文字當作證據。

## 保存、重啟與重試

正式 Webhook 只有在事件與待辦保存成功後才回報受理。事件以 LINE destination 與 event ID 去重，比對不可變的業務欄位。同一 ID 的業務內容衝突必須拒絕。正常重送會改變 `deliveryContext.isRedelivery`，因此比對保存的業務欄位。[LINE 重送事件](https://developers.line.biz/en/docs/messaging-api/receiving-messages/#redelivered-webhooks)

背景工作使用持久狀態 `pending → running → completed / failed / unknown`，每次領取有 attempt ID 與租期。網路等待期間可能有其他事件進入；回寫必須核對仍持有該次領取資格。用此設計取代本機 PID，不能把程序存活檢查搬到雲端。[DO 並行規則](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/#avoid-race-conditions-with-non-storage-io)。

以下每一組必須同交易保存：

- 事件、處理待辦與下一個喚醒時間。
- 精確版本批准與外部操作待辦。
- Agent 最終結果與 LINE 回覆待辦。

所有包含案件內容的回答、選案卡與確認卡，在每次傳送前都重新核對目的對話、操作者、案件可見性與來源版本。保存回覆不代表永久取得傳送權；權限撤銷、來源收回或版本變更時，取消或重新產生回覆。

先驗證 `ctx.storage.transaction(async () => { ... })` 中 SQL 寫入與 `setAlarm` 同時成功或回滾。`transactionSync` 不能等待非同步 alarm 操作；DO SQL 不接受現有的手寫 `BEGIN IMMEDIATE`。[SQLite DO 交易](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transaction)。

每個 DO 只有一個 alarm，由持久工作表決定最早待辦。alarm 至少執行一次，失敗自動重試最多六次，所以業務工作必須防重複；固定租戶的低頻 Cron 可檢查遺留工作、重新排程或標為需人工處理。這個修復入口仍需驗證 Free CPU。[Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)。

模型及唯讀查詢可有限重跑，但每次呼叫先保留用量額度，併發不得超過應用程式的預算；實際費用仍以供應商計費為準。LINE 回覆與 Drive 歸檔是外部副作用，逾時不代表失敗。缺乏可核對回執或供應商保證的防重機制時，進入 `unknown`，不自動重送。LINE reply token 的期限、暫存方式及 push 配額必須另驗，不能以過期後自動 push 作免費保證。

## 現有程式與缺口

既有工具循環、案件權限、來源版本、提案與補問接續可沿用。雲端轉接集中在儲存交易、持久工作與 Web Request 入口。`node:sqlite` 的相容模組不代表可用的 `DatabaseSync`；也不能因 Workers 支援部分 Node API 就原封不動部署本機程式。[Node 相容性](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)。

本機 Node.js 和 Cloudflare 原型已共用案件循環、按鈕與交付規則。Workers 已接上 OpenAI 與 LINE Reply API，並以合成案件從測試 LINE 頻道選案、批准，實際將來源摘錄寫入私人 Drive 資料夾。這次雲端實測使用短效 access token，OAuth 權杖自動更新留待驗證。[LINE 本機原型](line-webhook-prototype.md) · [Cloudflare 測試版](cloudflare-test-worker.md)

`#reads` 依本輪物件身分驗證讀取證據，首版讓 Agent 與案件服務位於同一 DO、同一回合。重啟後重新查證，避免跨 RPC 傳遞物件當作權限證明。

下一單位先明定業務儲存操作：受理整批事件、領取到期待辦、提交指定 attempt 的結果、批准並建立操作、記錄交付及核對外部結果。不要建立通用的同步 SQLite 模擬層。回答、未完成結果與回覆交付也必須保存，不能只保存提案與歸檔結果。

## 本機執行環境驗證

2026-12-02，Sol 建立拋棄式實驗，主代理獨立重跑通過。使用本機快取的官方 Windows `workerd 1.20260430.1`，相容日期 `2026-04-30` 加 `nodejs_compat`，搭配既有 `ai 7.0.186` 與 `@ai-sdk/openai-compatible 3.0.97`。原定離線安裝 Miniflare 因快取不全失敗，改用經完整性校驗的 workerd 套件；未改專案依賴。

| 觀察項目 | 結果 |
| --- | --- |
| SQL 與 alarm 同交易 | 一起提交；故意拋錯後資料列及 alarm 一起回滾，既有 alarm 時間保持。 |
| 背景模型工具循環 | 自然 alarm 觸發真 AI SDK，處理兩次模擬 HTTP 回覆，執行一次 SQL 查詢工具。 |
| 程序重啟 | 使用同一持久目錄重啟，在新程序收到第一個 DO 請求前，alarm 已完成原待辦。 |
| 完成後重送 | 保持一筆工作、一次工具執行及原結果，未重新排程。 |
| 外部連線 | workerd 的 outbound service 攔截並回 403；沒有模型 API、LINE 或雲端呼叫。 |

原工作目錄可用 `node .audit/deployment-sol-runtime/run.mjs` 重跑，腳本、設定、日誌與重現說明保存在被 Git 忽略的 `.audit/deployment-sol-runtime/`。這是本機決策實驗，未隨此文件提交，也不是正式部署程式。全新 clone 尚無此工具；正式轉接時要將必要案例轉為可安裝、可重跑的專案驗證。

舊版 workerd 拒絕 `2026-12-02` 相容日期，故結果只證明上述版本的執行語意。未驗雲端 Free CPU、完整 `CaseService`、領取租期、批准、LINE 交付或真模型品質。實驗去重只忽略相同 ID，未驗不同內容的衝突拒絕；產品必須沿用完整身分比對。依據這個有限結果，繼續採 DO 原型方向，不宣稱產品已部署。

## 可逐項驗收的實作順序

1. 驗證 DO 執行環境的 SQL、alarm、AI SDK 與重啟行為，列出本機證據及雲端待驗項目。
2. 實作選案依據與持久工作。以合成 LINE 事件及可查回執的模擬 Drive 走完整流程，先驗同名選案、獨立批准及結果交付。
3. 接入使用者選定的模型 API。相同案例分別驗唯讀、明確案件、同名案件、來源衝突、提示注入及中文口語；追蹤呼叫數、延遲與用量，不只看最後文字。
4. 經部署授權後在 Free 帳號部署，量測入口與背景工作 CPU、用量、重啟及修復。再接私人 LINE 與 Google 測試帳號。未完成前不宣稱已可正式使用。

首個完整示範是「把這份資料歸到王先生那案」。兩個同名案件必須補問；選案後顯示來源與目標，另按確認才執行。重送測試要翻轉 `isRedelivery`，並另測不可變業務欄位衝突。舊批准、來源版本變更、權限撤銷、模型故意選第一案，以及外部已成功但本機未記錄，都要有明確結果；另驗「回答已產生、操作者被撤權、才開始派送」不會洩露案件內容。OCR、大附件、群組與多事務所營運留待後續。
