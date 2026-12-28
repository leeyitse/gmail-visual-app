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

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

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
    normalizeGmailMessage({
      id: 'm1',
      internalDate: '1700000000000',
      sizeEstimate: 1000,
      labelIds: ['INBOX', 'UNREAD'],
      payload: { headers: [{ name: 'From', value: 'a@example.com' }, { name: 'Subject', value: 'Hello' }] },
    }),
    normalizeGmailMessage({
      id: 'm2',
      internalDate: '1700000005000',
      sizeEstimate: 2000,
      labelIds: ['INBOX'],
      payload: { headers: [{ name: 'From', value: 'b@example.com' }, { name: 'Subject', value: 'Old' }] },
    }),
  ];

  const addedMsg = normalizeGmailMessage({
    id: 'm3',
    internalDate: '1700000010000',
    sizeEstimate: 3000,
    labelIds: ['INBOX', 'UNREAD'],
    payload: { headers: [{ name: 'From', value: 'c@example.com' }, { name: 'Subject', value: 'New' }] },
  });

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
