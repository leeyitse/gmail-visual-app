/**
 * Gmail Analytics, M2 Visualization Data Builders, 4-Axis Filter & Masked Export (Pure Functions)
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

export const CATEGORY_LABELS = Object.freeze({
  primary: '主要信件',
  promotions: '促銷內容',
  updates: '最新動態',
  social: '社交網路',
  forums: '論壇討論',
  other: '其他分類',
});

export const RISK_FLAG_LABELS = Object.freeze({
  spam_label: '已標記為垃圾信',
  auth_fail: '寄件驗證失敗（SPF/DKIM）',
  phishing_keyword: '主旨含高風險釣魚字眼',
  risky_attachment: '含壓縮檔或可疑類型附件',
});

export function describeRiskReasons(msg) {
  const flags = Array.isArray(msg?.riskFlags) ? msg.riskFlags : [];
  if (flags.length > 0) {
    return flags.map((f) => RISK_FLAG_LABELS[f] || f).join('、');
  }
  if (msg?.riskLevel === 'promotion' || msg?.category === 'promotions' || msg?.hasUnsubscribe) {
    return '促銷分類或含退訂標頭';
  }
  return '一般信件';
}

const TREEMAP_TONES = ['tm-tone-1', 'tm-tone-2', 'tm-tone-3', 'tm-tone-4', 'tm-tone-5', 'tm-tone-6'];

export function buildTreemapGroups(messages = [], mode = 'sender') {
  const list = Array.isArray(messages) ? messages : [];
  const totalBytes = list.reduce((sum, m) => sum + Math.max(0, Number(m.sizeEstimate || 0)), 0);
  if (list.length === 0 || totalBytes <= 0) return [];

  const bucketMap = new Map();

  for (const msg of list) {
    const size = Math.max(0, Number(msg.sizeEstimate || 0));
    if (mode === 'category') {
      const cat = msg.category || 'other';
      const prev = bucketMap.get(cat) || {
        key: cat,
        label: CATEGORY_LABELS[cat] || '其他分類',
        sublabel: '分類信件',
        bytes: 0,
        count: 0,
        filterType: 'category',
        filterValue: cat,
      };
      prev.bytes += size;
      prev.count += 1;
      bucketMap.set(cat, prev);
    } else {
      const email = msg.senderEmail || 'unknown@unknown';
      const prev = bucketMap.get(email) || {
        key: email,
        label: msg.senderName || email,
        sublabel: email,
        bytes: 0,
        count: 0,
        filterType: 'sender',
        filterValue: email,
      };
      prev.bytes += size;
      prev.count += 1;
      bucketMap.set(email, prev);
    }
  }

  const sorted = Array.from(bucketMap.values()).sort((a, b) => b.bytes - a.bytes);
  let groups = sorted;

  if (mode === 'sender' && sorted.length > 6) {
    const top5 = sorted.slice(0, 5);
    const rest = sorted.slice(5);
    const restBytes = rest.reduce((s, r) => s + r.bytes, 0);
    const restCount = rest.reduce((s, r) => s + r.count, 0);
    groups = [
      ...top5,
      {
        key: '__other_senders__',
        label: `其他 ${rest.length} 位寄件者`,
        sublabel: '合併顯示較小容量寄件者',
        bytes: restBytes,
        count: restCount,
        filterType: 'none',
        filterValue: '',
      },
    ];
  }

  return groups.slice(0, 6).map((g, idx) => ({
    ...g,
    pct: Math.max(1, Math.round((g.bytes / totalBytes) * 100)),
    toneClass: TREEMAP_TONES[idx % TREEMAP_TONES.length],
  }));
}

export function buildRiskDetails(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const phishingItems = [];
  const suspiciousAttachmentItems = [];
  const promoSenderMap = new Map();

  let phishingBytes = 0;
  let suspiciousAttachmentBytes = 0;
  let promotionCount = 0;
  let promotionBytes = 0;

  for (const msg of list) {
    const size = Math.max(0, Number(msg.sizeEstimate || 0));

    if (msg.riskLevel === 'phishing') {
      phishingBytes += size;
      phishingItems.push({
        id: msg.id,
        senderName: msg.senderName,
        senderEmail: msg.senderEmail,
        subject: msg.subject,
        sizeEstimate: size,
        reason: describeRiskReasons(msg),
      });
    } else if (msg.riskLevel === 'suspicious_attachment') {
      suspiciousAttachmentBytes += size;
      suspiciousAttachmentItems.push({
        id: msg.id,
        senderName: msg.senderName,
        senderEmail: msg.senderEmail,
        subject: msg.subject,
        sizeEstimate: size,
        attachmentNames: msg.attachmentNames || [],
        reason:
          msg.attachmentNames && msg.attachmentNames.length > 0
            ? `含可疑附件：${msg.attachmentNames[0]}`
            : describeRiskReasons(msg),
      });
    }

    if (msg.riskLevel === 'promotion' || msg.category === 'promotions' || msg.hasUnsubscribe) {
      promotionCount += 1;
      promotionBytes += size;
      const key = msg.senderEmail || 'unknown@unknown';
      const prev = promoSenderMap.get(key) || {
        email: key,
        name: msg.senderName || key,
        count: 0,
        bytes: 0,
        reason: msg.hasUnsubscribe ? '含退訂標頭之電子報／促銷' : 'Gmail 促銷分類寄件者',
      };
      prev.count += 1;
      prev.bytes += size;
      promoSenderMap.set(key, prev);
    }
  }

  const promoSenders = Array.from(promoSenderMap.values())
    .sort((a, b) => b.count - a.count || b.bytes - a.bytes)
    .slice(0, 5);

  return {
    phishing: {
      count: phishingItems.length,
      bytes: phishingBytes,
      items: phishingItems.slice(0, 5),
    },
    suspiciousAttachments: {
      count: suspiciousAttachmentItems.length,
      bytes: suspiciousAttachmentBytes,
      items: suspiciousAttachmentItems.slice(0, 5),
    },
    promotions: {
      count: promotionCount,
      bytes: promotionBytes,
      senders: promoSenders,
    },
    totalAlerts: phishingItems.length + suspiciousAttachmentItems.length,
  };
}

export function buildDormantYearChart(messages = [], nowMs = Date.now()) {
  const list = Array.isArray(messages) ? messages : [];
  const currentYear = new Date(nowMs).getFullYear();
  const oneYearAgoMs = nowMs - 365 * 24 * 60 * 60 * 1000;
  const yearMap = new Map();

  for (const msg of list) {
    const ts = Number(msg.internalDate || 0);
    const yr = Number(msg.year || (ts > 0 ? new Date(ts).getFullYear() : currentYear));
    const size = Math.max(0, Number(msg.sizeEstimate || 0));
    const prev = yearMap.get(yr) || {
      year: yr,
      count: 0,
      bytes: 0,
      dormantCount: 0,
    };
    prev.count += 1;
    prev.bytes += size;
    if (ts > 0 && ts < oneYearAgoMs) {
      prev.dormantCount += 1;
    }
    yearMap.set(yr, prev);
  }

  const sorted = Array.from(yearMap.values()).sort((a, b) => a.year - b.year).slice(-7);
  const maxBytes = Math.max(1, ...sorted.map((y) => y.bytes));

  return sorted.map((y) => {
    const ageYears = currentYear - y.year;
    let ageTier = 'recent';
    if (ageYears >= 5) ageTier = 'old5';
    else if (ageYears >= 3) ageTier = 'old3';
    else if (ageYears >= 1) ageTier = 'old1';

    return {
      ...y,
      ageTier,
      isDormantYear: ageYears >= 1,
      heightPct: Math.max(14, Math.round((y.bytes / maxBytes) * 100)),
    };
  });
}

/**
 * Formats nested Gmail custom label paths cleanly (e.g. "工作/設計專案" -> "工作 / 設計專案").
 */
