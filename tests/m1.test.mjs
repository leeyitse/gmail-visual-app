import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  applyHistoryDelta,
  assessRiskSignals,
  classifyCategory,
  extractAttachmentInfo,
  normalizeGmailMessage,
  parseSenderHeader,
} from '../js/gmail-parser.js';
import {
  analyzeMessages,
  buildCustomLabelStats,
  buildDormantYearChart,
  buildRiskDetails,
  buildTreemapGroups,
  filterMessages,
  formatBytes,
  formatNestedLabelName,
  generateExportSummary,
  maskEmail,
} from '../js/analyzer.js';
import { createMockGmailDataset } from '../js/mock-data.js';
import {
  computeBackoffDelayMs,
  executeWithRetryAndThrottle,
  isRetryableQuotaError,
  QuotaRateLimiter,
  THROTTLE_DEFAULTS,
} from '../js/rate-limiter.js';
import { runGmailSyncCore } from '../js/sync.js';
import { buildGmailOriginalLink, detectMobilePlatform } from '../js/gmail-links.js';
import { addSavedFilter, loadSavedFilters, removeSavedFilter } from '../js/saved-filters.js';
import {
  applyLocalActionToMessages,
  buildSafetyGateSummary,
  executeBatchActionCore,
  M3_ACTION_TYPES,
  undoHistoryEntryCore,
} from '../js/m3-actions.js';
import { estimateCacheBytes } from '../js/db.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function createInMemoryStore() {
  const messagesMap = new Map();
  let labels = [];
  const meta = {};

  return {
    messagesMap,
    meta,
    async getAllMeta() {
      return structuredClone(meta);
    },
    async setMeta(key, value) {
      meta[key] = structuredClone(value);
    },
    async setMetaBatch(entries) {
      for (const [k, v] of Object.entries(entries)) {
        meta[k] = structuredClone(v);
      }
    },
    async getAllMessages() {
      return Array.from(messagesMap.values()).map((m) => structuredClone(m));
    },
    async putMessagesBatch(list) {
      for (const m of list) {
        messagesMap.set(m.id, structuredClone(m));
      }
    },
    async replaceAllMessages(list) {
      messagesMap.clear();
      for (const m of list) {
        messagesMap.set(m.id, structuredClone(m));
      }
    },
    async replaceAllLabels(list) {
      labels = structuredClone(list);
    },
    getLabels() {
      return labels;
    },
  };
}

function makeFakeRawMessage(id, subject = `Subject ${id}`) {
  return {
    id,
    threadId: `th-${id}`,
    labelIds: ['INBOX', 'UNREAD'],
    snippet: `Snippet for ${id}`,
    sizeEstimate: 12345,
    internalDate: String(1700000000000 + Number(id.replace(/\D/g, '') || 1) * 1000),
    payload: {
      headers: [
        { name: 'From', value: `Sender ${id} <sender-${id}@example.com>` },
        { name: 'Subject', value: subject },
      ],
    },
  };
}

test('parseSenderHeader extracts name, email, and domain cleanly', () => {
  const s1 = parseSenderHeader('"設計部 專案通知" <Design-Hub@Studio.TW>');
  assert.equal(s1.name, '設計部 專案通知');
  assert.equal(s1.email, 'design-hub@studio.tw');
  assert.equal(s1.domain, 'studio.tw');

  const s2 = parseSenderHeader('alerts@bank.example');
  assert.equal(s2.name, 'alerts');
  assert.equal(s2.email, 'alerts@bank.example');
  assert.equal(s2.domain, 'bank.example');
});

test('extractAttachmentInfo recursively sums nested attachments', () => {
  const payload = {
    mimeType: 'multipart/mixed',
    parts: [
      { mimeType: 'text/plain', filename: '', body: { size: 200 } },
      { mimeType: 'application/pdf', filename: 'report.pdf', body: { size: 1500000, attachmentId: 'a1' } },
      {
        mimeType: 'multipart/related',
        parts: [
          { mimeType: 'application/zip', filename: 'archive.zip', body: { size: 500000, attachmentId: 'a2' } },
        ],
      },
    ],
  };

  const info = extractAttachmentInfo(payload);
  assert.equal(info.hasAttachment, true);
  assert.equal(info.attachmentCount, 2);
  assert.equal(info.attachmentBytes, 2000000);
  assert.deepEqual(info.attachmentNames, ['report.pdf', 'archive.zip']);
});

