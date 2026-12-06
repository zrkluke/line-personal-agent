# Workers AI 真實模型與工具循環驗證

後續進度：案件 ID 查詢已修正，同一組四個真實模型合成案例通過既定驗收，見 [查詢流程修正紀錄](query-flow-verification.md)。以下保留第一次串接階段的失敗結果與當時設定。

日期為 2026-12-02。執行位置為使用者的 `C:\PythonSideProjects\line-personal-agent`，設定檔也是該目錄的 `.env`。

帳號 API 與 token 可用，但目前 Gemma 設定未通過整套 Agent 驗收。最後完整測試在明確案件中得到不必要的補問，測試依規則停止。這輪不將模型或平台標為正式採用。

## 已確認的範圍

使用者截圖顯示 Workers Free 為 Active，沒有付款方式。兩次基本 API 檢查均回 HTTP 200，分別取得合成連線文字與 `findCases` 工具呼叫。後續實際使用 AI SDK、原型工具與記憶體 SQLite，沒有使用模擬模型代替真實推論。

本輪只送出合成資料，沒有建立雲端服務、啟用付費方案、呼叫 LINE 或 Google，也沒有批准或派送歸檔。所有真實案例的 operations 筆數均為零。基本連線及各階段測試合計嘗試 20 次模型請求，包括一次未取得 HTTP 回覆的逾時；這不是費用或效能量測。

[Cloudflare 定價文件](https://developers.cloudflare.com/workers-ai/platform/pricing/)列出 Workers Free 的免費額度及用完後拒絕請求的規則。此處的費用前提限使用者本次確認的帳號與方案，不代表其他帳號或未來升級仍相同。

## 最後版本的設定

- 模型固定為 `@cf/google/gemma-4-26b-a4b-it`，只用 Cloudflare 官方帳號 Chat Completions 端點。
- 使用鎖定的 `@ai-sdk/openai-compatible@3.0.97`，沒有任意網址、模型路由或付費 fallback。
- 固定送出 `chat_template_kwargs: { enable_thinking: false }`。[官方 Gemma 範例](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/)示範此設定。本輪未證明它改善效能或整體品質。
- 保留原有五步、每步最多 600 輸出 tokens、每個案例 15 秒總時限及零自動重試。
- 每次測試命令最多嘗試 20 次請求。任何傳輸錯誤、額度或案例失敗後停止該輪，後續案例標為跳過。
- 設定直接解析專案 `.env`，只抽取兩個 Cloudflare 欄位，不採同名行程環境變數。這避免 Node `--env-file` 的環境優先規則選到其他憑證。[Node 官方說明](https://nodejs.org/api/cli.html#--env-filefile)
- 日誌只保存 HTTP 狀態、結束原因、文字格式、工具名稱與資料庫筆數，不保存 token、回覆全文或任意錯誤本文。

## 實際結果與限制

| 階段 | 觀察 | 結論 |
| --- | --- | --- |
| 最初 SDK 完整執行 | 8 次 HTTP 200。明確歸檔產生正確待確認提案；同名案件補問。來源案讀取後回未完成，當時未記錄回覆文字格式；矛盾案跳過。 | 舊版部分流程可執行，整輪失敗。 |
| 來源單案診斷 | 第一請求在 15 秒限制內沒有 HTTP 回覆，立即停止，無提案或操作。 | 此次確定逾時，不能用它解釋前一次一般文字問題。 |
| 補足安全診斷後的來源單案 | 2 次 HTTP 200，先 `tool_calls`，後 `stop/text`。 | 已定位不符合原始 JSON 格式的回覆。 |
| 只收斂 system 指令後 | 明確案件先兩次查詢，第三次請求碰到 15 秒總時限；其他案例跳過。 | 新提示詞版本未通過，不沿用舊版通過結果。 |
| 最後版本完整執行，關閉推理 | 2 次 HTTP 200，查案件後回 JSON 補問；本應建立提案卻沒有建立，其他案例跳過。 | `passed: false`，未達完整驗收。 |
| 最後版本來源單案 | 2 次 HTTP 200，查案件後回 JSON 補問，沒有讀來源或建立提案。 | 格式有效，但未完成使用者要求。案件矛盾單案因前案失敗未執行。 |

此輪沒有證明根本原因只在模型、提示詞或查詢工具其中之一。安全診斷只保留工具名稱，未保存查詢引數，因此不能據此宣稱模型看過正確查詢結果。下一個開發單位須用合成資料補足查詢證據，改善工具查找與回答，再重跑同一驗收。

「只依使用者要求才提案」是 system 指令，不能當成後端已能獨立辨識使用者意圖或免疫提示注入的證明。後端仍各自驗證案件權限、已讀來源、版本、案源一致性與批准。來源指令的真實模型驗收仍未通過。

案件矛盾案例允許 `ask` 或 `unfinished` 且提案、操作為零。即使未來此案例通過，也只代表沒有建立不一致操作，不能僅憑工具名稱宣稱已觀察到具體錯誤參數被拒絕。

## 可重跑的命令

型別檢查與 52 項離線測試已在原專案通過，獨立 reviewer 也在相同程式快照通過 52 項。離線展示完成提案保存與批准後的模擬歸檔。預設測試不呼叫模型 API。

```powershell
cd C:\PythonSideProjects\line-personal-agent
npm ci --ignore-scripts
npm run check
npm test
npm run demo
```

以下是明確啟動真實模型的命令，會消耗帳號的模型額度。本輪已完成執行，不需為了確認文件再次呼叫。

```powershell
npm run smoke:workers-ai
npm run smoke:workers-ai -- --case source-instruction
npm run smoke:workers-ai -- --case conflict
```

入口只讀取目前專案 `.env` 內的 `CLOUDFLARE_ACCOUNT_ID` 與 `CLOUDFLARE_API_TOKEN`。無檔案、設定無效或參數不合法時，在送出 API 前拒絕。不要把實際 token 放到範本、對話或公開 repo。

最新單次命令的白名單結果寫入 `.local/workers-ai/latest.json`。單案報告的 `passed` 只適用該案，不能取代完整套件結果。歷次完整與單案結果已另存本機 `.audit/workers-ai-*.json`，完整最後結果為 `.audit/workers-ai-live-final.json`，其 `passed` 為 `false`。

此測試階段未推送或部署，Git 提交狀態以版本紀錄為準。LINE 驗簽、真實 Google 授權、Drive 寫入、D1 及正式模型品質仍未驗收。