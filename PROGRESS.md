# PROGRESS.md — Gmail 視覺化管理 App 開發進度與接力手冊

> 本檔案供 Nelson 與 Claude / AI 助手接力開發使用。  
> 線上網址（GitHub Pages）：`https://leeyitse.github.io/gmail-visual-app/`  
> 對應 Repo：`leeyitse/gmail-visual-app`  
> 目前版本：`v1.2.0-m2`（資產版號 `20261228c`，SW Cache：`gmail-visual-pwa-m2-v3`）

---

## 1. 目前階段與狀態

- **目前階段**：**M2（視覺化戰情室＋四維篩選＋平穩節流校正）已完成建置、單元測試、靜態安全掃描與 GitHub Pages 發布**
- **權限狀態**：仍嚴格鎖定 `https://www.googleapis.com/auth/gmail.readonly`（僅 HTTP `GET`，零寄信、零永久刪除、零真實信件寫入）。
- **M2 同步節流節奏校正（依據 Nelson M1 實測回饋）**：
  - 根因：原本以 `9,000 units/min` 為畫面分母且每批同時 `Promise.all` 發出 3 筆，容易因短時間突發撞到限速並觸發 18 秒長退避。
  - 新參數（[rate-limiter.js](file:///home/antigravity/leeyitse/gmail-visual-app/js/rate-limiter.js)）：
    - 校正配額上限：`2,000 units/min`（畫面百分比與實際限速體感一致）
    - 平穩錯開節奏：每 `220ms` 啟動 1 次請求、最大同時飛行數 `2`、每 `10` 封寫入一次斷點（`syncCheckpoint`）
    - 預估穩定速率：**約 220–270 封／分鐘**（約 `1,100–1,350 units/min`）
    - 溫和退避＋快速恢復：`1s` 起跳、`1.6x` 遞增、上限鎖定 **`8s`**（含 `0–20%` jitter，最多 8 次），搭配共用冷卻鎖；連續成功 5 次自動逐步恢復正常節奏。

---

## 2. 階段進度表

### ✅ M1：唯讀登入＋同步驗證（已完成並通過 Nelson 真實帳號驗證）
- [x] 獨立專案 `gmail-visual-app`、GitHub Pages 上線、PWA（192/512 + maskable）
- [x] `gmail.readonly` 登入、IndexedDB 快取、`historyId` 增量同步與斷點續抓

### ✅ M2：視覺化戰情室與四維篩選（已完成並發布）
- [x] **容量地圖**：Treemap 依容量比例顯示，支援「依寄件者／依類別」切換，點區塊直接帶入篩選
- [x] **類別等寬網格對齊**：類別標籤改為桌機 3 欄、手機 2 欄等寬對齊網格（欄位切齊、間距一致、點擊篩選、不截斷不溢出）
- [x] **風險清單**：疑似釣魚／驗證異常、含可疑附件、促銷寄件者排行各自成清單，標白話文風險原因、封數與大小，可點擊直接篩選
- [x] **久未開啟年份圖**：依年份長條呈現封數與大小（分 5 年以上／3–5 年／1–3 年／近 1 年色階），點年份篩選
- [x] **四維篩選＋搜尋**：狀態／類型／時間／大小可任意組合、已選條件標籤個別移除或清除全部、即時符合封數與大小、「全選符合結果」（M2 唯讀選取統計）；手機篩選 2×2、條列三行堆疊
- [x] **設定頁字體放大底部不被遮**
- [x] **節流節奏校正**＋ 17 項單元測試＋靜態安全掃描通過

### ⏳ M3：升級 `gmail.modify` 安全整理（待 Nelson 確認 M2 驗收後開工）
- [ ] 升級 OAuth Scope 至 `https://www.googleapis.com/auth/gmail.modify`（提供重新授權引導條）
- [ ] 批次整理安全閘門（封存／移到垃圾桶／加標籤前先列清單確認，只進垃圾桶絕不永久刪除）
- [ ] 操作紀錄頁＋一鍵復原（`gmail-visual-app-history`）
- [ ] 單元測試＋模擬資料驗證寫入與復原＋靜態安全掃描

---

## 3. 接力驗證指令

```bash
cd /home/antigravity/leeyitse/gmail-visual-app
node scripts/static-security-scan.mjs
node --test tests/m1.test.mjs
```
