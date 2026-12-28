# PROGRESS.md — Gmail 視覺化管理 App 開發進度與接力手冊

> 本檔案供 Nelson 與 Claude / AI 助手接力開發使用。  
> 線上網址（GitHub Pages）：`https://leeyitse.github.io/gmail-visual-app/`  
> 對應 Repo：`leeyitse/gmail-visual-app`

---

## 1. 目前階段與狀態

- **目前階段**：**M1（唯讀登入＋同步驗證）已完成建置、單元測試、靜態安全掃描與 GitHub Pages 發布**
- **待 Nelson 介入之卡點（Blocker）**：
  1. **Google Cloud Console 啟用 Gmail API**：目前 `js/config.js` 預填的 OAuth Client ID（`141719657874-778u71flv1uvd8vhqhovi4h6oftr6b8q.apps.googleusercontent.com`）沿用自 `drive-visual-app`（同一個 `https://leeyitse.github.io` 授權來源網域）。請 Nelson 在該 GCP 專案中：
     - 前往 **APIs & Services → Library** 搜尋並啟用 **Gmail API**（免費額度，不需開計費）。
     - 前往 **OAuth consent screen → Scopes** 確認允許 `https://www.googleapis.com/auth/gmail.readonly`（且帳號已在 Test users 名單中）。
     - 若改用新 GCP 專案，請建立 Web OAuth Client ID（授權 JavaScript 來源填入 `https://leeyitse.github.io`），並於 App「設定」頁覆寫或更新 `js/config.js`。
  2. **真實帳號唯讀驗證**：啟用完成後，請開啟 GitHub Pages 網址點擊「一鍵登入並同步」，並在左側「同步驗證」頁確認 `messagesTotal`、`historyId`、標籤數與第二次「立即同步」切換為「增量同步」。

---

## 2. 硬性安全規範（全階段適用，接力必守）

- **永遠不開寄信、永遠不開永久刪除**：
  - 禁止申請 `gmail.send`、`gmail.compose`、`https://mail.google.com/`。
  - 程式碼不得出現 Gmail API `send`、`messages.delete`、`batchDelete` 或 HTTP `DELETE`。
  - M1 僅限 `gmail.readonly`（HTTP `GET` only）；M3 最高僅升級至 `gmail.modify`（封存、加標籤、移到垃圾桶，絕不永久刪除）。
- **寫入測試規範**：絕不用真實信件測寫入，一律用單元測試＋模擬資料驗證，每次發布前必跑靜態安全掃描。

---

## 3. 階段進度表

### ✅ M1：唯讀登入＋同步驗證（已完成）
- [x] 建立獨立專案資料夾 `gmail-visual-app` 與 GitHub repo `leeyitse/gmail-visual-app`
- [x] PWA 完整設定：`manifest.json`（`display: "standalone"`）、`sw.js`（App Shell 離線快取、Google API 永不進 SW 快取）、192/512 PNG 與 maskable 圖示
- [x] Nelson 戰情室 UI：桌機滿版＋左側分組大字體導覽與徽章對齊、手機底部五分頁（總覽一屏填滿 2×2 KPI）、淺色預設＋深色/系統同步、設定頁字體放大且底部不被遮
- [x] `js/auth.js`：GIS OAuth 2.0 唯讀授權（`gmail.readonly`），Token 僅存記憶體並記錄登入/續期次數
- [x] `js/db.js`：IndexedDB（`gmail-visual-app-cache`、`gmail-visual-app-history`）快取、登出與手動清除完整清空
- [x] `js/sync.js` + `js/gmail-parser.js`：全量掃描（`profile` + `labels` + `messages`）與 `historyId` 增量同步（含 `404` 過期自動退回全量）
- [x] 離線檢視上次資料並標示同步時間
- [x] 匯出摘要（Markdown / JSON，預設開啟寄件者與敏感資訊遮蔽）
- [x] 模擬資料預覽模式（不污染真實 IndexedDB 快取，方便無登入預覽與截圖驗證）
- [x] 單元測試（`tests/m1.test.mjs`）＋靜態安全掃描（`scripts/static-security-scan.mjs`）

### ⏳ M2：視覺化與四維篩選（待 M1 真實帳號驗證通過後開工）
- [ ] 容量地圖（Treemap／區塊切換：依寄件者／依類別，支援下鑽）
- [ ] 風險清單專區（疑似釣魚、含附件可疑、促銷寄件者排行）
- [ ] 久未開啟年份圖（互動柱狀圖，點年份篩選）
- [ ] 信件清單搜尋＋四維篩選（狀態／類型／時間／大小，可組合、已選條件標籤、即時封數與大小、全選符合結果；手機篩選 2×2、條列三行堆疊）

### ⏳ M3：升級 `gmail.modify` 安全整理（待 M2 完成後開工）
- [ ] 升級 OAuth Scope 至 `https://www.googleapis.com/auth/gmail.modify`（提供重新授權引導條）
- [ ] 批次整理安全閘門（封存／移到垃圾桶／加標籤前先列清單確認，只進垃圾桶絕不永久刪除）
- [ ] 操作紀錄頁＋一鍵復原（`gmail-visual-app-history`）
- [ ] 單元測試＋模擬資料驗證所有寫入與復原邏輯＋靜態安全掃描

---

## 4. 接力驗證指令

```bash
cd /home/antigravity/leeyitse/gmail-visual-app
node scripts/static-security-scan.mjs
node --test tests/m1.test.mjs
```
