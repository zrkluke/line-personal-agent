# 文件導覽

文件依用途分為設計與需求、操作指南、驗證紀錄及選型研究。開始開發時先看設計與操作指南；驗證與研究文件保留各階段的結果，閱讀時請注意日期與適用範圍。

## 從任務找文件

| 想做什麼 | 先看哪份 |
| --- | --- |
| 了解功能範圍與完成條件 | [需求與驗收](design/requirements-and-acceptance.md) |
| 修改案件、工具、補問或批准流程 | [Agent 設計](design/agent-design.md) |
| 了解部署架構與執行責任 | [部署架構](design/deployment-architecture.md) |
| 第一次執行本機原型 | [離線原型指南](guides/offline-prototype.md) |
| 修改 LINE 收件、驗簽或重送處理 | [LINE 本機收件原型](guides/line-webhook-prototype.md) |
| 驗證 Workers、背景工作或 LINE 交付 | [Workers 測試與驗證](guides/cloudflare-test-worker.md) |
| 準備 LINE 與 Google 測試帳號 | [測試環境設定](guides/test-environment-setup.md) |

## 設計與需求：`design/`

已確認的行為、架構與驗收條件，修改功能前先讀相關文件。

- [單一 Agent 設計](design/agent-design.md)
- [部署架構](design/deployment-architecture.md)
- [需求與驗收基準](design/requirements-and-acceptance.md)

## 操作指南：`guides/`

環境準備、執行方式與原型限制。文件內的歷次測試結果只代表當次驗證範圍。

- [離線原型](guides/offline-prototype.md)
- [LINE 本機收件原型](guides/line-webhook-prototype.md)
- [Cloudflare Workers 測試版](guides/cloudflare-test-worker.md)
- [LINE 與 Google 測試環境設定](guides/test-environment-setup.md)

## 驗證紀錄：`verification/`

保存問題、修正、實驗結果與未完成項目；舊紀錄不代表目前版本的完整驗收狀態。

| 主題 | 文件 |
| --- | --- |
| 初次模型觀察與串接 | [試用頁觀察](verification/model-playground-verification.md)、[Workers AI 工具循環](verification/workers-ai-verification.md) |
| 查詢、衝突與補問接續 | [查詢流程](verification/query-flow-verification.md)、[案件衝突](verification/conflict-flow-verification.md)、[補問接續](verification/clarification-resume-verification.md) |
| 回覆格式與停止行為 | [回覆格式](verification/reply-format-verification.md)、[來源回答診斷](verification/source-answer-diagnostics.md)、[終答停止標記](verification/terminal-stop-verification.md) |
| 繁中語意與模型比較 | [口語案例](verification/zh-scenarios-verification.md)、[口語指代調查](verification/zh-reference-investigation.md)、[免費模型比較](verification/free-model-comparison.md) |

## 選型研究：`research/`

保存研究背景、候選比較與當時決策。價格、平台能力及進度以文件內日期為準；目前實作與後續順序請先看設計與操作指南。

- [研究計畫與階段紀錄](research/research-plan.md)
- [技術與平台評估](research/technology-platform-evaluation.md)
- [雲端部署比較](research/cloud-deployment-research.md)
- [跨平台搬移研究](research/deployment-portability-research.md)
- [LINE API 研究](research/line-api-research.md)
- [Google 整合研究](research/google-integration-research.md)
- [13 個框架比較](research/framework-comparison.md)

框架細部研究集中於 `research/frameworks/`：

- [Agent 執行環境](research/frameworks/agent-runtimes.md)
- [OpenAI 選項](research/frameworks/openai-options.md)
- [Python 與雲端框架](research/frameworks/python-cloud-frameworks.md)
- [工作流與 TypeScript 選項](research/frameworks/workflows-typescript.md)

## 新文件放哪裡

依主要用途選擇上述目錄，並在本頁加入連結。設計決策放 `design/`，可重複操作的步驟放 `guides/`，特定日期的驗證與診斷放 `verification/`，候選方案與資料研究放 `research/`。同一主題用連結串接，避免複製多份內容。
