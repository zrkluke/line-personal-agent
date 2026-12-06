# Cloudflare Workers 測試版

這個測試版驗證 LINE 事件從 Workers 進入 SQLite Durable Object，再由 alarm 執行案件查詢、選案與批准，保存並模擬交付回覆。Node.js 和 Workers 共用案件、按鈕、批准與交付規則。本機測試使用 OpenAI 介接程式，並以本機服務替代 API。案件使用合成資料，LINE Reply API 由本機替身接收。測試頻道已完成一則真實 LINE 私訊的收發驗證。

## 重跑驗證

安裝專案鎖定的開發依賴，以及 Cloudflare 的 `workerd` 執行檔。本輪使用 `workerd 1.20260430.1`、相容日期 `2026-04-30`。如果 `workerd` 已在 PATH，可直接執行：

```powershell
npm run test:cloudflare
```

或把可執行檔路徑傳給測試指令：

```powershell
npm run test:cloudflare -- C:/path/to/workerd.exe
```

測試分別載入 `wrangler.jsonc` 指定的入口及本機觀察入口。它們使用合成 LINE 設定、臨時 SQLite 目錄與 localhost 連接埠。workerd 只把預期的 OpenAI、LINE Reply 與附件 API、Google OAuth 和 Google Drive API 請求交給本機替身，其餘出站請求一律拒絕。測試結束會清除臨時目錄。

## OpenAI 模型設定

Workers 用 `OPENAI_MODEL` 指定支援 Chat Completions 工具呼叫的模型，並從 Worker secret `OPENAI_API_KEY` 讀取金鑰。填入模型 ID 和金鑰後，Worker 才會呼叫模型。若缺少設定，文字事件會留在待處理佇列。

用 GPT‑6 Luna 測試時，設定 `OPENAI_MODEL=gpt-6-luna`。Luna 在 Chat Completions 使用工具時，介接程式會送出 `reasoning_effort: "none"`。

模型請求只送往 OpenAI 的固定端點，收到重新導向時結束本輪呼叫。每次呼叫沿用 600 token 輸出上限，包含推理 token，並傳送 `store: false`。[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)

本機測試自動注入合成金鑰與模型名稱。真模型測試須另行確認模型、用量額度與資料政策，並先用合成案件驗證。 [部署架構](../design/deployment-architecture.md)

## 驗證範圍

- 正式入口接受簽章事件，測試觀察路由只存在測試入口。
- 用 Web Crypto 核對原始位元組。缺少或重複簽章、錯誤帳號與超過 64 KiB 的串流各有固定回應。
- 沿用 Node.js 入口的白名單及事件解析。相同事件重送只保存一次，文字和按鈕共用事件鍵。任一事件衝突就整批回滾，既有 alarm 時間保留。
- 重開 workerd 後，在第一次向 Durable Object 查詢前，兩次自然 alarm 已處理 32 筆事件並保存草稿。再次送入相同事件，完成時間不變。
- 透過同一個 Agent 循環讀取來源、核對案件並保存選案按鈕。使用者選案後才建立待批准提案，獨立批准後才入列歸檔工作。完成答覆、補問與操作狀態都保存為待送草稿。
- 跨帳號使用按鈕會被拒絕，來源改版後不能用舊選案建立提案。重複點批准及 webhook 重送均只有一筆歸檔工作。
- 用舊版資料庫狀態重啟後，未完成事件會產生草稿，已完成事件保留原紀錄。缺少模型時保存的文字，在配好模型後會由既有 alarm 自行處理。