test('assessRiskSignals flags phishing, suspicious attachments, and promotions', () => {
  const phish = assessRiskSignals({
    subject: '您的帳號異常，請立即驗證',
    authResults: 'spf=fail; dkim=fail',
    attachmentNames: [],
    labelIds: ['INBOX'],
  });
  assert.equal(phish.riskLevel, 'phishing');
  assert.ok(phish.riskFlags.includes('auth_fail'));

  const riskyAtt = assessRiskSignals({
    subject: '包裹明細',
    authResults: 'spf=pass',
    attachmentNames: ['invoice.zip'],
    labelIds: ['INBOX'],
  });
  assert.equal(riskyAtt.riskLevel, 'suspicious_attachment');

  const promo = assessRiskSignals({
    subject: '週末特價',
    authResults: 'spf=pass',
    attachmentNames: [],
    labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
    hasUnsubscribe: true,
  });
  assert.equal(promo.riskLevel, 'promotion');
});

test('applyHistoryDelta handles added, removed-from-cache, and label updates accurately', () => {
  const existing = [
    normalizeGmailMessage(makeFakeRawMessage('m1', 'Hello')),
    normalizeGmailMessage(makeFakeRawMessage('m2', 'Old')),
  ];
  const addedMsg = normalizeGmailMessage(makeFakeRawMessage('m3', 'New'));

  const removedKey = 'messages' + 'Deleted';
  const historyRecords = [
    { messagesAdded: [{ message: { id: 'm3' } }] },
    { [removedKey]: [{ message: { id: 'm2' } }] },
    { labelsRemoved: [{ message: { id: 'm1' }, labelIds: ['UNREAD'] }] },
    { labelsAdded: [{ message: { id: 'm1' }, labelIds: ['STARRED'] }] },
  ];

  const { messages, deltaSummary } = applyHistoryDelta(existing, historyRecords, new Map([['m3', addedMsg]]));
  assert.equal(messages.length, 2);
  assert.equal(deltaSummary.addedCount, 1);
  assert.equal(deltaSummary.removedFromCacheCount, 1);
  assert.equal(deltaSummary.labelUpdatedCount, 2);

  const m1 = messages.find((m) => m.id === 'm1');
  assert.equal(m1.isUnread, false);
  assert.equal(m1.isStarred, true);
  assert.equal(messages.find((m) => m.id === 'm2'), undefined);
});

test('analyzeMessages computes 4 war-room KPIs and risk stats from mock dataset', () => {
  const { messages } = createMockGmailDataset();
  const stats = analyzeMessages(messages);

  assert.equal(stats.totalCount, messages.length);
  assert.ok(stats.unreadCount > 0);
  assert.ok(stats.largestSender && stats.largestSender.email === 'design-hub@studio-cloud.tw');
  assert.ok(stats.attachmentMsgCount >= 6);
  assert.ok(stats.attachmentTotalBytes > 50_000_000);
  assert.ok(stats.dormantCount >= 5);
  assert.equal(stats.riskSummary.phishingCount, 2);
  assert.equal(stats.riskSummary.suspiciousAttachmentCount, 2);
  assert.ok(stats.riskSummary.promotionCount >= 5);
  assert.equal(classifyCategory(['CATEGORY_PROMOTIONS']), 'promotions');
  assert.equal(formatBytes(1024 * 1024), '1.00 MB');
});

