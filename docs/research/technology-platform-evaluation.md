# 單一 Agent 原型的技術與平台評估

查證日期：2026-12-01。範圍：實作語言、Agent SDK、託管、持久資料、背景工作、模型及資料政策。以下保留選型研究。後續已鎖定套件並完成 [離線原型驗證](../guides/offline-prototype.md)，2026-12-02 已確認 Workers Free 帳號並進行有限真實 API 合成測試，完整 Agent 驗收未通過，見 [實測紀錄](../verification/workers-ai-verification.md)。本專案尚未部署或完成外部整合。

## 目前決策

2026-12-02 使用者確認可提供 OpenAI 或 OpenRouter API。模型選擇與託管分開，部署維持零新增費用目標，模型供應商與測試預算另外設定。目前優先驗證 Workers Free 加 SQLite Durable Object，沿用 TypeScript 與 AI SDK；D1 是儲存備案。Workers AI 模型品質不再是平台採用前提。完整責任分工、限制與實作順序見 [外部模型與部署設計](../design/deployment-architecture.md)。

## 先前結論與採用條件

以下保留外部模型 API 尚未納入前的比較，舊有「模型與平台都必須免費」及 D1 優先順序由上方目前決策取代。

本案已確認 [單一 Agent loop 加 tools](../design/agent-design.md)。開發及測試要求零新增費用，正式部署只採雲端或託管。符合免費額度不等於已符合零扣款要求，必須核對實際帳號方案及每項依賴的超額行為。

**建議先驗證 TypeScript、AI SDK Core、Cloudflare Workers Free、D1 Free 與 Workers AI Free。** Agent 與案件後端仍在同一應用內分工。這是有條件的首選，不是已採用或已證明能承載完整法務助理。

| 層次 | 首選實驗組合 | 為何先測 | 採用前必須成立 |
| --- | --- | --- | --- |
| 語言與模型循環 | TypeScript、AI SDK Core | 現成工具循環、結構化介面與多供應商適配，能保留單一 Agent。 | 固定 SDK 及 provider 相容版本，工具參數與停止條件通過合成案例。 |
| HTTPS 入口與執行 | Workers Free | 有明確免費上限，適合小型 HTTP、OAuth、LINE 入口。 | 實際帳號是 Workers Free；LINE 驗簽、SDK 及工作處理符合 CPU、記憶體與背景限制。 |
| 案件與待確認資料 | D1 Free | 關聯資料、唯一鍵與批次交易可支援去重、批准及工作紀錄。 | 原子批准、工作領取及中斷恢復通過；不把檔案正文塞入案件資料庫。 |
| 模型 | Workers AI Free 的指定免費模型 | 可直接用 binding，免費上限用完報錯。 | 該模型確實可用於 Free，繁中、工具呼叫與資料處理條件通過。 |
| 模型起始候選 | Gemma 4 26B；GLM-4.7-Flash 作同平台對照 | 前者模型頁明列 function calling，後者有現行 SDK 範例。 | 不預先評誰較準。固定模型 ID、同一批合成案例；工具與最終 JSON schema 並用另外驗證。 |

上述產品能力的官方依據見 [AI SDK][S1]、[Workers 上限][W1]、[D1 價目][W2]、[D1 交易][W3]、[模型價目][M1]、[Gemma 模型][M2]、[Cloudflare 配接器][S2]。採用順序與維護取捨是本案工程判斷，沒有測量速度、成本或推理品質。

**託管備選是 Netlify Free、TypeScript 與內建 Postgres。** 它有較長的背景函式時間，適合 Workers CPU 或套件相容性過不了時比較；資料庫、函式與部署共用點數，必須先確認耗用與暫停後恢復方式。[背景函式][N1]、[Free 方案][N2]、[資料庫計量][N3]。

