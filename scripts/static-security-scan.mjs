#!/usr/bin/env node
/**
 * Static Security Scan — Gmail 視覺化管理 App (M3)
 *
 * 驗證硬規則：
 * 1. 程式碼絕無寄信呼叫或寄信權限（gmail.send / gmail.compose）
 * 2. 程式碼絕無永久刪除呼叫（messages.delete / threads.delete / batchDelete / HTTP DELETE）
 * 3. 程式碼絕無 full OAuth scope（https://mail.google.com/）
 * 4. sync.js 僅允許 HTTP GET
 * 5. config.js 僅允許 gmail.readonly 與 gmail.modify 兩種權限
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
  { name: 'Forbidden send/compose OAuth scope', regex: /gmail\.send|gmail\.compose/i },
  { name: 'Forbidden full OAuth scope (https://mail.google.com/)', regex: /https:\/\/mail\.google\.com\/(['"\s,;]|$)/i },
  { name: 'Gmail permanent delete endpoint', regex: /batchDelete|messages\.delete|threads\.delete/i },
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

// sync.js strictly GET-only check
const syncContent = fs.readFileSync(path.join(ROOT, 'js', 'sync.js'), 'utf8');
if (/method\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]/i.test(syncContent)) {
  violations.push('js/sync.js: 同步引擎出現非 GET HTTP 方法');
}

// config.js scope allowlist check
const configContent = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
const scopeMatches = configContent.match(/https:\/\/www\.googleapis\.com\/auth\/[a-zA-Z0-9._-]+/g) || [];
const ALLOWED_SCOPES = new Set([
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
]);
for (const sc of scopeMatches) {
  if (!ALLOWED_SCOPES.has(sc)) {
    violations.push(`js/config.js: 出現未允許的 OAuth Scope (${sc})`);
  }
}
if (scopeMatches.length === 0) {
  violations.push('js/config.js: 缺少 OAuth Scope 定義');
}

if (violations.length > 0) {
  console.error('❌ 靜態安全掃描失敗：');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`✅ 靜態安全掃描通過！已檢查 ${TARGET_FILES.length} 個檔案：`);
console.log('   - 零寄信呼叫與權限（無 gmail.send / gmail.compose）');
console.log('   - 零永久刪除呼叫（無 messages.delete / batchDelete / HTTP DELETE）');
console.log('   - 零 full scope（無 https://mail.google.com/）');
console.log('   - sync.js 嚴格限 HTTP GET；權限僅允許 gmail.readonly 與 gmail.modify');
