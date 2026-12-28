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
  formatBytes,
  generateExportSummary,
  maskEmail,
} from '../js/analyzer.js';
import { createMockGmailDataset } from '../js/mock-data.js';
import {
  computeBackoffDelayMs,
  executeWithRetryAndThrottle,
  isRetryableQuotaError,
  QuotaRateLimiter,
} from '../js/rate-limiter.js';
import { runGmailSyncCore } from '../js/sync.js';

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
  assert.ok(stats.dormantCount >= 4);
  assert.equal(stats.riskSummary.phishingCount, 1);
  assert.equal(stats.riskSummary.suspiciousAttachmentCount, 1);
  assert.ok(stats.riskSummary.promotionCount >= 4);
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
// Quota Throttling, 403/429 Exponential Backoff, and Resumable Checkpoint Tests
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
  assert.equal(isRetryableQuotaError(404, 'Not Found', 'notFound'), false);
});

test('computeBackoffDelayMs grows exponentially with jitter and respects cap and Retry-After', () => {
  const d1 = computeBackoffDelayMs(1, { baseMs: 2000, maxMs: 60000, jitterRatio: 0.3, randomFn: () => 0.5 });
  const d2 = computeBackoffDelayMs(2, { baseMs: 2000, maxMs: 60000, jitterRatio: 0.3, randomFn: () => 0.5 });
  const d6 = computeBackoffDelayMs(6, { baseMs: 2000, maxMs: 60000, jitterRatio: 0.3, randomFn: () => 1 });
  const dRetryAfter = computeBackoffDelayMs(1, { baseMs: 2000, maxMs: 60000, retryAfterSec: 12, randomFn: () => 0 });

  assert.equal(d1, 2300); // 2000 + 2000*0.3*0.5
  assert.equal(d2, 4600); // 4000 + 4000*0.3*0.5
  assert.equal(d6, 60000); // capped at maxMs
  assert.equal(dRetryAfter, 12000);
});

test('QuotaRateLimiter tracks sliding-window units and waits when per-minute cap is reached', async () => {
  let fakeNow = 100_000;
  const waitTicks = [];

  const limiter = new QuotaRateLimiter({
    maxUnitsPerMinute: 15,
    windowMs: 60_000,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      fakeNow += ms;
    },
  });

  await limiter.acquire(5);
  await limiter.acquire(5);
  await limiter.acquire(5);
  assert.equal(limiter.getUsedUnitsInWindow(), 15);

  // 4th call exceeds 15 units/min -> must wait until window slides
  await limiter.acquire(5, (info) => waitTicks.push(info));
  assert.ok(waitTicks.length > 0);
  assert.equal(waitTicks[0].type, 'quota_window');
  assert.equal(limiter.totalUnitsConsumed, 20);
  assert.ok(fakeNow >= 160_000);
});

test('executeWithRetryAndThrottle retries 403 quota and 429 with countdown ticks, then succeeds', async () => {
  let calls = 0;
  const waitEvents = [];
  const sleepCalls = [];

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
      maxRetries: 4,
      baseBackoffMs: 1500,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      randomFn: () => 0,
      onWait: (info) => waitEvents.push(info),
    }
  );

  assert.equal(result, 'OK');
  assert.equal(calls, 3);
  assert.ok(waitEvents.some((w) => w.type === 'backoff' && w.attempt === 1));
  assert.ok(waitEvents.some((w) => w.type === 'backoff' && w.attempt === 2));
  assert.ok(sleepCalls.length >= 2);
});