**語言備選是 Python 加 Pydantic AI Slim。** 當有明確 Python 文件解析工具需要重用，且找到符合預算的宿主，再以相同驗收比較。不能只因 Workers 有 Python/Pyodide 支援，就宣稱所有 Python 套件能在其上執行。[Pydantic AI][S3]、[Python Workers 套件][S4]。

## 實作技術比較

| 路線 | 能提供什麼 | 本案還要自己管理什麼 | 本輪判斷 |
| --- | --- | --- | --- |
| TypeScript 加 AI SDK Core | 工具 schema、多步循環、停止條件、模型供應商介面及結構化結果。 | LINE 身分與案件權限、來源版本、批准、持久工作及操作紀錄。 | 首選實驗。只保留一個循環，不為每類任務拆 Agent。[S1][S2] |
| Python 加 Pydantic AI Slim | 型別化工具、輸出驗證、依賴注入與延後工具結果。 | 同上；持久執行與平台相容性另驗。 | Python 路線備選。只裝選定 provider 所需套件。[S3][S4][S5] |
| LangGraph，TS 或 Python | 狀態圖、持久 checkpoint 與人工暫停恢復。 | 案件與外部操作仍須持久保存；恢復時節點可重跑，仍要防重複。 | 暫緩。多處恢復點確有收益時再比較，不因需要批准就先加圖引擎。[S6] |
| OpenAI Agents SDK，TS 或 Python | Runner、工具與人工批准，可保存 RunState。 | 個別模型及宿主適配、追蹤資料去向、案件業務狀態。 | 以 OpenAI 模型為主且有相符需求時重比，不能假定已有免費 API。[S7] |
| 直接用模型 SDK | 依賴較少，可完全掌握單一供應商的工具往返。 | 自行控制循環、call ID、停止條件、錯誤及跨廠商格式。 | 若 AI SDK 綑綁或 CPU 不合，列小型實作對照；不先維護兩套產品。 |
| Cloudflare Agents SDK 加 SQLite Durable Object | 平台原生的持久身分、狀態、排程與可恢復執行。 | 案件授權、批准版本與外部操作仍需明確所有者。 | 平台原生備選。不能把聊天狀態直接當案件資料，也不把同一批准在 D1 與 DO 各保存一份主狀態。[W4][W5] |

Cloudflare 現行 Workers AI 適配方式是從 `agents/models/ai-sdk` 匯入 `createAI`，搭配 `ai@^7`、`@ai-sdk/provider@^4`；舊 `workers-ai-provider` 已棄用。只用這個配接器不等於採用整套 Agents runtime、DO 或其其他工具。直接指定經核對的 provider 與模型，避免未核實的 Gateway 或付費 fallback。[S2]

版本快照：官方已發布 `ai@7.0.186`，Pydantic AI Slim 有 `2.77.0` 發行成品。後續離線原型已在鎖檔固定 `ai@7.0.186`、`zod@4.6.7`、`typescript@7.0.2`，並以 Node.js 24.15.0 驗證。Pydantic AI 仍為研究備選，沒有安裝。AI SDK v7 與 v6 範例的停止條件介面不同；provider、schema、runtime 及鎖檔須一起核對。[AI SDK 發布][S8]、[v7 遷移][S9]、[Pydantic AI Slim 發行][S10]。

原先 13 個候選的第一輪研究保留。完整工作區、通用 Shell、子代理或特定雲端供應商整合尚未成為起步必要條件，因此本輪不重做每個框架的原型，也不從未入選推論它不支援需求。

## 託管平台比較

