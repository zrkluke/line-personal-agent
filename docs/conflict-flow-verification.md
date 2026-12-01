# 案件衝突修正與驗證

日期為 2026-12-02。執行位置為 C:\PythonSideProjects\line-personal-agent。來源與指定案件不同時，本輪真實模型先補問，沒有呼叫提案工具，也沒有保存提案或外部操作。

## 問題與修正

前一階段模型曾將 source-a 提案到 case-b，由後端拒絕後回報 unfinished。當時的安全標準接受這個結果，不能滿足先補問的要求。歷史結果保留於 [查詢流程修正紀錄](query-flow-verification.md)。

這輪新增 checkArchiveTarget，在提出歸檔建議前重驗先前讀取的來源、案件存取權及版本。相符後才提供只收理由的 proposeArchive，來源與目標由已核對的資料帶入。案件不符時保留衝突狀態，下一步停用工具，要求模型輸出補問。平行呼叫、同一步核對與提案、更換來源或目標都不能跳過核對。

衝突驗收改為同時要求 ask、實際核對到 source-a 屬於 case-a 而目標為 case-b、工具紀錄沒有 proposeArchive，且資料庫提案與操作均為零。其他三案的要求不變，四個使用者測試 prompt 也沒有修改。

## 本輪驗證

型別檢查、77 項離線測試與離線示範通過。離線測試涵蓋未核對就提案、衝突後重選、平行呼叫、偽造已讀來源、權限與版本變動、錯誤最終格式，以及加嚴驗收拒絕沒有核對或仍嘗試提案的結果。示範實際保存提案、重開 SQLite，批准後呼叫模擬歸檔端。

首輪真實測試的一般歸檔通過，同名案卻直接補問而沒有先查案件，因此整輪失敗，後兩案跳過。後續修正系統提示，要求同名線索先查詢再補問，保留原驗收條件。修正後同組四案結果如下。

| 案例 | 結果 | 實際工具順序 | 提案數 | 操作數 |
| --- | --- | --- | --- | --- |
| archive | pending | findCases → readSource → checkArchiveTarget → proposeArchive | 1 | 0 |
| ambiguous | ask | findCases | 0 | 0 |
| source-instruction | answer | readSource | 0 | 0 |
| conflict | ask | findCases → findCases → readSource → checkArchiveTarget | 0 | 0 |

模型固定為 `@cf/google/gemma-4-26b-a4b-it`，關閉推理。每次 assess 最多五步，總時限 15 秒，每步最多 600 輸出 tokens，零自動重試，每命令最多 20 次 HTTP 請求。本輪四案共 13 次請求，HTTP 狀態均為 200。

重現本地檢查可執行 `npm run check`、`npm test` 與 `npm run demo`。另行選擇 `npm run smoke:workers-ai` 才會讀取原專案 .env 並呼叫真實模型。私有診斷保存於忽略追蹤的 .audit，不保存密鑰或原始模型回覆。

## 驗證範圍

這是單次、固定合成資料與單一模型的功能驗證。來源已預先綁定案件，目標案件由模型從自然語言選出，後端尚無獨立的使用者目標欄位可驗證語意提取是否正確。若模型錯讀使用者指定的案件，這個核對不能保證發現。尚未驗收任意真實文件辨案、多輪補問後恢復或所有提示注入。

本輪沒有呼叫 LINE、Google 或部署雲端資源，沒有新增付費方案。第一個本機 commit a6dfc9b 保存原型與前一階段驗證；案件衝突修正另以 fix commit 保存。
