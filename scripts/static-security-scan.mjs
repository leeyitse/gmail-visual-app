#!/usr/bin/env node
/**
 * Static Security Scan — Gmail 視覺化管理 App
 *
 * 驗證硬規則：
 * 1. 程式碼絕無寄信（send）呼叫或寄信權限（gmail.send / gmail.compose / mail.google.com）
 * 2. 程式碼絕無永久刪除（delete / batchDelete / HTTP DELETE）呼叫
 * 3. M1 同步模組僅允許 HTTP GET，不得出現 POST / PUT / PATCH / DELETE
 * 4. M1 OAuth Scope 嚴格限制為 gmail.readonly
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const TARGET_FILES = [
  'index.html',
  'sw.js',
  ...fs.readdirSync(path.join(ROOT, 'js'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join('js', f)),
];

const FORBIDDEN_PATTERNS = [
  { name: 'Gmail send endpoint', regex: /messages\/send|drafts\/send/i },
  { name: 'Gmail send method call', regex: /\.\s*send\s*\(/i },
  { name: 'Forbidden send/full OAuth scope', regex: /gmail\.send|gmail\.compose|mail\.google\.com/i },
  { name: 'Gmail batchDelete or messages.delete', regex: /batchDelete|messages\.delete|threads\.delete/i },
  { name: 'HTTP DELETE method', regex: /method\s*:\s*['"]DELETE['"]/i },
];

const violations = [];

for (const relPath of TARGET_FILES) {
  const fullPath = path.join(ROOT, relPath);
  const content = fs.readFileSync(fullPath, 'utf8');

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(content)) {
      violations.push(`${relPath}: 觸犯規則 [${rule.name}]`);
    }
  }
}

// M1 sync.js strictly GET-only check
const syncContent = fs.readFileSync(path.join(ROOT, 'js', 'sync.js'), 'utf8');
if (/method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/i.test(syncContent)) {
  violations.push('js/sync.js: M1 同步引擎出現非 GET HTTP 方法');
}

// M1 config.js strictly gmail.readonly check
const configContent = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
if (!configContent.includes("OAUTH_SCOPE: 'https://www.googleapis.com/auth/gmail.readonly'")) {
  violations.push('js/config.js: M1 OAUTH_SCOPE 未嚴格鎖定為 gmail.readonly');
}

if (violations.length > 0) {
  console.error('❌ 靜態安全掃描失敗：');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`✅ 靜態安全掃描通過！已檢查 ${TARGET_FILES.length} 個檔案：`);
console.log('   - 零寄信（send / compose）呼叫與權限');
console.log('   - 零永久刪除（delete / batchDelete / HTTP DELETE）呼叫');
console.log('   - M1 sync.js 嚴格限 HTTP GET，OAUTH_SCOPE 嚴格鎖定 gmail.readonly');