| 平台 | 免費與超額行為 | 影響本案的限制 | 結論與來源 |
| --- | --- | --- | --- |
| Cloudflare Workers Free | 預設 Free；請求額度用完回錯誤。D1、Queues 與模型各有自己的配額。 | 普通 Free Worker 的 HTTP 及 Cron 為 10 ms CPU；網路等待不算 CPU。`waitUntil` 最多延長 30 秒。 | 有條件首選，CPU 不是已通過的條件。[W1][W2][W6][M1] |
| Netlify Free | Credit-based Free 每月 300 team credits，用完暫停，不自動充值。官網明列 Free 可商用。 | 背景函式最多 15 分鐘，排程函式最多 30 秒；資料庫運算及出站共用點數，頻繁查詢會阻止休眠。 | 託管備選；暫停期間入口、補派及資料存取待驗。[N1][N2][N3][N4][N5] |
| Render Free | 無付款方式時可用受限免費資源；已加付款方式時，部分流量及建置超額可能收費。 | Web 閒置 15 分鐘休眠；Free Postgres 30 天到期，無法作長期待確認資料的預設儲存。 | 短期預覽候選，不作可靠原型首選。[H1] |
| Vercel Hobby | 免費方案限個人非商用。SDK 的使用與託管方案不同。 | 不能將律師或事務所的業務服務直接視為符合 Hobby。 | 本案服務託管暫緩；不影響使用 AI SDK。[H2] |
| Google Cloud Run | 有免費額度；付費帳戶超額計費。現有 spend cap 可暫停合資格產品，但有在途與固定費用等限制。 | 資料庫、建置、附件及排程須各自核費；不能靠一般預算提醒保證零元。 | 保留容器／正式營運比較，不沿用現有帳單部署測試。[H3][H4] |
| Deno Deploy | 曾有 Free。官方於 2026-10-09 宣布六個月後關閉 Deploy。 | 平台遷移期限不適合此時開始新服務。 | 排除新採用，並非判定 Deno 程式語言不能使用。[H5] |
| Railway Free | 現行有每月 US$1 Free 額度，不能沿用「只有一次試用」的舊說法。 | 服務及資料庫共用小額額度；原生 Cron 僅 Trial 或付費方案。 | 暫緩，不把小額額度當已證明能長期跑排程。[H6][H7] |
| Fly.io | 現行無卡試用與有卡 Free 有不同條件。 | 有卡 Free 額度用完會自動轉 Pay As You Go。 | 不符合本輪零自動扣款要求。[H8] |

DO 的 Free SQLite 方案超額會拒絕操作，但其 CPU 表與 Workers Free 適用範圍須釐清。不能將普通 Worker 的 10 ms 直接套給全部 DO，也不能用 DO 表的 30 秒宣稱 Free 限制已解決；原生備選須另作版本及執行實測。[W1][W4][W5]

Cloudflare `workers.dev` 官方定位適合個人或非關鍵專案，可用於本輪測試。正式案件服務需另核對網域、LINE 來訪相容性、可靠性與費用，不把原型網址當正式服務承諾。[W7]

## 資料、排程與附件怎麼組合

D1 保存案件、來源參照、待確認動作、操作紀錄及待派送工作，使用唯一鍵和條件更新防止重複領取。官方 `batch()` 會在同一 SQLite 交易執行並一起提交；不能直接搬用互動式 `BEGIN/COMMIT`，也不提供跨 D1、Drive 或 LINE 的原子交易。批准與待執行工作須在同一資料庫交易保存，具體 SQL 與並行行為仍要測。[W3]

背景執行先比較兩個最小方案，再選一個：由 Cron 掃描 D1 工作表，或由 D1 outbox 派入 Queues 加速。若用 Queues，Free 訊息保留 24 小時，佇列只帶工作 ID；跨日待確認資料仍留 D1，未派送或過期訊息由工作紀錄補派。不因 Queues 提供重試就刪掉外部操作帳本，也不先加 Temporal、DBOS 或第二個工作引擎。[W6][W8]

OAuth client secret 及加密用金鑰使用 Workers Secrets；使用者 refresh token 的應用層加密、權限、撤銷及金鑰輪替仍要實作。Secrets 不等於把任意案件資料自動加密保存。[W9]