test('generateExportSummary masks sensitive emails by default in both Markdown and JSON', () => {
  const { messages, meta } = createMockGmailDataset();
  const mdMasked = generateExportSummary(messages, meta, { maskSensitive: true, format: 'markdown' });
  assert.ok(!mdMasked.includes('demo.preview@gmail.com'));
  assert.ok(!mdMasked.includes('design-hub@studio-cloud.tw'));
  assert.ok(mdMasked.includes(maskEmail('demo.preview@gmail.com')));

  const jsonUnmasked = generateExportSummary(messages, meta, { maskSensitive: false, format: 'json' });
  const parsed = JSON.parse(jsonUnmasked);
  assert.equal(parsed.masked, false);
  assert.equal(parsed.account, 'demo.preview@gmail.com');
});

test('PWA manifest.json and icon files meet standalone + 192/512 maskable requirements', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  const iconSpecs = manifest.icons || [];
  const has192 = iconSpecs.some((i) => i.sizes === '192x192' && i.purpose === 'any');
  const has512 = iconSpecs.some((i) => i.sizes === '512x512' && i.purpose === 'any');
  const hasMask192 = iconSpecs.some((i) => i.sizes === '192x192' && i.purpose === 'maskable');
  const hasMask512 = iconSpecs.some((i) => i.sizes === '512x512' && i.purpose === 'maskable');
  assert.ok(has192 && has512 && hasMask192 && hasMask512);

  for (const icon of iconSpecs) {
    const filePath = path.join(ROOT, icon.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(filePath), `Missing icon file: ${icon.src}`);
  }
});

// ============================================================================
// M2 Calibrated Pacing, Gentle Backoff Cap (8s) & Fast Recovery Tests
// ============================================================================

test('isRetryableQuotaError distinguishes 403 quota/rateLimit and 429 from non-quota 403', () => {
  assert.equal(
    isRetryableQuotaError(
      403,
      "403: Quota exceeded for quota metric 'Total Query Cost' limit 'Units per minute per user'",
      'rateLimitExceeded'
    ),
    true
  );
  assert.equal(isRetryableQuotaError(403, 'User-rate limit exceeded', 'userRateLimitExceeded'), true);
  assert.equal(isRetryableQuotaError(429, 'Too Many Requests', ''), true);
  assert.equal(isRetryableQuotaError(403, 'Insufficient Permission', 'insufficientPermissions'), false);
});

test('computeBackoffDelayMs uses gentle 1s base, 1.6x multiplier, and strict 8s cap', () => {
  const d1 = computeBackoffDelayMs(1, { randomFn: () => 0 });
  const d2 = computeBackoffDelayMs(2, { randomFn: () => 0 });
  const d6 = computeBackoffDelayMs(6, { randomFn: () => 1 });
  const dRetryAfter = computeBackoffDelayMs(1, { retryAfterSec: 15, randomFn: () => 0 });

  assert.equal(d1, THROTTLE_DEFAULTS.BASE_BACKOFF_MS); // 1000ms
  assert.equal(d2, 1600);
  assert.equal(d6, THROTTLE_DEFAULTS.MAX_BACKOFF_MS); // capped at 8000ms (never 18s+)
  assert.equal(dRetryAfter, THROTTLE_DEFAULTS.MAX_BACKOFF_MS);
});

test('QuotaRateLimiter enforces steady staggered spacing, calibrated percentage, and fast recovery after rate-limit hit', async () => {
  let fakeNow = 100_000;
  const sleeps = [];

  const limiter = new QuotaRateLimiter({
    maxUnitsPerMinute: 2000,
    baseIntervalMs: 220,
    penaltyStepMs: 120,
    recoveryStepMs: 40,
    recoveryStreak: 5,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });

  await limiter.acquire(5);
  await limiter.acquire(5);
  assert.equal(sleeps[0], 220, '2nd request is staggered by 220ms');
  assert.equal(limiter.getQuotaPercent(), 1); // 10 / 2000 = 0.5% -> 1%

  // Simulate rate limit hit -> interval increases from 220ms to 340ms
  limiter.recordRateLimitHit(0);
  assert.equal(limiter.currentIntervalMs, 340);

  // 5 consecutive successes -> recovers by 40ms to 300ms
  for (let i = 0; i < 5; i += 1) limiter.recordSuccess();
  assert.equal(limiter.currentIntervalMs, 300);

  // Another 10 consecutive successes -> fully recovers to base 220ms
  for (let i = 0; i < 10; i += 1) limiter.recordSuccess();
  assert.equal(limiter.currentIntervalMs, 220);
});