export function formatNestedLabelName(name = '') {
  return String(name || '')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .join(' / ');
}

/**
 * Extracts user-created custom labels (type === 'user') and computes count & total bytes per label.
 */
export function buildCustomLabelStats(messages = [], labels = []) {
  const userLabels = (Array.isArray(labels) ? labels : [])
    .filter((l) => l && l.id && l.type === 'user')
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant'));

  const byId = new Map();
  for (const l of userLabels) {
    byId.set(l.id, {
      id: l.id,
      rawName: String(l.name || l.id),
      displayName: formatNestedLabelName(l.name || l.id),
      isNested: String(l.name || '').includes('/'),
      count: 0,
      bytes: 0,
    });
  }

  for (const msg of Array.isArray(messages) ? messages : []) {
    const size = Math.max(0, Number(msg.sizeEstimate || 0));
    for (const lid of Array.isArray(msg.labelIds) ? msg.labelIds : []) {
      const entry = byId.get(lid);
      if (entry) {
        entry.count += 1;
        entry.bytes += size;
      }
    }
  }

  const list = Array.from(byId.values()).sort(
    (a, b) => b.bytes - a.bytes || b.count - a.count || a.rawName.localeCompare(b.rawName, 'zh-Hant')
  );

  return {
    list,
    byId,
    totalCustomLabels: userLabels.length,
  };
}