附件以受控 Google Drive 為正式歸檔位置。先測小型合成附件、串流與來源保存；不預先開啟可超額收費的 R2，也不把 OCR、掃描 PDF 或大型壓縮檔列為免費能力。LINE 附件的及時取得、暫存失敗與 Google 未授權時的處理另列驗收，不能先向使用者回報已保存。

Netlify 備選沿用相同案件責任，但以 Postgres 交易保存事件和待辦，再喚醒經驗證的背景函式，排程補派。背景呼叫只回 `202` 不代表案件處理完成。Free 資料庫閒置後休眠，運算共用 credits；排程頻率須用實際用量決定，不預先每分鐘空查。[N1][N3][N4]

## 模型與真實資料的界線

| 模型服務 | 本輪用途 | 主要限制與來源 |
| --- | --- | --- |
| Workers AI Free | 合成歸檔案例首選。先指定 Gemma 4 26B，保留 GLM-4.7-Flash 對照。 | 每日 10,000 Neurons，Free 用完報錯；部分模型另需付費方式，不能任選模型。Gemma 明列工具呼叫，與嚴格最終 JSON schema 同請求未驗證。[M1][M2][S2] |
| Gemini Developer API Free | 合成資料備選，先比較 Gemini 3.1 Flash-Lite。 | 台灣適用的 Unpaid 通則允許資料用於改善，並要求不提交敏感、機密或個人資料。免費能力不等於真實郵件適用。[M3][M4] |
| GroqCloud Free | 補充工具循環對照。 | 配額、工具及結構化輸出依模型；服務條款對專業建議有限制，不能從行政歸檔擴張為法律建議。[M5][M6] |
| OpenRouter Free | 需要跨模型補充時再測。 | 配額較少，資料規則取決於實際端點；不能讓免費路由自動換成未核實供應商或付費模型。[M7][M8] |

Workers AI 對標準無狀態推論承諾不訓練、原則不在完成後留存內容，但有例外。啟用日誌、快取、儲存或第三方轉接時，適用範圍不同。不把這份承諾直接推成已核准處理律師郵件。真實資料仍須核對選定設定、處理條款、Google Limited Use 與資料保存規則；本輪只用合成資料。[M9][M10]

此處的「模型品質」全部待實測，沒有繁中準確度排名。模擬模型只能驗證程式流程，不能代替工具選擇、案件歧義、來源引用及提示注入實驗。額度不足時停止模型工作並保存待辦，不自動升級或切付費供應商。

既有 ChatGPT、Claude 或 Google 訂閱的 API credits 須逐項確認資格、帳號連結及耗盡行為，不能概稱所有訂閱都帶 API，也不能反向概稱所有訂閱均無額度。本案沒有確認可安全使用的此類額度，因此不計入零費用前提。

LINE 方案另核對。Reply 與主動 Push 的計量不同，群組通知按接收人數計；月額度不足會失敗。雲端與模型免費不保證主動通知無限制。本輪沿用既有臺灣官方帳號，先查實際方案，不升級或開啟額外付費訊息。[LINE 價目與計量][L1]

## 接下來的可驗證單位

1. **固定第一組相容套件並完成離線契約測試。** 使用同一組合成來源，驗證查案件、查來源、補問及提議歸檔，拒絕錯誤工具參數、越權與舊批准。先不需要模型帳號或部署。結果只標為程式契約通過。
2. **驗證首選宿主的關鍵限制。** 有程式後才準備免費帳號與部署，核對實際 Free 方案、綑綁、原始 webhook 驗簽、D1 批次交易與並行領取、排程補派。實測 CPU、記憶體與冷啟動條件；結果不合就評估 DO 原生備選或 Netlify，不用未測假設硬撐。
3. **另驗模型語意與工具循環。** 固定模型、設定與合成案例，比較明確案件、同名多案、矛盾來源及來源內含指令。驗工具引數、輸出與停止行為。工具加最終 schema 不相容時，先用受驗證的工具提案，不承諾原生 schema 保證。
4. **故障與實際整合驗收。** 在事件提交後、批准保存後及 Drive 成功未記錄時中斷，確認重送、重啟和 Unknown 不造成重複操作。再接私人 LINE、Google 個人帳號及小型測試附件；Workspace 保留後續實測。