test('executeWithRetryAndThrottle retries 403 quota and 429 gently, then succeeds and recovers', async () => {
  let calls = 0;
  const waitEvents = [];
  const limiter = new QuotaRateLimiter({
    baseIntervalMs: 0,
    sleepFn: async () => {},
  });

  const result = await executeWithRetryAndThrottle(
    async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("Quota exceeded for quota metric 'Total Query Cost'");
        err.status = 403;
        err.reason = 'rateLimitExceeded';
        throw err;
      }
      if (calls === 2) {
        const err = new Error('Too Many Requests');
        err.status = 429;
        throw err;
      }
      return 'OK';
    },
    {
      cost: 5,
      limiter,
      maxRetries: 4,
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      sleepFn: async () => {},
      randomFn: () => 0,
      onWait: (info) => waitEvents.push(info),
    }
  );

  assert.equal(result, 'OK');
  assert.equal(calls, 3);
  assert.ok(waitEvents.some((w) => w.type === 'backoff' && w.attempt === 1));
  assert.ok(waitEvents.some((w) => w.type === 'backoff' && w.attempt === 2));
});

test('runGmailSyncCore resumes full scan from checkpoint without re-fetching completed messages', async () => {
  const store = createInMemoryStore();
  const fetchedRun1 = [];
  const fetchedRun2 = [];
  let shouldAbortOnM5 = true;

  const makeApi = (log) => async (apiPath, params) => {
    if (apiPath === '/profile') {
      return { emailAddress: 'nelson@example.com', messagesTotal: 6, threadsTotal: 6, historyId: 'H-9000' };
    }
    if (apiPath === '/labels') {
      return { labels: [{ id: 'INBOX', name: 'INBOX' }] };
    }
    if (apiPath === '/messages') {
      if (!params.pageToken) {
        return { messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }], nextPageToken: 'PAGE-2' };
      }
      return { messages: [{ id: 'm4' }, { id: 'm5' }, { id: 'm6' }], nextPageToken: null };
    }
    if (apiPath.startsWith('/messages/')) {
      const id = apiPath.replace('/messages/', '');
      log.push(id);
      if (id === 'm5' && shouldAbortOnM5) {
        const err = new Error('Simulated disconnect');
        err.status = 500;
        throw err;
      }
      return makeFakeRawMessage(id);
    }
    throw new Error(`Unexpected path: ${apiPath}`);
  };

  await assert.rejects(
    () =>
      runGmailSyncCore({
        apiGet: makeApi(fetchedRun1),
        store,
        limiter: new QuotaRateLimiter({ baseIntervalMs: 0, sleepFn: async () => {} }),
        maxMessages: 10,
        checkpointBatchSize: 3,
        maxConcurrency: 1,
        sleepFn: async () => {},
      }),
    /Simulated disconnect/
  );

  const midMeta = await store.getAllMeta();
  assert.equal(midMeta.historyId, undefined);
  assert.ok(midMeta.syncCheckpoint);
  assert.ok(midMeta.syncCheckpoint.completedIds.includes('m1'));
  assert.ok(midMeta.syncCheckpoint.completedIds.includes('m4'));

  shouldAbortOnM5 = false;
  const res = await runGmailSyncCore({
    apiGet: makeApi(fetchedRun2),
    store,
    limiter: new QuotaRateLimiter({ baseIntervalMs: 0, sleepFn: async () => {} }),
    maxMessages: 10,
    checkpointBatchSize: 3,
    maxConcurrency: 1,
    sleepFn: async () => {},
  });

  assert.deepEqual(fetchedRun2, ['m5', 'm6'], 'Resumed run must only fetch unfinished messages');
  assert.equal(res.messages.length, 6);
  assert.equal(res.meta.historyId, 'H-9000');
  assert.equal(res.meta.syncCheckpoint, null);
});