const FILTER_LABELS = {
  status: {
    unread: '狀態：未讀',
    read: '狀態：已讀',
    starred: '狀態：已加星號',
    risk: '狀態：有風險警示',
  },
  type: {
    primary: '類型：主要信件',
    promotions: '類型：促銷內容',
    updates: '類型：最新動態',
    social: '類型：社交網路',
    forums: '類型：論壇討論',
    other: '類型：其他分類',
    has_attachment: '類型：含附件',
  },
  time: {
    '30d': '時間：近 30 天',
    '1y': '時間：近 1 年內',
    older_1y: '時間：超過 1 年（久未開啟）',
    older_3y: '時間：超過 3 年',
  },
  size: {
    gt_5mb: '大小：大於 5 MB',
    '1mb_5mb': '大小：1–5 MB',
    '100kb_1mb': '大小：100 KB–1 MB',
    lt_100kb: '大小：小於 100 KB',
  },
  riskKind: {
    phishing: '風險：疑似釣魚／驗證異常',
    suspicious_attachment: '風險：含可疑附件',
    promotion: '風險：促銷／電子報',
  },
};

/**
 * Pure 4-axis + search + drilldown filter engine for Gmail message list.
 */
export function filterMessages(messages = [], filters = {}, nowMs = Date.now()) {
  const list = Array.isArray(messages) ? messages : [];
  const f = {
    query: '',
    status: 'all',
    type: 'all',
    time: 'all',
    size: 'all',
    labelId: '',
    labelName: '',
    senderEmail: '',
    senderLabel: '',
    riskKind: '',
    year: null,
    ...filters,
  };

  const q = String(f.query || '').trim().toLowerCase();
  const dayMs = 24 * 60 * 60 * 1000;
  const mb = 1024 * 1024;
  const kb = 1024;

  const filtered = list.filter((m) => {
    if (q) {
      const hay = `${m.senderName || ''} ${m.senderEmail || ''} ${m.subject || ''} ${m.snippet || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (f.status === 'unread' && !m.isUnread) return false;
    if (f.status === 'read' && m.isUnread) return false;
    if (f.status === 'starred' && !m.isStarred) return false;
    if (f.status === 'risk' && m.riskLevel !== 'phishing' && m.riskLevel !== 'suspicious_attachment') return false;

    if (f.type === 'has_attachment') {
      if (!m.hasAttachment) return false;
    } else if (f.type !== 'all') {
      if ((m.category || 'other') !== f.type) return false;
    }

    const ts = Number(m.internalDate || 0);
    if (f.time === '30d' && nowMs - ts > 30 * dayMs) return false;
    if (f.time === '1y' && nowMs - ts > 365 * dayMs) return false;
    if (f.time === 'older_1y' && nowMs - ts <= 365 * dayMs) return false;
    if (f.time === 'older_3y' && nowMs - ts <= 3 * 365 * dayMs) return false;

    const sz = Math.max(0, Number(m.sizeEstimate || 0));
    if (f.size === 'gt_5mb' && sz <= 5 * mb) return false;
    if (f.size === '1mb_5mb' && (sz < 1 * mb || sz > 5 * mb)) return false;
    if (f.size === '100kb_1mb' && (sz < 100 * kb || sz >= 1 * mb)) return false;
    if (f.size === 'lt_100kb' && sz >= 100 * kb) return false;

    if (f.labelId && !(Array.isArray(m.labelIds) && m.labelIds.includes(f.labelId))) return false;

    if (f.senderEmail && m.senderEmail !== f.senderEmail) return false;

    if (f.riskKind === 'phishing' && m.riskLevel !== 'phishing') return false;
    if (f.riskKind === 'suspicious_attachment' && m.riskLevel !== 'suspicious_attachment') return false;
    if (f.riskKind === 'promotion' && m.riskLevel !== 'promotion' && m.category !== 'promotions' && !m.hasUnsubscribe) {
      return false;
    }

    if (f.year != null && Number(m.year) !== Number(f.year)) return false;

    return true;
  });

  const activeChips = [];
  if (q) activeChips.push({ key: 'query', label: `關鍵字：「${f.query.trim()}」` });
  if (f.status !== 'all') activeChips.push({ key: 'status', label: FILTER_LABELS.status[f.status] || f.status });
  if (f.type !== 'all') activeChips.push({ key: 'type', label: FILTER_LABELS.type[f.type] || f.type });
  if (f.time !== 'all') activeChips.push({ key: 'time', label: FILTER_LABELS.time[f.time] || f.time });
  if (f.size !== 'all') activeChips.push({ key: 'size', label: FILTER_LABELS.size[f.size] || f.size });
  if (f.labelId) activeChips.push({ key: 'labelId', label: `自訂標籤：${formatNestedLabelName(f.labelName || f.labelId)}` });
  if (f.senderEmail) activeChips.push({ key: 'senderEmail', label: `寄件者：${f.senderLabel || f.senderEmail}` });
  if (f.riskKind) activeChips.push({ key: 'riskKind', label: FILTER_LABELS.riskKind[f.riskKind] || f.riskKind });
  if (f.year != null) activeChips.push({ key: 'year', label: `年份：${f.year} 年` });

  const totalBytes = filtered.reduce((sum, m) => sum + Math.max(0, Number(m.sizeEstimate || 0)), 0);

  return {
    filtered,
    totalCount: filtered.length,
    totalBytes,
    activeChips,
  };
}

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
  }

  const topSenders = Array.from(senderMap.values()).sort((a, b) => b.bytes - a.bytes);
  const largestSender = topSenders[0] || null;
  const categories = Array.from(categoryMap.values()).sort((a, b) => b.bytes - a.bytes);
  const riskDetails = buildRiskDetails(list);
  const yearChart = buildDormantYearChart(list, nowMs);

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
    riskDetails,
    riskSummary: {
      phishingCount: riskDetails.phishing.count,
      suspiciousAttachmentCount: riskDetails.suspiciousAttachments.count,
      promotionCount: riskDetails.promotions.count,
      totalAlerts: riskDetails.totalAlerts,
    },
    topSenders: topSenders.slice(0, 8),
    categories,
    yearChart,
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
        milestone: 'M2',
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
    '# Gmail 視覺化管理 — 信箱摘要報告（M2 唯讀）',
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
