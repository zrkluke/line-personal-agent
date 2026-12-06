# line-personal-agent

遠端 repo：[zrkluke/line-personal-agent](https://github.com/zrkluke/line-personal-agent)。

文件入口：[文件導覽](docs/README.md)，依設計與需求、操作指南、驗證紀錄、選型研究分類。第一次執行請看 [離線原型指南](docs/guides/offline-prototype.md)；修改功能前先看 [Agent 設計](docs/design/agent-design.md) 與 [需求與驗收](docs/design/requirements-and-acceptance.md)。

## 法務助理研究計畫

[框架與雲端部署研究計畫](docs/research/research-plan.md) 記錄法務助理需求、全部 13 個評估選項、雲端部署限制、研究步驟與目前進度。

第一輪成果可先看 [13 個框架比較](docs/research/framework-comparison.md)，再看 [LINE API 限制](docs/research/line-api-research.md)、[Google 授權](docs/research/google-integration-research.md)、[需求與驗收](docs/design/requirements-and-acceptance.md) 及 [雲端部署](docs/research/cloud-deployment-research.md)。

Node.js 和 Cloudflare 的本機測試版可在背景處理 LINE 事件，執行查案、選案與批准，並在模擬送出前重驗權限、記錄交付。Workers Free 測試版已用 refresh token 換發 Google 權杖，並用合成案件從 LINE 選案、批准，將來源摘錄實際寫入私人 Drive 資料夾。[LINE 本機原型](docs/guides/line-webhook-prototype.md) · [Cloudflare 測試與雲端實測](docs/guides/cloudflare-test-worker.md)

[三種部署方案比較摘要](docs/research/cloud-deployment-research.md#三種部署方案比較摘要) 保存 2026-11-06 的月費假設。2026-11-09 曾建議 TypeScript、Node.js、LangGraph、Postgres 與 Docker，先 Render 再 Cloud Run。這是尚未實作的歷史研究，已由十二月的 TypeScript、AI SDK、本機 SQLite 單一 Agent 原型取代。M01 至 M08 保留為正式部署的後續驗收，不是目前本機原型的前置條件。[當時的元件分工](docs/research/cloud-deployment-research.md#目前建議的第一個原型) 保留供正式部署時比較。

[跨平台部署與搬移成本研究](docs/research/deployment-portability-research.md) 說明重新評估的理由、各方案要改哪些部分、一次性投入與持續費用，以及切換和回復方式。[M01 至 M08 搬移驗收](docs/design/requirements-and-acceptance.md#跨平台搬移驗收) 包含同一套程式、資料、未完成任務、排程與授權的搬移，尚未實測。

未來代管採客戶持有帳號與帳單，再授權代管者。[代管方式比較](docs/research/cloud-deployment-research.md#客戶持有帳號與帳單的代管方式) 說明三者的成員權限、跨客戶管理與費用影響；目前比較已計入 Render 多人管理需要的 Pro 工作區費用。

Google 個人帳號與 Workspace 都納入研究、選型與支援規劃。本輪先用個人帳號實測；Workspace 因目前無法提供測試環境，保留相容性研究與後續實測項目，不以個人帳號結果宣稱 Workspace 已驗證。

實際串接前請依 [LINE 與 Google 測試環境設定](docs/guides/test-environment-setup.md) 準備帳號、雲端網址與憑證。公開 repo 只保存 [空白設定範本](.env.example)；實際密鑰與私人資料依 `.gitignore` 排除，雲端改由秘密管理服務提供。

架構採 [單一 Agent loop 搭配工具](docs/design/agent-design.md)，後端掌管權限、待確認提案及防重操作。第一版使用 TypeScript、AI SDK 官方模型替身與本機 SQLite，可執行查案件、讀來源、提出歸檔、重開資料庫及批准後模擬執行。最初版本於 2026-12-01 通過型別檢查、39 項測試與示範。

依 [離線原型指南](docs/guides/offline-prototype.md) 執行 `npm ci --ignore-scripts`、`npm run check`、`npm test` 與 `npm run demo`。測試及示範不需要密鑰，不呼叫模型或雲端服務。資料是預先綁定案件的合成片段，不能據此宣稱真實模型已能辨案。

[實作技術與平台評估](docs/research/technology-platform-evaluation.md) 保存先前選型研究；目前優先驗證 Cloudflare 免費託管與外部模型 API。部署、LINE、Google 整合及真實模型正式品質仍未驗收。

2026-12-02 前一階段已加上歸檔前案件核對。來源所屬案件與指定目標不同時，本回合停用工具並補問，不提出錯案建議。當時型別檢查、77 項離線測試、離線示範及加嚴後的四個真實模型合成案例通過。這只驗證固定合成資料與模型選出的目標，不代表已能可靠辨識任意自然語言案件。歷史結果見 [案件衝突修正紀錄](docs/verification/conflict-flow-verification.md)。

補問接續階段通過型別檢查、94 項離線測試及兩個示範。重開 SQLite 後可取回原補問，無須呼叫模型；選擇案件、來源及版本後仍需獨立批准。額外真實模型回歸的一般歸檔通過，但同名案回覆格式不符而停在未完成，後兩案跳過，整組未通過。詳見 [補問後接續歸檔](docs/verification/clarification-resume-verification.md)。

已修正合法補問因停止標記而被拒絕的問題。型別檢查、161 項離線測試、兩個示範及最後四個真模型合成案例全部通過；真模型重驗也實際走過新增的 stop 終答路徑。來源權限、版本、人工批准與呼叫上限維持。詳見 [終答停止標記修正](docs/verification/terminal-stop-verification.md)。有限合成驗證不代表所有自然語言或外部串接已完成。

已完成 LINE 本機收件原型：原始內容驗簽、伺服器白名單身分、整批保存及重送去重。型別檢查、179 項離線測試與三個本機示範通過。尚未接上真實 LINE、Agent 工作者或 Google。詳見 [LINE 本機收件原型](docs/guides/line-webhook-prototype.md)。

新增繁中口語套件後，真模型仍有過度補問；同名案個別測試通過，唯讀案逾時，衝突案尚未執行，不能宣稱整組通過。詳見 [繁中口語案例驗證](docs/verification/zh-scenarios-verification.md)。

已新增 [免費模型比較入口](docs/verification/free-model-comparison.md)，可明確選擇 Gemma、GLM 或 Llama，並阻擋測試途中切換模型。183 項離線測試與三個示範通過；GLM 與 Llama 的真模型首關均未通過，預設維持 Gemma。此處比較 Workers AI 模型能力，尚未驗收 Cloudflare Workers 部署。

## pstack 技能

此 repo 的 `.agents/skills/` 已安裝 pstack，採用支援 Codex 的 [pstack 社群移植版](https://github.com/michael-denyer/pstack-claude)，原始專案為 Cursor 收錄的 [pstack](https://github.com/cursor/plugins/tree/main/pstack)。

- 安裝日期：2026-11-03。
- 上游版本：[`513c0886b79abb04065293581a4ef7e70049e4f2`](https://github.com/michael-denyer/pstack-claude/tree/513c0886b79abb04065293581a4ef7e70049e4f2)。
- 安裝範圍：僅限此 repo，共 67 個 skill 目錄，包含 24 個 `principle-*` 參考技能；保留上游內容。
- Codex 會從專案的 `.agents/skills/` 載入技能，詳見 [OpenAI Docs](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)。

### 使用方式

在這個專案的 Codex 對話中直接指定技能，例如：

```text
用 poteto-mode 幫我規劃並完成這個功能：……
```

需要設定各角色使用的模型與推理程度時，可說：

```text
用 setup-pstack 設定 Codex 可用的模型與推理程度。
```

這次採用 skills 安裝方式，沒有安裝 plugin 的自動啟動 hook。工具與模型的 Codex 對應方式見 [Codex 相容說明](.agents/skills/poteto-mode/references/codex-tools.md)。部分工作流程需要額外工具，例如 GitHub CLI 或 Bun，依實際使用的技能再安裝。

### 更新與授權

這份安裝固定在上述版本，不會自動更新。更新時請查看[上游說明](https://github.com/michael-denyer/pstack-claude#other-harnesses)，確認新的版本，再更新此 repo 中的完整 pstack skills，並同步記錄版本。

授權與來源聲明保留於 [licenses](.agents/skills/poteto-mode/references/licenses/)，包含 MIT 授權、Cursor 衍生內容授權與 skills 安裝的來源聲明。