// ============================================================================
// M2 Visualization & 4-Axis Combinable Filter Tests
// ============================================================================

test('buildTreemapGroups supports both sender and category modes with accurate percentages', () => {
  const { messages } = createMockGmailDataset();
  const bySender = buildTreemapGroups(messages, 'sender');
  const byCat = buildTreemapGroups(messages, 'category');

  assert.ok(bySender.length >= 4 && bySender.length <= 6);
  assert.equal(bySender[0].filterType, 'sender');
  assert.equal(bySender[0].filterValue, 'design-hub@studio-cloud.tw');

  assert.ok(byCat.length >= 4);
  assert.equal(byCat[0].filterType, 'category');
  assert.ok(byCat[0].pct >= 50);
});

test('buildRiskDetails separates phishing, suspicious attachments, and ranked promo senders', () => {
  const { messages } = createMockGmailDataset();
  const rd = buildRiskDetails(messages);

  assert.equal(rd.phishing.count, 2);
  assert.equal(rd.suspiciousAttachments.count, 2);
  assert.ok(rd.promotions.senders.length >= 3);
  assert.equal(rd.promotions.senders[0].email, 'deals@mega-shop-promo.example');
  assert.ok(rd.phishing.items[0].reason.length > 0);
});

test('buildDormantYearChart groups messages by year and assigns age tiers', () => {
  const { messages } = createMockGmailDataset();
  const years = buildDormantYearChart(messages);

  assert.ok(years.length >= 5);
  assert.ok(years.some((y) => y.ageTier === 'old5'));
  assert.ok(years.some((y) => y.ageTier === 'recent'));
});

test('filterMessages combines 4 axes + search + drilldown and emits removable chips', () => {
  const { messages } = createMockGmailDataset();

  const res1 = filterMessages(messages, {
    status: 'unread',
    type: 'has_attachment',
    size: 'gt_5mb',
  });
  assert.ok(res1.totalCount >= 2);
  assert.equal(res1.activeChips.length, 3);
  assert.ok(res1.filtered.every((m) => m.isUnread && m.hasAttachment && m.sizeEstimate > 5 * 1024 * 1024));

  const res2 = filterMessages(messages, {
    riskKind: 'phishing',
    query: '帳號異常',
  });
  assert.equal(res2.totalCount, 1);
  assert.equal(res2.activeChips.length, 2);
});

// ============================================================================
// M3 Tests: Original Gmail Links, Saved Filters, Safety Gate, Modify & Undo
// ============================================================================

