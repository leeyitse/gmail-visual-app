# PROGRESS.md — Gmail 視覺化管理 App 開發進度與接力手冊

> 本檔案供 Nelson 與 Claude / AI 助手接力開發使用。  
> 線上網址（GitHub Pages）：`https://leeyitse.github.io/gmail-visual-app/`  
> 對應 Repo：`leeyitse/gmail-visual-app`  
> 目前版本：`v1.3.1-m3`（資產版號 `20261228h`，SW Cache：`gmail-visual-pwa-m3-v8`）

---

## 1. 目前階段與狀態

- **目前階段**：**M3 `v1.3.1-m3`（手機 Gmail 深連結分流修正＋清單固定上方 Sticky 全選工具列）已完成並發布 GitHub Pages**
- **最新修正（v1.3.1-m3 / `20261228h`）**：
  - **手機開原信深連結修正**（`js/gmail-links.js`、`js/gmail-parser.js`）：
    - 桌機維持：`https://mail.google.com/mail/u/?authuser=<email>#all/<threadId>`
    - 手機（瀏覽器與 PWA）：分流為 `https://mail.google.com/mail/mu/?authuser=<email>#cv/All%20Mail/<threadId>`，避免 `/mail/u/` 重導行動版時吃掉 `#all/<threadId>` 退回「主要」收件匣，同時保留 `authuser` 防多帳號開錯並完全相容舊快取。
    - 同步補擷取 `Message-ID` header（`rfc822MessageId`，不讀內文、不增配額），備援提供 `#tl/search/rfc822msgid:<id>` 格式。
  - **清單固定上方 Sticky 全選工具列**：於信件清單上方固定顯示「全選符合結果（N）」、即時「已選 M 封」與「取消全選」，捲到清單中段仍可一鍵操作，只選目前篩選結果；桌機與手機 360/390px 皆零溢出。
- **權限設計（漸進式升級）**：
  - 預設唯讀：`https://www.googleapis.com/auth/gmail.readonly`（同步、視覺化、篩選、開原信照常運作）。
  - 整理升級：使用者主動點選「授權整理權限」或執行批次整理時才申請 `https://www.googleapis.com/auth/gmail.modify`；若不同意，唯讀照常運作。
  - **永遠不開寄信、永遠不開永久刪除、永遠不開 full scope**（靜態安全掃描 15 檔零違規）。
- **同步節流**：完整保留 M2 校正後平穩節奏（`2,000 units/min`、`220ms` 錯開啟動、最大並發 `2`、每 `10` 封寫斷點、`1s–8s` 溫和退避與快速恢復）。

---

## 2. 階段進度表

### ✅ M1：唯讀登入＋節流續抓同步驗證（已完成並通過真實帳號驗證）
- [x] 獨立專案 `gmail-visual-app`、GitHub Pages 上線、PWA（192/512 + maskable）
- [x] `gmail.readonly` 登入、IndexedDB 快取、`historyId` 增量同步與斷點續抓

### ✅ M2：視覺化戰情室與四維篩選（已完成並通過驗收）
- [x] 容量地圖（Treemap 寄件者／類別切換、窄塊防截斷）＋等寬對齊類別網格（桌機 3 欄／手機 2 欄）
- [x] 風險清單（疑似釣魚、含可疑附件、促銷寄件者排行）＋久未開啟年份圖
- [x] 四維篩選＋搜尋、已選條件標籤、設定頁放大字體、平穩節流校正

### ✅ M3：三處篩選、點標題開原信、安全整理與一鍵復原（已完成並發布）
- [x] **三處篩選共用同一套狀態**：
  1. 總覽大卡片（未讀／最大寄件者／附件／久未開啟）＋桌機快速篩選列（含風險警示、大附件、促銷）
  2. 手機底部篩選抽屜（信件清單點「篩選」開啟底部抽屜，不佔版面、不左右滑，360px 與 390px 完整顯示）
  3. 常用篩選儲存（`js/saved-filters.js`：有名稱標籤、一鍵套用、可刪除，已選條件標籤可逐一移除）
- [x] **點信件標題開啟 Gmail 原信**（`js/gmail-links.js`）：不讀不顯示不快取內文；連結帶 `authuser=<email>` 與 `threadId/id` 防止多帳號開錯，新分頁外部開啟；勾選框與批次按鈕不誤觸；模擬或無效連結給白話提示
- [x] **M3 整理功能與安全閘門**（`js/m3-actions.js`）：
  - 升級 `gmail.modify` 前白話說明並引導重新授權，不同意唯讀照常
  - 批次封存／移到垃圾桶／加標籤前必先開安全閘門確認清單（範圍、封數、總大小、主要寄件者、信件明細），只進垃圾桶絕不永久刪除
  - 操作紀錄頁（`gmail-visual-app-history`）完整顯示並支援一鍵復原（恢復收件匣／untrash／移除標籤）
- [x] **設定頁顯示暫存大小**（`estimateCacheBytes` 計算 IndexedDB 暫存空間）
- [x] 單元測試（20 項全數通過）＋靜態安全掃描（15 檔零違規）

---

## 3. 待 Nelson 協助之真實帳號驗證項目（可選）

1. 在 Google Cloud Console 的 OAuth consent screen 確認已加入 `https://www.googleapis.com/auth/gmail.modify`（若先前僅勾 `gmail.readonly`）。
2. 重新整理 https://leeyitse.github.io/gmail-visual-app/ 取得 `v1.3.0-m3`（`20261228f`），實測：
   - 點信件標題於新分頁開啟正確帳號之 Gmail 原信
   - 設定頁檢視「這台裝置暫存大小」
   - 依需求點選「授權整理權限」體驗安全閘門與一鍵復原（亦可維持唯讀或先用 `?demo=1` 模擬演練）。

---

## 4. 接力驗證指令

```bash
cd /home/antigravity/leeyitse/gmail-visual-app
node scripts/static-security-scan.mjs
node --test tests/m1.test.mjs
```