test('runGmailSyncCore resumes full scan from checkpoint without re-fetching completed messages or prematurely updating historyId', async () => {
  const store = createInMemoryStore();
  const fetchedDetailIdsRun1 = [];
  const fetchedDetailIdsRun2 = [];
  const listPageTokens = [];
  let shouldAbortOnM5 = true;

  const makeApi = (detailLog) => async (apiPath, params) => {
    if (apiPath === '/profile') {
      return { emailAddress: 'nelson@example.com', messagesTotal: 6, threadsTotal: 6, historyId: 'H-9000' };
    }
    if (apiPath === '/labels') {
      return { labels: [{ id: 'INBOX', name: 'INBOX' }] };
    }
    if (apiPath === '/messages') {
      listPageTokens.push(params.pageToken || 'FIRST');
      if (!params.pageToken) {
        return { messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }], nextPageToken: 'PAGE-2' };
      }
      return { messages: [{ id: 'm4' }, { id: 'm5' }, { id: 'm6' }], nextPageToken: null };
    }
    if (apiPath.startsWith('/messages/')) {
      const id = apiPath.replace('/messages/', '');
      detailLog.push(id);
      if (id === 'm5' && shouldAbortOnM5) {
        const err = new Error('Simulated network disconnect mid-sync');
        err.status = 500; // non-quota abort to test checkpoint preservation
        throw err;
      }
      return makeFakeRawMessage(id);
    }
    throw new Error(`Unexpected path: ${apiPath}`);
  };

  // Run 1: fetches m1, m2, m3 in batch 1 (saved!), then aborts on m5 in batch 2
  await assert.rejects(
    () =>
      runGmailSyncCore({
        apiGet: makeApi(fetchedDetailIdsRun1),
        store,
        maxMessages: 10,
        batchSize: 3,
        batchConcurrency: 3,
        batchDelayMs: 0,
        sleepFn: async () => {},
      }),
    /Simulated network disconnect/
  );

  // Verify partial progress saved in IndexedDB & historyId NOT updated yet
  const midMeta = await store.getAllMeta();
  assert.equal(midMeta.historyId, undefined);
  assert.ok(midMeta.syncCheckpoint);
  assert.deepEqual(midMeta.syncCheckpoint.completedIds, ['m1', 'm2', 'm3']);
  assert.equal((await store.getAllMessages()).length, 3);

  // Run 2: resume! Must NOT call /messages list again and must NOT re-fetch m1/m2/m3!
  shouldAbortOnM5 = false;
  const listCountBeforeResume = listPageTokens.length;
  const res = await runGmailSyncCore({
    apiGet: makeApi(fetchedDetailIdsRun2),
    store,
    maxMessages: 10,
    batchSize: 3,
    batchConcurrency: 3,
    batchDelayMs: 0,
    sleepFn: async () => {},
  });

  assert.equal(listPageTokens.length, listCountBeforeResume, 'Should not re-list messages after listingDone');
  assert.deepEqual(fetchedDetailIdsRun2, ['m4', 'm5', 'm6'], 'Should only fetch remaining pending IDs');
  assert.equal(res.messages.length, 6);
  assert.equal(res.meta.historyId, 'H-9000', 'historyId updated only after 100% completion');
  assert.equal(res.meta.syncCheckpoint, null, 'syncCheckpoint cleared after completion');
  assert.equal(res.meta.lastSyncResumed, true);
});

test('runGmailSyncCore incremental historyId sync applies throttling, 429 retry, and updates historyId', async () => {
  const store = createInMemoryStore();
  await store.replaceAllMessages([normalizeGmailMessage(makeFakeRawMessage('m1', 'Existing'))]);
  await store.setMetaBatch({
    profile: { emailAddress: 'nelson@example.com', messagesTotal: 1, threadsTotal: 1 },
    historyId: 'H-100',
  });

  let historyAttempts = 0;
  const backoffEvents = [];

  const apiGet = async (apiPath) => {
    if (apiPath === '/profile') {
      return { emailAddress: 'nelson@example.com', messagesTotal: 2, threadsTotal: 2, historyId: 'H-105' };
    }
    if (apiPath === '/labels') {
      return { labels: [{ id: 'INBOX', name: 'INBOX' }] };
    }
    if (apiPath === '/history') {
      historyAttempts += 1;
      if (historyAttempts === 1) {
        const err = new Error('Too Many Requests');
        err.status = 429;
        throw err;
      }
      return {
        historyId: 'H-105',
        history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
      };
    }
    if (apiPath === '/messages/m2') {
      return makeFakeRawMessage('m2', 'Arrived via incremental');
    }
    throw new Error(`Unexpected path: ${apiPath}`);
  };

  const res = await runGmailSyncCore({
    apiGet,
    store,
    batchSize: 3,
    batchConcurrency: 3,
    batchDelayMs: 0,
    baseBackoffMs: 100,
    sleepFn: async () => {},
    randomFn: () => 0,
    onProgress: (info) => {
      if (info.phase === 'backoff') backoffEvents.push(info);
    },
  });

  assert.equal(historyAttempts, 2);
  assert.ok(backoffEvents.length >= 1);
  assert.equal(res.meta.lastSyncType, 'incremental');
  assert.equal(res.meta.historyId, 'H-105');
  assert.equal(res.meta.syncCheckpoint, null);
  assert.equal(res.messages.length, 2);
});
