/**
 * Gmail Analytics & Masked Export Summary Generator (Pure Functions)
 *
 * 計算總覽四卡指標、寄件者容量排行、分類統計、風險信號、久未開啟年份分佈，
 * 並提供預設遮蔽敏感資訊的摘要匯出（Markdown / JSON）。
 */

export function formatBytes(bytes) {
  const val = Number(bytes || 0);
  if (!Number.isFinite(val) || val <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let num = val;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  const fixed = num >= 100 || idx === 0 ? num.toFixed(0) : num >= 10 ? num.toFixed(1) : num.toFixed(2);
  return `${fixed} ${units[idx]}`;
}

export function formatDateTime(isoString) {
  if (!isoString) return '—';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function maskEmail(email = '') {
  const str = String(email || '');
  const parts = str.split('@');
  if (parts.length !== 2) return '***';
  const local = parts[0];
  const domainParts = parts[1].split('.');
  const maskedLocal = local.length <= 2 ? `${local[0] || '*'}*` : `${local.slice(0, 2)}***`;
  const maskedDomain =
    domainParts.length >= 2
      ? `${domainParts[0].slice(0, 2)}***.${domainParts.slice(1).join('.')}`
      : '***';
  return `${maskedLocal}@${maskedDomain}`;
}

export function maskSubject(subject = '', index = 1) {
  const str = String(subject || '').trim();
  if (!str) return `（已遮蔽主旨 #${index}）`;
  return `${str.slice(0, 2)}***（已遮蔽 #${index}）`;
}

export const CATEGORY_LABELS = Object.freeze({
  primary: '主要信件',
  promotions: '促銷內容',
  updates: '最新動態',
  social: '社交網路',
  forums: '論壇討論',
  other: '其他分類',
});

export function analyzeMessages(messages = [], nowMs = Date.now()) {
  const list = Array.isArray(messages) ? messages : [];
  const totalCount = list.length;
  let totalBytes = 0;
  let unreadCount = 0;
  let unreadBytes = 0;
  let attachmentMsgCount = 0;
  let attachmentTotalBytes = 0;
  let dormantCount = 0;
  let dormantBytes = 0;

  const oneYearAgoMs = nowMs - 365 * 24 * 60 * 60 * 1000;

  const senderMap = new Map();
  const categoryMap = new Map();
  const yearMap = new Map();
  const promoSenderMap = new Map();

  let phishingCount = 0;
  let suspiciousAttachmentCount = 0;
  let promotionCount = 0;

  for (const msg of list) {
    const size = Math.max(0, Number(msg.sizeEstimate || 0));
    const attBytes = Math.max(0, Number(msg.attachmentBytes || 0));
    totalBytes += size;

    if (msg.isUnread) {
      unreadCount += 1;
      unreadBytes += size;
    }

    if (msg.hasAttachment) {
      attachmentMsgCount += 1;
      attachmentTotalBytes += attBytes > 0 ? attBytes : size;
    }

    if (Number(msg.internalDate || 0) > 0 && Number(msg.internalDate) < oneYearAgoMs) {
      dormantCount += 1;
      dormantBytes += size;
    }

    // Sender aggregation
    const sKey = msg.senderEmail || 'unknown@unknown';
    const prevSender = senderMap.get(sKey) || {
      email: sKey,
      name: msg.senderName || sKey,
      domain: msg.senderDomain || 'unknown',
      count: 0,
      bytes: 0,
      unreadCount: 0,
    };
    prevSender.count += 1;
    prevSender.bytes += size;
    if (msg.isUnread) prevSender.unreadCount += 1;
    senderMap.set(sKey, prevSender);

    // Category aggregation
    const cat = msg.category || 'other';
    const prevCat = categoryMap.get(cat) || {
      key: cat,
      label: CATEGORY_LABELS[cat] || '其他分類',
      count: 0,
      bytes: 0,
    };
    prevCat.count += 1;
    prevCat.bytes += size;
    categoryMap.set(cat, prevCat);

    // Year distribution
    const yr = Number(msg.year || new Date(msg.internalDate || nowMs).getFullYear());
    const prevYr = yearMap.get(yr) || { year: yr, count: 0, bytes: 0 };
    prevYr.count += 1;
    prevYr.bytes += size;
    yearMap.set(yr, prevYr);

    // Risk signals
    if (msg.riskLevel === 'phishing') {
      phishingCount += 1;
    } else if (msg.riskLevel === 'suspicious_attachment') {
      suspiciousAttachmentCount += 1;
    }

    if (msg.riskLevel === 'promotion' || msg.category === 'promotions' || msg.hasUnsubscribe) {
      promotionCount += 1;
      const pSender = promoSenderMap.get(sKey) || {
        email: sKey,
        name: msg.senderName || sKey,
        count: 0,
        bytes: 0,
      };
      pSender.count += 1;
      pSender.bytes += size;
      promoSenderMap.set(sKey, pSender);
    }
  }

  const topSenders = Array.from(senderMap.values()).sort((a, b) => b.bytes - a.bytes);
  const largestSender = topSenders[0] || null;
  const categories = Array.from(categoryMap.values()).sort((a, b) => b.bytes - a.bytes);
  const years = Array.from(yearMap.values()).sort((a, b) => a.year - b.year);
  const topPromoSenders = Array.from(promoSenderMap.values()).sort((a, b) => b.count - a.count);

  return {
    totalCount,
    totalBytes,
    unreadCount,
    unreadBytes,
    unreadRatio: totalCount > 0 ? Math.round((unreadCount / totalCount) * 100) : 0,
    largestSender,
    attachmentMsgCount,
    attachmentTotalBytes,
    dormantCount,
    dormantBytes,
    riskSummary: {
      phishingCount,
      suspiciousAttachmentCount,
      promotionCount,
      totalAlerts: phishingCount + suspiciousAttachmentCount,
    },
    topSenders: topSenders.slice(0, 8),
    categories,
    years,
    topPromoSenders: topPromoSenders.slice(0, 6),
  };
}

export function generateExportSummary(messages, meta = {}, { maskSensitive = true, format = 'markdown' } = {}) {
  const stats = analyzeMessages(messages);
  const accountText = meta.profile?.emailAddress
    ? maskSensitive
      ? maskEmail(meta.profile.emailAddress)
      : meta.profile.emailAddress
    : '未連線（模擬資料）';

  const topSendersList = stats.topSenders.slice(0, 5).map((s, idx) => ({
    rank: idx + 1,
    sender: maskSensitive ? `寄件者 #${idx + 1} (${maskEmail(s.email)})` : `${s.name} <${s.email}>`,
    count: s.count,
    bytes: s.bytes,
    sizeFormatted: formatBytes(s.bytes),
  }));

  if (format === 'json') {
    return JSON.stringify(
      {
        app: 'Gmail 視覺化管理 App',
        milestone: 'M1',
        exportedAt: new Date().toISOString(),
        masked: maskSensitive,
        account: accountText,
        lastSyncAt: meta.lastSyncAt || null,
        historyId: meta.historyId || null,
        overview: {
          cachedMessages: stats.totalCount,
          totalBytes: stats.totalBytes,
          totalSizeFormatted: formatBytes(stats.totalBytes),
          unreadCount: stats.unreadCount,
          attachmentMsgCount: stats.attachmentMsgCount,
          attachmentTotalBytes: stats.attachmentTotalBytes,
          dormantCount: stats.dormantCount,
        },
        riskSummary: stats.riskSummary,
        topSenders: topSendersList,
      },
      null,
      2
    );
  }

  const lines = [
    '# Gmail 視覺化管理 — 信箱摘要報告（M1 唯讀）',
    '',
    `- 帳號：${accountText}`,
    `- 上次同步時間：${formatDateTime(meta.lastSyncAt)}`,
    `- 增量同步碼 (historyId)：${meta.historyId || '尚未同步'}`,
    `- 隱私遮蔽：${maskSensitive ? '已開啟（寄件者與主旨已遮蔽）' : '未開啟（含原始寄件者資訊）'}`,
    '',
    '## 總覽四項核心指標',
    `- 未讀信件：${stats.unreadCount.toLocaleString()} 封（佔已掃描 ${stats.unreadRatio}%）`,
    `- 佔空間最大寄件者：${topSendersList[0] ? `${topSendersList[0].sender}（${topSendersList[0].sizeFormatted} / ${topSendersList[0].count} 封）` : '無'}`,
    `- 附件總大小：${formatBytes(stats.attachmentTotalBytes)}（共 ${stats.attachmentMsgCount.toLocaleString()} 封含附件）`,
    `- 久未開啟（超過 1 年）：${stats.dormantCount.toLocaleString()} 封（${formatBytes(stats.dormantBytes)}）`,
    '',
    '## 風險信號統計',
    `- 疑似釣魚／驗證異常：${stats.riskSummary.phishingCount} 封`,
    `- 含可疑附件：${stats.riskSummary.suspiciousAttachmentCount} 封`,
    `- 促銷／電子報信件：${stats.riskSummary.promotionCount} 封`,
    '',
    '## 佔空間前 5 名寄件者',
    ...topSendersList.map((s) => `${s.rank}. ${s.sender} — ${s.sizeFormatted}（${s.count} 封）`),
  ];

  return lines.join('\n');
}
