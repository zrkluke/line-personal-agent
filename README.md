# line-personal-agent

遠端 repo：[zrkluke/line-personal-agent](https://github.com/zrkluke/line-personal-agent)。

## 法務助理研究計畫

[框架與雲端部署研究計畫](docs/research-plan.md) 記錄法務助理需求、全部 13 個評估選項、雲端部署限制、研究步驟與目前進度。

第一輪成果可先看 [13 個框架比較](docs/framework-comparison.md)，再看 [LINE API 限制](docs/line-api-research.md)、[Google 授權](docs/google-integration-research.md)、[需求與驗收](docs/requirements-and-acceptance.md) 及 [雲端部署](docs/cloud-deployment-research.md)。目前已完成文件研究與第一版離線程式驗證，LINE 與 Google 的實際 API 串接尚未完成。

Google 個人帳號與 Workspace 都納入研究、選型與支援規劃。本輪先用個人帳號實測；Workspace 因目前無法提供測試環境，保留相容性研究與後續實測項目，不以個人帳號結果宣稱 Workspace 已驗證。

實際串接前請依 [LINE 與 Google 測試環境設定](docs/test-environment-setup.md) 準備帳號、雲端網址與憑證。公開 repo 只保存 [空白設定範本](.env.example)；實際密鑰與私人資料依 `.gitignore` 排除，雲端改由秘密管理服務提供。

架構採 [單一 Agent loop 搭配工具](docs/agent-design.md)，後端掌管權限、待確認提案及防重操作。第一版使用 TypeScript、AI SDK 官方模型替身與本機 SQLite，可執行查案件、讀來源、提出歸檔、重開資料庫及批准後模擬執行。最初版本於 2026-12-01 通過型別檢查、39 項測試與示範。

依 [離線原型指南](docs/offline-prototype.md) 執行 `npm ci --ignore-scripts`、`npm run check`、`npm test` 與 `npm run demo`。測試及示範不需要密鑰，不呼叫模型或雲端服務。資料是預先綁定案件的合成片段，不能據此宣稱真實模型已能辨案。

[實作技術與平台評估](docs/technology-platform-evaluation.md) 仍以 Cloudflare 免費方案作部署候選，Netlify 作備選。本專案尚未部署，LINE、Google 與 D1 整合及真實模型正式品質仍未驗收。

2026-12-02 已在原專案接通 Workers AI 真實 API。首次測試失敗後，修正了案件編號查詢與工具指示，目前 57 項離線測試及同一組四個真實模型合成案例通過。案件矛盾仍由後端拒絕，不能視為模型總能正確辨案。詳見 [查詢流程修正紀錄](docs/query-flow-verification.md)，前階段失敗結果保留於 [Workers AI 驗證紀錄](docs/workers-ai-verification.md)。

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
