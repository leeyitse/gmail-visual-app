# PROGRESS.md — Gmail 視覺化管理 App 開發進度與接力手冊

> 本檔案供 Nelson 與 Claude / AI 助手接力開發使用。  
> 線上網址（GitHub Pages）：`https://leeyitse.github.io/gmail-visual-app/`  
> 對應 Repo：`leeyitse/gmail-visual-app`  
> 目前資產版號：`20261228b`（SW Cache: `gmail-visual-pwa-m1-v2`）

---

## 1. 目前階段與狀態

- **目前階段**：**M1（唯讀登入＋節流續抓同步驗證）v1.0.1-m1 已發布 GitHub Pages**
- **最新修正（2026-12-28）**：修正 Nelson 實測遇到的 `Gmail API 403 Quota exceeded (Total Query Cost / Units per minute per user)` 問題：
  - 新增配額感知節流器與指數退避重試引擎（`js/rate-limiter.js`）：
    - 每分鐘配額安全上限：`9,000 units/min`（官方上限 `15,000 units/min` 的 60%，留 40% 安全邊際）
    - 方法 cost 估算：`profile` (1)、`labels.list` (1)、`history.list` (2)、`messages.list` (5)、`messages.get` (5)
    - 分批參數：每批 `3` 封、最大並發 `3`、批次間隔 `350ms`
    - 退避策略：遇 403（`Total Query Cost` / `quota` / `rateLimitExceeded` / `userRateLimitExceeded`）或 429，指數退避（`2s → 4s → 8s → 16s → 32s → 60s`）＋ `0%–30%` 隨機 jitter，最多重試 `6` 次，期間每秒倒數顯示白話文狀態
  - 全量與 `historyId` 增量同步皆改為 **IndexedDB 斷點續抓（`syncCheckpoint`）**：每批寫入 `messages` 並記錄 `pageToken`／`completedIds`，中斷或重整後再點同步直接續抓不重頭扣配額；全部完成才更新 `historyId` 並清除斷點。
  - 新增真實百分比進度條、已抓／總封數、目前階段、每分鐘配額用量與斷點續抓提示條。
- **待 Nelson 驗證項目**：
  1. 重新整理 https://leeyitse.github.io/gmail-visual-app/（取得新版 `20261228b`）並再次點擊「立即同步」。
  2. 觀察進度條與配額節流狀態（若遇限速會自動倒數等候並續抓），確認全量掃描完成後 `historyId` 寫入成功，且第二次「立即同步」切換為「增量同步」。

---

## 2. 硬性安全規範（全階段適用，接力必守）

- **永遠不開寄信、永遠不開永久刪除**：
  - 禁止申請寄信權限或完整刪除權限。
  - 程式碼不得出現 Gmail API `send`、`messages.delete`、`batchDelete` 或 HTTP `DELETE`。
  - M1 僅限 `gmail.readonly`（HTTP `GET` only）；M3 最高僅升級至 `gmail.modify`（封存、加標籤、移到垃圾桶，絕不永久刪除）。
- **寫入測試規範**：絕不用真實信件測寫入，一律用單元測試＋模擬資料驗證，每次發布前必跑靜態安全掃描。

---

## 3. 階段進度表

### ✅ M1：唯讀登入＋節流續抓同步驗證（已完成，待 Nelson 真實帳號重測通過）
- [x] 建立獨立專案資料夾 `gmail-visual-app` 與 GitHub repo `leeyitse/gmail-visual-app`
- [x] PWA 完整設定：`manifest.json`（`display: "standalone"`）、`sw.js`（v2）、192/512 PNG 與 maskable 圖示
- [x] Nelson 戰情室 UI：桌機滿版＋左側分組導覽、手機底部五分頁總覽一屏填滿、淺色預設＋深色同步、設定頁字體放大底部不被遮
- [x] `js/auth.js`：GIS OAuth 2.0 唯讀授權（`gmail.readonly`），Token 僅存記憶體
- [x] `js/rate-limiter.js`：每分鐘 9,000 units 滑動視窗節流＋403/429 指數退避＋jitter＋每秒倒數
- [x] `js/db.js`＋`js/sync.js`：全量與 `historyId` 增量同步皆支援分批寫入＋IndexedDB 斷點續抓，完成後才更新 `historyId`
- [x] 進度顯示 UI（階段標籤、已抓／總封數、百分比進度條、配額用量、限速倒數與斷點續抓提示條）
- [x] 離線檢視標時間、匯出摘要預設遮蔽、模擬資料預覽（`?demo=1` / `?demo=progress`）
- [x] 單元測試（`tests/m1.test.mjs` 13 項）＋靜態安全掃描（`scripts/static-security-scan.mjs`）

### ⏳ M2：視覺化與四維篩選（待 M1 真實帳號驗證通過後開工）
- [ ] 容量地圖（依寄件者／類別，支援下鑽）
- [ ] 風險清單專區（疑似釣魚、含附件可疑、促銷寄件者排行）
- [ ] 久未開啟年份圖（互動柱狀圖）
- [ ] 信件清單搜尋＋四維篩選（狀態／類型／時間／大小，可組合、已選標籤、即時封數大小、全選符合結果；手機篩選 2×2、條列三行堆疊）

### ⏳ M3：升級 `gmail.modify` 安全整理（待 M2 完成後開工）
- [ ] 升級 OAuth Scope 至 `https://www.googleapis.com/auth/gmail.modify`
- [ ] 批次整理安全閘門（封存／移到垃圾桶／加標籤前先列清單確認，只進垃圾桶絕不永久刪除）
- [ ] 操作紀錄頁＋一鍵復原（`gmail-visual-app-history`）

---

## 4. 接力驗證指令

```bash
cd /home/antigravity/leeyitse/gmail-visual-app
node scripts/static-security-scan.mjs
node --test tests/m1.test.mjs
```
