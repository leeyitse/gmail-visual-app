# Gmail 視覺化管理 App

獨立 PWA，直接於瀏覽器即時連線 Gmail API，資料只在你的裝置與 Google 之間流動，不經過任何第三方伺服器。

## 安全與權限原則
- **M1（目前版本）**：嚴格唯讀權限 `https://www.googleapis.com/auth/gmail.readonly`，僅使用 HTTP GET。
- **M3（預計上限）**：最高只開到整理等級 `gmail.modify`（讀取、加標籤、封存、移到垃圾桶），並搭配安全閘門清單確認與一鍵復原。
- **永遠不開寄信、永遠不開永久刪除**：程式碼不得出現寄信（`send`）或永久刪除（`delete` / `batchDelete` / `HTTP DELETE`）呼叫。

## 本機驗證指令
```bash
# 1. 靜態安全掃描（確認無寄信／永久刪除呼叫、M1 鎖定唯讀）
node scripts/static-security-scan.mjs

# 2. 執行單元測試
node --test tests/m1.test.mjs
```

詳細進度、卡點與接力說明請見 [`PROGRESS.md`](./PROGRESS.md)。
