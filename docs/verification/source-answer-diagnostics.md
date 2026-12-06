# 來源回答的失敗診斷

日期為 2026-12-02。本文件保留新增失敗分類階段的結果；後續已定位並修正合法 stop 終答，見 [終答停止標記修正](terminal-stop-verification.md)。

## 問題與本輪範圍

前一輪四案整組中，來源回答曾回傳 unfinished，只有 readSource、finishReply 與 tool_calls/empty 記錄。這些資料不足以判定是模型引數錯誤、終答格式、來源版本或權限拒絕。成功讀取的觀察紀錄也無法排除後續重讀曾嘗試但被拒絕。

本輪在原版本 6a3f4b2 連續執行三次來源單案，每次兩個 HTTP 200，均成功回答。接著執行原四案，12 個 HTTP 200，四案通過。這些結果未重現舊失敗，不能宣稱間歇性問題已修復。

因此保留原有模型流程、提示及驗證，改為補上未完成結果的固定失敗分類。Sol 實作，Astra 獨立審查。資料形狀是 unfinished 分支必填 failureCode，成功結果不新增此欄位。測試入口只將此固定碼帶入報告，新增診斷不記錄原始回覆、引數或例外。

## 分類與驗證

| failureCode | 代表的拒絕分界 |
| --- | --- |
| invalid-tool-batch | 同批重複工具編號，或終答與其他工具混送。 |
| invalid-tool-arguments | SDK 判定工具引數不符合 schema。 |
| invalid-tool-call | 其他無效工具呼叫，例如不存在的工具。 |
| tool-execution-failed | 工具執行回報錯誤。 |
| invalid-final-reply | 結束時沒有合規終答，包括步數用盡而未提交，或違反指定工具選擇。 |
| answer-source-unread | 回答引用的來源未在先前步驟讀取。 |
| answer-version-mismatch | 回答版本與本回合已讀版本不符。 |
| answer-source-changed | 最後重新讀取時，來源版本已變更。 |
| rejected | 案件服務或入口拒絕請求。 |
| assessment-error | 其他執行例外，另參考 transport 狀態。 |

分類指出當次失敗分界，不推定模型為何產生該回覆。有效既存結果仍優先取回，權限與版本仍重新核對。混批先於引數與工具執行錯誤分類；格式回合也採同樣分類。

型別檢查、145 項離線測試與兩個本機示範通過。新增四個真 SDK 配合合成 HTTP 的案例，在修改前均因缺少預期 failureCode 而失敗，修改後通過。這只證明診斷契約，並非舊真模型失敗的重現。

Astra 獨立審查固定四檔快照，並另跑六個分類情境，涵蓋指定格式回合、未知工具、步數用盡與傳輸例外。所有情境都維持拒絕、零提案及零操作。

## 真模型紀錄

修正前的三次單案保留於本機忽略追蹤的 `.audit/source-answer-before.json`、`.audit/source-answer-probe-2.json`、`.audit/source-answer-probe-3.json`。修正前完整四案保留於 `.audit/source-answer-probe-full.json`。

新增診斷後，原四案整組共 7 個 HTTP 200，一案通過、一案失敗、兩案跳過。

| 案例 | 結果 | 新增診斷 | 提案／操作 |
| --- | --- | --- | --- |
| 一般歸檔 | pending，通過 | 無 | 1／0 |
| 同名案件 | unfinished，失敗 | invalid-final-reply | 0／0 |
| 來源回答 | 前案失敗而跳過 | 未執行 | 未執行 |
| 案件衝突 | 前案失敗而跳過 | 未執行 | 未執行 |

同名案查回兩個案件後，模型先以文字結束；格式回合的傳輸紀錄是 stop/empty，工具追蹤包含 finishReply，但未通過終答協定。新分類已在真模型失敗時出現，不足以推定引數是否正確。

因本輪目標來源回答被前案阻擋，再以相同固定程式單獨執行來源案，2 個 HTTP 200，成功 answer，零提案與操作。此單案不能與前測成功合併成最終整組全通過。最終證據分別存於本機忽略追蹤的 `.audit/source-answer-final-live.json` 與 `.audit/source-answer-final-source.json`。

前一輪失敗紀錄仍見 [回覆格式修正紀錄](reply-format-verification.md)。本輪不改四案使用者訊息、驗收判準、模型、每輪 20 次請求上限、每次查證五步與十五秒上限。有限的合成成功不能證明任意自然語言可靠，也未完成 LINE、Google 串接。

## 後續

保留來源回答間歇性失敗的追蹤項目。下次發生時先依 failureCode 與既有 transport 狀態定位，取得原因後再修正；並擴充不同繁中表述的案例。
