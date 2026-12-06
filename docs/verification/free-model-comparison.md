# 免費模型比較與選擇入口

查證與測試日期：2026-12-02。基準版本為 `651fa0e`。

**本輪沒有模型通過替換門檻，預設仍為 Gemma。** 新增的是受限的模型選擇與比較入口；這不是 Cloudflare Workers 部署驗收。程式仍在本機使用 Node.js 與 SQLite，透過 Workers AI 呼叫模型。

## 候選與提供者

| 模型 | 開發者 | 本次 API 提供者 | 選用依據 |
| --- | --- | --- | --- |
| `@cf/google/gemma-4-26b-a4b-it` | Google | Cloudflare Workers AI | 既有基準；原句失敗紀錄見 [指代調查](zh-reference-investigation.md)。 |
| `@cf/zai-org/glm-4.7-flash` | Z.ai／智譜 AI | Cloudflare Workers AI | 官方列出多語言與多輪工具呼叫能力。 |
| `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Meta | Cloudflare Workers AI | 官方列出工具呼叫，作為不同模型系列的對照。 |

依據：[GLM 模型頁](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/)、[Llama 模型頁](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/)。官方能力說明只作為候選資格，不代表本專案驗收已通過。

沿用使用者本次已確認的 Workers Free 帳號，不另辦模型開發者帳號、不新增付費服務。官方每日免費配額為 10,000 Neurons；Free 超額須升級，超限操作會失敗。GLM-4.7-Flash 與 Llama 3.3 Fast 不在查證當日的付費限定模型清單。這是有配額的免費測試，不是永久無限制使用保證。[Workers AI 定價與限制](https://developers.cloudflare.com/workers-ai/platform/pricing/)

Qwen3 30B 舊版與 Nemotron 3 120B 的模型頁均標示 2026-11-20 退役，因此本輪不採用。[Qwen3 舊版](https://developers.cloudflare.com/workers-ai/models/qwen3-30b-a3b-fp8/) · [Nemotron 3](https://developers.cloudflare.com/workers-ai/models/nemotron-3-120b-a12b/)

## 執行與保護

既有命令維持預設 Gemma；可用完整模型 ID 指定候選，參數順序為模型、測試組、單案：

```powershell
npm run smoke:workers-ai -- --model @cf/zai-org/glm-4.7-flash --suite zh --case archive
npm run smoke:workers-ai -- --model @cf/meta/llama-3.3-70b-instruct-fp8-fast --suite zh --case archive
```

省略 `--case archive` 才是完整繁中四案；省略 `--suite zh` 則使用原四案。命令會消耗模型額度。未知模型、錯誤順序或多餘參數在讀取 `.env` 與送出請求前拒絕，不自動退回其他模型發送。

白名單集中於設定邊界。每個 run 建立後只接受當次選定的模型；SDK 即使要求改用另一個白名單模型，也會在網路前被攔截。報告取實際綁定的模型 ID。`.env` 仍只讀帳號 ID 與 token，程序環境或檔案中的模型名稱不會暗中改變選擇。

每組最多二十次 HTTP、每次 Agent 查證最多五步、十五秒、每步最多 600 輸出 tokens，零自動重試，傳輸失敗後停止該組。沿用 `enable_thinking: false`；GLM 官方 API schema 也列出這個參數。[Cloudflare GLM schema](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/workers-ai-models/glm-4.7-flash.json)

## 本輪實測

提示、合成資料、Agent 邏輯、工具與成功條件均未改。先用 [繁中歸檔原句](zh-scenarios-verification.md) 作首關；首關未過就不以更多案例湊出成功結論。

| 執行 | HTTP 結果 | Agent 結果 | 判定 |
| --- | --- | --- | --- |
| GLM 原句 | 兩次 200 | 尚未查案件就要求提供案件名稱或 ID，之後以 `finishReply` 補問；零提案、零操作。 | 未通過。 |
| Llama 原句 | 200、400 | 以「甲」查到兩個候選，第二次請求被 API 拒絕，回 `unfinished`／`assessment-error`；零提案、零操作。 | 相容性關卡未過，無法據此判斷指代理解。 |
| Llama 錯誤診斷 | 200、400 | 為取得錯因另做一次相同測試，重現相同停止位置。 | 診斷，不算成功重試。 |

Llama 的 API 錯誤代碼為 `5006`，回報 messages 的 content 型別及必要欄位不符。另用相同第一步回覆離線重播 SDK，重建的下一步 payload 為字串 system/user、`content: null` 的 assistant 工具呼叫及字串工具結果。這份證據尚不足以判定是哪一層轉換造成拒絕，因此本輪未加入猜測性的內容改寫，也未移除工具結果來繞過錯誤。

兩候選均未過首關，完整繁中四案、原四案及「來源已給，但兩個先行詞皆可能」的獨立反例均未執行。反例須得到補問，且 trace 沒有 `checkArchiveTarget` 或 `proposeArchive`，資料庫提案與操作皆為零；既有缺來源的同名案不能替代它。替換預設前必須完成這些關卡，不拼接不同輪次成功結果。

本機忽略追蹤的證據為 `.audit/model-glm-archive.json`、`.audit/model-llama-archive.json`、`.audit/model-llama-diagnostic.json` 與 `.audit/model-llama-wire.json`。使用合成資料，沒有呼叫 LINE 或 Google API。

## 離線驗證與後續

`npm run check`、183 項測試及三個本機示範通過。新測試覆蓋候選送出與報告一致、未知設定拒絕、跨白名單覆寫攔截及 CLI 邊界；原 179 項回歸維持。Astra 獨立複查型別檢查與 75 項 Workers AI 測試通過。離線通過驗證的是模型選擇機制，不是模型語意品質。

接下來應分開處理模型品質與 Llama 的 API 相容性；其他免費服務仍需確認資格、憑證及工具相容性後再納入。模型服務與部署平台可以分開選。Cloudflare Workers、D1 及完整 LINE Agent 的免費部署仍待另外驗收。