接收事件和排定 alarm 使用同一筆儲存交易。每個 Durable Object 依入列順序處理，領取時排定租約到期的恢復時間。模型呼叫在交易外執行。工作者必須持有有效租約才能保存案件異動、按鈕與回覆。草稿和事件完成狀態同交易提交。升級時只替尚未完成的舊收件補上工作。隊首需要模型時，若模型尚未配置，會保留待辦並延後喚醒。[SQLite 交易](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transaction) · [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

- 本機模型替身核對端點、假金鑰、模型名、工具及輸出上限。限流或重新導向會保存未完成草稿，下一筆事件仍可使用模型。

## LINE 回覆與交付紀錄

Worker 使用 `LINE_CHANNEL_ACCESS_TOKEN` secret 啟用 LINE Reply API。啟用後，首次通過驗簽的事件會短存 reply token，效期從收件時間起算，最多一分鐘。重送事件沿用原收件，無法換 token 或延長期限。如果首次成功收到的就是重送事件，另以事件發生後 20 分鐘為上限。未配置 secret 時，Workers 仍會保存草稿，當時的收件也不會保存 reply token。[LINE Reply API](https://developers.line.biz/en/reference/messaging-api/nojs/#send-reply-message)

派送交易建立 `sending` 時，同時取出並刪除 token。無權派送時直接刪除，逾期 token 由 alarm 清理。文字回覆可附確認來源或批准的快速回覆按鈕。附件選案以 Flex 卡片顯示。缺少或過期的 token 會記為 `failed`。LINE 明確拒絕也會記為 `failed`，無法確認是否受理則記為 `unknown`。HTTP 200 時保存 `X-Line-Request-Id` 作為受理回執。[LINE 快速回覆](https://developers.line.biz/en/docs/messaging-api/using-quick-reply/)

本機測試使用假 channel access token。驗證涵蓋文字、按鈕、回執、缺少或過期的 token、撤權，以及結果不明後的 webhook 重送。這些狀態都不會改走 Push API。

派送前讀回原始已驗簽事件，重新核對收件者、案件權限、來源版本、提案期限與按鈕。重驗、記錄 `sending` 和排定進一步喚醒同交易提交，之後才呼叫傳送端。受理時保存回執，撤權時取消，確認未送出時記錄失敗。無法確認結果，或受理後尚未保存回執就中斷時，保留待核對狀態，不自動重送。

同一個 alarm 管理案件待辦、可派送草稿與傳送中紀錄的到期檢查。未配置傳送端時保留待送草稿，等下一個有效事件或本機啟動訊號喚醒。已在傳送中的紀錄即使傳送端無法使用，也會按租約到期時間恢復。

## Google Drive 歸檔本機驗證

選案後的批准卡會標明來源版次與目的地，以及將保存該版摘錄為 UTF-8 文字檔。只有按下這張卡的「批准歸檔」才會入列。Workers 送出前重驗 LINE 身分綁定、案件與來源權限、來源版本、批准期限和案件指定的資料夾。舊版的模擬批准無法觸發 Drive 寫入。

寫入前會檢查目的地是憑證持有者擁有、未分享且可寫入的 My Drive 資料夾。Drive 新檔會繼承父資料夾的權限，因此雲端測試應使用專用私人資料夾。資料夾檢查與建立檔案是兩次 API 呼叫，執行期間需維持該資料夾的私人設定。 [檔案資源](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) · [Drive 分享](https://developers.google.com/workspace/drive/api/guides/manage-sharing)

Worker 用 `files.create` 上傳該版摘錄，成功後保存 Drive 檔案 ID。明確拒絕會暫停歸檔，須重新確認並批准。若可能已寫入但沒有回執，或上傳期間中斷，操作保留待核對且不重送。核對時可用同一 OAuth 應用程式，在指定資料夾內搜尋檔案的 `appProperties.operationKey`。 [建立檔案](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create) · [搜尋檔案屬性](https://developers.google.com/workspace/drive/api/guides/search-files#query_string_examples)

本機測試以合成案件與 Google Drive API 替身驗證單次寫入、撤權、共享資料夾、重送及中斷後恢復。

### Google OAuth 權杖更新

用原本的 OAuth 用戶端與 `drive.file` 權限重新執行 Google 授權，要求離線存取（`access_type=offline`）。將 Google 核發的 refresh token、OAuth client ID 和 client secret 分別存為 Worker secrets `GOOGLE_DRIVE_REFRESH_TOKEN`、`GOOGLE_OAUTH_CLIENT_ID`、`GOOGLE_OAUTH_CLIENT_SECRET`。若只做單次測試，也可單獨設定短效憑證 `GOOGLE_DRIVE_ACCESS_TOKEN`。設定了 refresh token 時會使用更新流程。 [Google OAuth 權杖更新](https://developers.google.com/identity/protocols/oauth2/web-server#offline)

只有已批准的歸檔待辦需要存取 Drive 時才會換發 access token。Worker 在記憶體重用仍有效的權杖，快到期時提前更新。若資料夾查詢回 HTTP 401，Worker 最多更新權杖並重查一次。若更新遭拒，歸檔會暫停。檔案上傳仍沿用原有防重送規則。

Google 對外部 OAuth 應用程式的「測試中」狀態發出效期 7 天的 Drive refresh token。到期或撤銷後，須重新取得 Google 授權並更新 Worker secret。 [Google OAuth 權杖效期](https://developers.google.com/identity/protocols/oauth2#expiration)

## LINE 登記與查詢案件

- 測試 Worker 設定 `LINE_CASE_DRIVE_FOLDER_ID`，填入既有且已授權的私人 Drive 資料夾 ID。登記會存下這個既有目的地。歸檔前，Worker 仍會檢查該資料夾是否由授權帳號擁有、未共用且可寫入。
- 以白名單 LINE 帳號私訊 `//登記案號 民事 範例客戶甲 侵權行為`。可在末尾加 `｜法院案號 115年度訴字第123號`。缺少必填欄位時會回覆用法。同一事件重送沿用原案件。相同資料的新指令會提示確認是否另立一案。
- `//已登記案號` 只列出目前有權查閱的案件，分別顯示內部案件 ID 與法院案號。新案只授權給登記者。收到附件後，仍須先選案，再另行按「批准歸檔」。

## LINE 群組綁定與附件本機驗證

1. 白名單律師在群組輸入 `//群組綁定`。群組回覆短效代碼及私訊指引。
2. 由同一個 LINE 帳號私訊 `//綁定群組 代碼 內部案件ID`，核對案件後按「確認綁定」。同一群組可用新的代碼再綁一案。確認時會重查該律師的案件權限。
3. 具群組案件權限的律師在群組傳附件，再私訊 `//群組附件 代碼`。私訊只列出該群組已綁定且律師目前有權查閱的案件。有多案時請選擇，然後另行按「批准歸檔」。
4. 群組內的回覆僅提供代碼或處理指引，選案、批准和歸檔結果都在私訊。代碼有效期為 15 分鐘，限原發起者或原上傳者使用。

## LINE 檔案附件本機驗證

- Workers 接收已驗簽、白名單使用者私訊的 LINE 檔案。背景工作優先用訊息 ID 取得原檔，核對實際大小後把原檔與 SHA-256 暫存在 Durable Object。首版本機範圍為 1 MiB 以內的檔案，原檔暫存 15 分鐘。取得失敗時請使用者重新傳送。 [LINE 取得附件](https://developers.line.biz/en/reference/messaging-api/nojs/#get-content)
- LINE 將案名和「選這案」放在同一張 Flex 卡。只顯示操作者有權使用的案件，同名或截短的案名會加上案號。一頁最多顯示 10 個案件，可按「更多案件」查看下一頁。選案會建立待批准提案，批准卡顯示原檔名、大小、案件及目的地。 [LINE Flex 卡片](https://developers.line.biz/en/docs/messaging-api/flex-message-elements/)
- 獨立批准後，Worker 在上傳前重驗來源、批准和目的地，再將原始位元組、檔名及 SHA-256 保存至私人 Drive 資料夾。LINE 收回會清除暫存原檔，並使尚未送出的歸檔失效。驗證用含 NUL 與非 UTF-8 位元組的合成檔，覆蓋重啟、跨帳號操作、重送和收回。 [LINE 收回事件](https://developers.line.biz/en/reference/messaging-api/nojs/#unsend-event) · [Drive 多部分上傳](https://developers.google.com/workspace/drive/api/guides/manage-uploads#multipart)

## 拒絕歸檔提案

- 在待批准卡按「拒絕」後，原批准按鈕立即失效。請在 15 分鐘內直接回覆，例如「選錯案件了」。同一 LINE 帳號一次處理一張待填原因的提案。
- Worker 先保存原因，再請 Agent 判斷下一步。若原因不清楚，Agent 會補問，可直接回覆補充。Agent 可以引導重新選案、補傳資料或結束歸檔。若重新提出歸檔，須另行批准新提案。
- 若選錯案件且原附件仍在暫存，LINE 會在拒絕回覆中顯示可改選的案件。選案後沿用原附件並建立新提案，舊卡失效。暫存期限從第一次收件起算。原附件過期或已收回時，須重新傳送。

- 若拒絕原因需要補傳，LINE 會提示原案件。請在本次拒絕的有效期限內傳送完整或更新後的檔案。下一個有效附件沿用原案件並建立新的待批准提案。同一帳號後續若拒絕另一張提案，之前的待補傳提示失效。
- 在拒絕的有效期限內直接回覆「不用歸檔了」，即可結束這次提案。待補傳和重選卡會失效，舊批准卡維持失效。之後傳送的附件會顯示一般選案卡。

## 2026-12-06 雲端部署與 LINE 實測

- 以提交 `ff9e626` 部署測試 Worker 到 Cloudflare Workers Free，使用 SQLite Durable Object。測試 Worker 啟用 `workers.dev`，預覽網址維持關閉。LINE 與 OpenAI 憑證由 Worker Secrets 注入。
- LINE 測試頻道的 Webhook URL 指向 Worker 的 `/webhook`。部署後，LINE 對該網址的 Verify 回傳 HTTP 200，設定回讀也確認 Use webhook 已啟用。
- 測試帳號私訊一則合成歸檔問題。Workers 收到簽章 Webhook 並回 HTTP 200，背景處理後，LINE 聊天畫面收到補問，要求提供案件編號或其他可辨識線索。
- 本輪實測涵蓋真實 LINE 收件與文字回覆。後續以同一個測試頻道驗證選案、批准與 Drive 歸檔。

## 2026-12-06 LINE 到 Google Drive 實測

- 測試 Worker 使用提交 `5bda3a5` 的歸檔程式。Google 測試帳號透過桌面應用程式用戶端授予 `drive.file` 權限，並以同一 OAuth 用戶端建立專用私人 My Drive 資料夾。Worker 使用短效 access token。
- 測試帳號用 LINE 私訊指定合成案件、來源和第 1 版。選案後，LINE 顯示來源版本、目的地和獨立的「批准歸檔」按鈕。按下批准後，LINE 回覆「歸檔已完成」。
- 從 Drive API 核對指定資料夾內有一份此次歸檔的 UTF-8 文字檔。檔案處於私人狀態，有對應的操作標記，文字內容與批准的第 1 版摘錄一致。
- 移除臨時合成資料綁定後，回讀確認 Worker 使用一般入口，LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 Google OAuth 換發雲端實測

- 部署提交 `d2b6ee6`，用同一個 Google 測試帳號及 OAuth 用戶端取得 `drive.file` 離線授權。回讀確認測試 Worker 使用 refresh token 和對應的 OAuth 用戶端設定。
- 測試帳號在 LINE 選定新的合成案件及來源第 1 版，並獨立批准。測試 Worker 以刷新憑證向 Google 換發 access token，將批准版次的摘錄寫入既有私人 Drive 資料夾。LINE 回覆「歸檔已完成」。
- Drive API 回讀到一份對應的新檔案。核對私人分享狀態、操作標記及內容後，移除臨時測試綁定，確認 Worker 使用一般入口並保留換發設定。LINE Webhook 驗簽探測回傳 HTTP 200。
- 雲端實測驗證首次按需換發與寫入。access token 到期後再換發、資料夾查詢回 HTTP 401，以及 Google 拒絕換發的情境，均以本機替身驗證。

## 2026-12-06 LINE 原始附件雲端實測

- 測試 Worker 使用提交 `65de2e4` 的附件歸檔程式。測試帳號在 LINE 私訊傳送 610 bytes 的合成 PDF，選定合成案件，再按下「批准歸檔」。LINE 回覆「歸檔已完成」。
- Drive API 確認指定的私人 My Drive 資料夾只有一份對應的新檔。檔名和大小相符，Drive 計算的 SHA-256 與本機原檔一致。檔案由測試帳號擁有且未共用。
- 移除合成案件的臨時測試設定和查核入口後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 拒絕與重新選案雲端實測

- 測試 Worker 部署提交 `8cdd4f8`。測試帳號在 LINE 私訊傳送 610 bytes 的合成 PDF，選定第一個測試案件並按「拒絕」。Worker 拒絕後續以原按鈕資料送出的簽章測試請求，且未建立歸檔工作。
- 測試帳號先回覆「拒絕原因：不對」。LINE 補問要改選案件、補傳資料或結束。接著回覆「拒絕原因：選錯案件了」，LINE 提示重傳附件並重新選案。
- 重傳原檔並選定第二個測試案件後，Worker 保存新提案，歸檔工作仍未入列。另行按下「批准歸檔」後，LINE 回覆「歸檔已完成」。Drive API 確認私人資料夾有一份對應原檔，其大小與 SHA-256 均與本機一致。
- 移除臨時查核入口和這兩個合成案件的測試存取權後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 選案卡與獨立批准雲端實測

- 測試 Worker 部署提交 `8242e0a`。測試帳號從 LINE 桌面版私訊傳送 610 bytes 的合成 PDF，看到同一張 Flex 卡上的案名和「選這案」按鈕。同名案件另顯示案號。
- 按「選這案」後，LINE 顯示選定案件與「待批准歸檔」。Worker 保存提案，當時尚無歸檔工作。
- 另行按「批准歸檔」後，LINE 回覆「歸檔已完成」。Drive API 確認指定私人資料夾內的 PDF 大小與 SHA-256 均和本機原檔一致。
- 移除臨時查核入口及合成案件的測試存取權後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 直接回覆拒絕原因雲端實測

- 測試 Worker 部署提交 `59d0960`。測試帳號在 LINE 私訊傳送 610 bytes 的合成 PDF，選案並按「拒絕」。LINE 顯示「請直接回覆原因」。
- 測試帳號直接送出「不對」，LINE 補問要改選案件、補傳資料或結束。接著直接送出「選錯案件了」，LINE 提示重傳附件、重新選案並另行批准新提案。兩則訊息均為一般文字回覆。
- Worker 保存兩則拒絕原因及其對應回覆，並確認測試提案未建立歸檔工作。移除臨時查核入口及合成案件的測試存取權後，LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 原附件重選雲端實測

- 測試 Worker 部署提交 `e795694`。測試帳號在 LINE 桌面版只傳送一次 610 bytes 的合成 PDF，選定第一個合成案件並按「拒絕」。直接回覆「選錯案件了」後，LINE 使用同一份附件顯示重選卡，測試帳號從卡片改選第二個案件。
- Worker 拒絕以舊批准按鈕資料送出的簽章測試請求，沒有為舊提案建立歸檔工作。改選後，Worker 保留同一個附件來源並建立新的待批准提案。按下新卡的「批准歸檔」前，Drive API 查不到該 PDF。
- 另行批准後，LINE 回覆「歸檔已完成」。Drive API 確認指定私人資料夾內只有一份對應的 PDF，檔案未共用，大小和 SHA-256 均與原檔一致。
- 移除臨時查核入口及兩個合成案件的測試存取權後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 補傳附件雲端實測

- 測試 Worker 部署提交 `35c2227`。測試帳號在 LINE 桌面版傳送 621 bytes 的合成 PDF，選定合成案件並按「拒絕」，再直接回覆「附件缺頁，我會補傳完整版」。LINE 提示補傳的附件會沿用原案件。
- 測試帳號補傳內容不同的 663 bytes 合成 PDF。LINE 沿用原案件並顯示新的待批准卡。Worker 拒絕以舊批准按鈕資料送出的簽章測試請求，沒有建立舊檔的歸檔工作。新卡批准前，Drive API 查不到兩份測試 PDF。
- 另行批准新卡後，LINE 回覆「歸檔已完成」。Drive API 確認指定私人資料夾只有一份對應的補傳 PDF，大小與 SHA-256 均與本機補傳檔一致，且檔案未共用。
- 移除臨時查核入口及合成案件的測試存取權後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 結束歸檔雲端實測

- 測試 Worker 部署提交 `37d39dd`。測試帳號在 LINE 桌面版傳送 621 bytes 的合成 PDF，選案並按「拒絕」，直接回覆「不用歸檔了」。LINE 回覆「已記錄拒絕原因。這次歸檔已結束。」
- 結束後，Worker 拒絕以舊批准按鈕資料送出的簽章測試請求，且沒有建立歸檔工作。
- 測試帳號另傳一份 653 bytes 的合成 PDF。LINE 顯示一般選案卡，並提示選案後另行批准。Worker 確認新附件未自動選案或建立待批准提案。
- 移除臨時查核入口及合成案件的測試存取權後，回讀確認 Worker 使用一般入口。LINE Webhook 驗簽探測回傳 HTTP 200。

## 2026-12-06 LINE 登記與查詢案件雲端實測

- 測試 Worker 部署提交 `4ee214d`，設定既有私人 Drive 資料夾。測試帳號在 LINE 桌面版私訊登記合成案件，再用 `//已登記案號` 查到新案與內部案件 ID。法院案號顯示尚未登記。
- 用同一建案事件的簽章內容模擬 webhook 重送，Worker 仍只保存一筆案件及登記者的存取權。對同一個 Worker 送出另一個合成身分的簽章查詢，結果只包含該身分可查閱的對照案。
- 測試帳號傳送 641 bytes 的合成 PDF，從選案卡選定新案。新卡待批准時，私人 Drive 尚未出現該檔。另行按「批准歸檔」後，LINE 回覆「歸檔已完成」。
- 首次回查未取得 Google 權杖。後續唯讀查核讀回同一筆歸檔回執和私人資料夾內唯一對應的 PDF，大小與 SHA-256 符合本機原檔。查核期間沒有再次上傳。
- 移除臨時查核入口及兩個合成身分的測試案件存取權後，回讀確認 Worker 使用一般入口，並保留既有私人資料夾設定。LINE Webhook 驗簽探測回傳 HTTP 200。

`wrangler.jsonc` 定義 Worker 入口與 SQLite 類別。本機與雲端各自使用對應的啟動設定。