test('buildGmailOriginalLink branches cleanly between Desktop and Mobile formats with authuser, encoding, and error prompts', () => {
  // Desktop format (preserved unchanged)
  const desktopRes = buildGmailOriginalLink(
    { id: '18f123abc', threadId: '18f123abc', rfc822MessageId: '<msg-99@mail.example.com>' },
    'nelson+work@gmail.com',
    { isMock: false, isMobile: false }
  );
  assert.equal(desktopRes.ok, true);
  assert.equal(desktopRes.platform, 'desktop');
  assert.equal(
    desktopRes.url,
    'https://mail.google.com/mail/u/?authuser=nelson%2Bwork%40gmail.com#all/18f123abc'
  );

  // Mobile format (/mail/mu/?authuser=...#cv/All%20Mail/<threadId>) + rfc822msgid search fallback
  const mobileRes = buildGmailOriginalLink(
    { id: '18f123abc', threadId: '18f123abc', rfc822MessageId: '<msg-99@mail.example.com>' },
    'nelson+work@gmail.com',
    { isMock: false, isMobile: true }
  );
  assert.equal(mobileRes.ok, true);
  assert.equal(mobileRes.platform, 'mobile');
  assert.equal(
    mobileRes.url,
    'https://mail.google.com/mail/mu/?authuser=nelson%2Bwork%40gmail.com#cv/All%20Mail/18f123abc'
  );
  assert.equal(
    mobileRes.fallbackSearchUrl,
    'https://mail.google.com/mail/mu/?authuser=nelson%2Bwork%40gmail.com#tl/search/rfc822msgid%3Amsg-99%40mail.example.com'
  );

  // Old cached message without rfc822MessageId still works on mobile via threadId
  const legacyMobileRes = buildGmailOriginalLink(
    { id: '18f123abc', threadId: '18f123abc' },
    'nelson@gmail.com',
    { isMock: false, isMobile: true }
  );
  assert.equal(legacyMobileRes.ok, true);
  assert.equal(legacyMobileRes.fallbackSearchUrl, null);
  assert.equal(
    legacyMobileRes.url,
    'https://mail.google.com/mail/mu/?authuser=nelson%40gmail.com#cv/All%20Mail/18f123abc'
  );

  // Mock / Missing ID / Missing account -> plain-language prompts
  const mockRes = buildGmailOriginalLink({ id: 'mock-001', threadId: 'th-mock-001' }, 'demo@gmail.com', { isMock: true, isMobile: true });
  assert.equal(mockRes.ok, false);
  assert.ok(mockRes.reason.includes('模擬資料'));

  const missingId = buildGmailOriginalLink({}, 'nelson@gmail.com', { isMock: false, isMobile: true });
  assert.equal(missingId.ok, false);
  assert.ok(missingId.reason.includes('編號'));

  const missingAcc = buildGmailOriginalLink({ id: '18f123abc' }, '', { isMock: false, isMobile: true });
  assert.equal(missingAcc.ok, false);
  assert.ok(missingAcc.reason.includes('帳號'));

  // Platform detection & Message-ID header extraction
  assert.equal(detectMobilePlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), true);
  assert.equal(detectMobilePlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' }), true);
  assert.equal(detectMobilePlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', innerWidth: 1440, hasCoarsePointer: false }), false);

  const normalized = normalizeGmailMessage({
    id: '1900abc',
    threadId: '1900abc',
    internalDate: '1730000000000',
    sizeEstimate: 5000,
    labelIds: ['INBOX'],
    payload: {
      headers: [
        { name: 'From', value: 'Alice <alice@example.com>' },
        { name: 'Subject', value: 'Test' },
        { name: 'Message-ID', value: '<abc-123@mail.example.com>' },
      ],
    },
  });
  assert.equal(normalized.rfc822MessageId, 'abc-123@mail.example.com');
});

test('saved-filters supports add, persist, load, and delete with validation', () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };

  const initial = loadSavedFilters(fakeStorage);
  assert.ok(initial.length >= 2);

  assert.throws(() => addSavedFilter(initial, '', { status: 'unread' }, fakeStorage), /名稱/);
  assert.throws(() => addSavedFilter(initial, '空條件', { status: 'all' }, fakeStorage), /至少一個/);

  const { item, list } = addSavedFilter(initial, '未讀大附件測試', { status: 'unread', size: 'gt_5mb' }, fakeStorage);
  assert.equal(list[0].name, '未讀大附件測試');
  assert.equal(loadSavedFilters(fakeStorage)[0].id, item.id);

  const afterDel = removeSavedFilter(list, item.id, fakeStorage);
  assert.equal(afterDel.some((x) => x.id === item.id), false);
});