上述第 1 項離線程式契約已通過型別檢查、39 項測試及示範，範圍與限制見 [離線原型指南](../guides/offline-prototype.md)。2026-12-02 已核對 Workers Free 帳號並進行有限真實模型合成測試，結果未通過完整驗收，見 [實測紀錄](../verification/workers-ai-verification.md)。效能測試、雲端部署與外部整合仍未完成。正式營運若要求不中斷、更多附件或更強模型，重新評估預算及平台，不能由此免費原型推論正式成本為零。

2026-12-02 後續：修正案件 ID 查詢後，同一組四個真實模型合成案例通過既定驗收，離線測試共 57 項。這仍是有限功能與安全測試，不是正式模型品質或免費宿主部署驗收，見 [查詢流程修正紀錄](../verification/query-flow-verification.md)。

## 官方來源

[S1]: https://ai-sdk.dev/docs/agents/overview
[S2]: https://developers.cloudflare.com/workers-ai/configuration/ai-sdk/
[S3]: https://pydantic.dev/docs/ai/overview/install/
[S4]: https://developers.cloudflare.com/workers/languages/python/packages/
[S5]: https://pydantic.dev/docs/ai/tools-toolsets/deferred-tools/
[S6]: https://docs.langchain.com/oss/python/langgraph/interrupts
[S7]: https://openai.github.io/openai-agents-js/guides/human-in-the-loop/
[S8]: https://github.com/vercel/ai/releases/tag/ai%407.0.186
[S9]: https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0
[S10]: https://pypi.org/project/pydantic-ai-slim/2.77.0/
[W1]: https://developers.cloudflare.com/workers/platform/limits/
[W2]: https://developers.cloudflare.com/d1/platform/pricing/
[W3]: https://developers.cloudflare.com/d1/worker-api/d1-database/
[W4]: https://developers.cloudflare.com/agents/
[W5]: https://developers.cloudflare.com/durable-objects/platform/limits/
[W6]: https://developers.cloudflare.com/queues/platform/pricing/
[W7]: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
[W8]: https://developers.cloudflare.com/workers/configuration/cron-triggers/
[W9]: https://developers.cloudflare.com/workers/configuration/secrets/
[N1]: https://docs.netlify.com/build/functions/background-functions/
[N2]: https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/
[N3]: https://docs.netlify.com/build/data-and-storage/netlify-database/billing-and-usage/
[N4]: https://docs.netlify.com/build/functions/scheduled-functions/
[N5]: https://www.netlify.com/platform/
[H1]: https://render.com/docs/free
[H2]: https://vercel.com/docs/plans/hobby
[H3]: https://cloud.google.com/run/pricing
[H4]: https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps
[H5]: https://deno.com/blog/cloudflare
[H6]: https://docs.railway.com/pricing/free-plan
[H7]: https://docs.railway.com/reference/cron-jobs
[H8]: https://docs.fly.io/about/free-plan
[M1]: https://developers.cloudflare.com/workers-ai/platform/pricing/
[M2]: https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/
[M3]: https://aistudio.google.com/docs/models/gemini-3.1-flash-lite
[M4]: https://aistudio.google.com/docs/terms
[M5]: https://console.groq.com/docs/tool-use/overview
[M6]: https://console.groq.com/docs/legal/services-agreement
[M7]: https://openrouter.ai/docs/api_reference/limits
[M8]: https://openrouter.ai/docs/guides/privacy/provider-logging
[M9]: https://developers.cloudflare.com/workers-ai/platform/data-usage/
[M10]: https://developers.google.com/workspace/workspace-api-user-data-developer-policy#limited-use-of-user-data
[L1]: https://developers.line.biz/en/docs/messaging-api/pricing/