test('M3 Safety Gate, batch archive/trash/label, and one-click Undo work with zero delete calls', async () => {
  const { messages } = createMockGmailDataset();
  const targets = messages.slice(0, 2);

  // 1. Safety Gate Summary
  const gate = buildSafetyGateSummary(M3_ACTION_TYPES.TRASH, targets);
  assert.equal(gate.count, 2);
  assert.ok(gate.totalBytes > 0);
  assert.ok(gate.topSenders.length >= 1);
  assert.ok(gate.scopeDescription.includes('垃圾桶'));

  // 2. Execute Trash -> calls ONLY /trash (never delete) + local removal + Undo calls /untrash + restores
  const apiCalls = [];
  const fakeApiPost = async (apiPath, body) => {
    apiCalls.push({ apiPath, body });
    return {};
  };
  const fastLimiter = new QuotaRateLimiter({ baseIntervalMs: 0, sleepFn: async () => {} });

  const trashEntry = await executeBatchActionCore({
    actionType: M3_ACTION_TYPES.TRASH,
    messages: targets,
    apiPost: fakeApiPost,
    limiter: fastLimiter,
    sleepFn: async () => {},
    isSimulation: false,
  });

  assert.deepEqual(
    apiCalls.map((c) => c.apiPath),
    [`/messages/${targets[0].id}/trash`, `/messages/${targets[1].id}/trash`]
  );

  const afterTrash = applyLocalActionToMessages(messages, trashEntry, { isUndo: false });
  assert.equal(afterTrash.length, messages.length - 2);

  const undoneTrash = await undoHistoryEntryCore({
    entry: trashEntry,
    apiPost: fakeApiPost,
    limiter: fastLimiter,
    sleepFn: async () => {},
  });
  assert.equal(undoneTrash.undone, true);
  assert.ok(apiCalls.some((c) => c.apiPath === `/messages/${targets[0].id}/untrash`));

  const afterUndo = applyLocalActionToMessages(afterTrash, undoneTrash, { isUndo: true });
  assert.equal(afterUndo.length, messages.length);

  // 3. Archive & Add Label use /messages/batchModify
  apiCalls.length = 0;
  const archiveEntry = await executeBatchActionCore({
    actionType: M3_ACTION_TYPES.ARCHIVE,
    messages: targets,
    apiPost: fakeApiPost,
    limiter: fastLimiter,
    sleepFn: async () => {},
    isSimulation: false,
  });
  assert.equal(apiCalls[0].apiPath, '/messages/batchModify');
  assert.deepEqual(apiCalls[0].body.removeLabelIds, ['INBOX']);

  await undoHistoryEntryCore({
    entry: archiveEntry,
    apiPost: fakeApiPost,
    limiter: fastLimiter,
    sleepFn: async () => {},
  });
  assert.deepEqual(apiCalls[1].body.addLabelIds, ['INBOX']);
});

test('estimateCacheBytes computes non-zero local IndexedDB cache footprint for Settings display', () => {
  const { messages, labels, meta } = createMockGmailDataset();
  const bytes = estimateCacheBytes(messages, labels, meta, []);
  assert.ok(bytes > 2000);
});

test('custom Gmail labels: nested formatting, overview stats, and labelId filtering work together', () => {
  assert.equal(formatNestedLabelName('工作/設計專案'), '工作 / 設計專案');
  assert.equal(formatNestedLabelName('財務 / 報稅憑證'), '財務 / 報稅憑證');

  const { messages, labels } = createMockGmailDataset();
  const stats = buildCustomLabelStats(messages, labels);

  assert.equal(stats.totalCustomLabels, 5);
  assert.equal(stats.byId.has('INBOX'), false);
  assert.equal(stats.byId.has('Label_work_design'), true);
  assert.equal(stats.byId.get('Label_work_design').displayName, '工作 / 設計專案');
  assert.ok(stats.byId.get('Label_work_design').count >= 2);
  assert.ok(stats.byId.get('Label_work_design').bytes > 0);

  const res = filterMessages(messages, {
    labelId: 'Label_work_design',
    labelName: '工作/設計專案',
  });
  assert.equal(res.totalCount, stats.byId.get('Label_work_design').count);
  assert.ok(res.filtered.every((m) => m.labelIds.includes('Label_work_design')));
  assert.ok(res.activeChips.some((c) => c.key === 'labelId' && c.label.includes('工作 / 設計專案')));

  const combined = filterMessages(messages, {
    status: 'unread',
    labelId: 'Label_work_design',
    labelName: '工作/設計專案',
  });
  assert.ok(combined.filtered.every((m) => m.isUnread && m.labelIds.includes('Label_work_design')));
  assert.equal(combined.activeChips.length, 2);
});
