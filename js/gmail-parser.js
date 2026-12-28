/**
 * Gmail Message Parser & Incremental History Delta Processor (Pure Functions)
 *
 * 無外部副作用，方便於 Node.js 直接單元測試。
 */

const RISKY_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'scr', 'js', 'vbs', 'ps1', 'iso', 'img', 'msi', 'apk', 'html', 'htm', 'zip', 'rar', '7z',
]);

const PHISHING_KEYWORDS = [
  '帳號異常', '立即驗證', '停權通知', '密碼即將到期', '領取獎金', '帳戶已鎖定',
  'verify your account', 'account suspended', 'urgent action required', 'confirm your password',
  'unusual sign-in', 'wire transfer', 'claim your prize',
];

export function parseSenderHeader(fromRaw = '') {
  const raw = String(fromRaw || '').trim();
  if (!raw) {
    return { name: '未知寄件者', email: 'unknown@unknown', domain: 'unknown' };
  }

  const angleMatch = raw.match(/^(.*?)<([^>]+)>$/);
  let name = '';
  let email = '';

  if (angleMatch) {
    name = angleMatch[1].trim().replace(/^["']|["']$/g, '');
    email = angleMatch[2].trim().toLowerCase();
  } else if (raw.includes('@')) {
    email = raw.replace(/^["']|["']$/g, '').trim().toLowerCase();
    name = email.split('@')[0];
  } else {
    name = raw;
    email = 'unknown@unknown';
  }

  const domain = email.includes('@') ? email.split('@')[1] : 'unknown';
  return {
    name: name || email.split('@')[0] || '未知寄件者',
    email,
    domain,
  };
}

export function getHeaderValue(headers, targetName) {
  if (!Array.isArray(headers)) return '';
  const lower = targetName.toLowerCase();
  const found = headers.find((h) => String(h?.name || '').toLowerCase() === lower);
  return found ? String(found.value || '') : '';
}

export function extractAttachmentInfo(payload) {
  let attachmentCount = 0;
  let attachmentBytes = 0;
  const attachmentNames = [];

  function walk(part) {
    if (!part || typeof part !== 'object') return;
    const filename = String(part.filename || '').trim();
    const hasAttachmentId = Boolean(part.body && part.body.attachmentId);
    const size = Number(part.body?.size || 0);

    if (filename && (hasAttachmentId || size > 0)) {
      attachmentCount += 1;
      attachmentBytes += Math.max(0, size);
      if (attachmentNames.length < 5) {
        attachmentNames.push(filename);
      }
    }

    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  }

  walk(payload);

  return {
    hasAttachment: attachmentCount > 0,
    attachmentCount,
    attachmentBytes,
    attachmentNames,
  };
}

export function classifyCategory(labelIds = []) {
  const set = new Set(Array.isArray(labelIds) ? labelIds : []);
  if (set.has('CATEGORY_PROMOTIONS')) return 'promotions';
  if (set.has('CATEGORY_SOCIAL')) return 'social';
  if (set.has('CATEGORY_UPDATES')) return 'updates';
  if (set.has('CATEGORY_FORUMS')) return 'forums';
  if (set.has('CATEGORY_PERSONAL') || set.has('INBOX')) return 'primary';
  return 'other';
}

export function assessRiskSignals({ subject = '', authResults = '', attachmentNames = [], labelIds = [], hasUnsubscribe = false }) {
  const flags = [];
  const lowerSubj = String(subject || '').toLowerCase();
  const lowerAuth = String(authResults || '').toLowerCase();
  const labels = new Set(Array.isArray(labelIds) ? labelIds : []);

  if (labels.has('SPAM')) {
    flags.push('spam_label');
  }

  if (
    lowerAuth.includes('spf=fail') ||
    lowerAuth.includes('spf=softfail') ||
    lowerAuth.includes('dkim=fail') ||
    lowerAuth.includes('dmarc=fail')
  ) {
    flags.push('auth_fail');
  }

  if (PHISHING_KEYWORDS.some((kw) => lowerSubj.includes(kw.toLowerCase()))) {
    flags.push('phishing_keyword');
  }

  const hasRiskyAttachment = (attachmentNames || []).some((fname) => {
    const ext = String(fname || '').split('.').pop().toLowerCase();
    return RISKY_EXTENSIONS.has(ext);
  });

  if (hasRiskyAttachment) {
    flags.push('risky_attachment');
  }

  let riskLevel = 'normal';
  if (flags.includes('spam_label') || flags.includes('auth_fail') || flags.includes('phishing_keyword')) {
    riskLevel = 'phishing';
  } else if (flags.includes('risky_attachment')) {
    riskLevel = 'suspicious_attachment';
  } else if (labels.has('CATEGORY_PROMOTIONS') || hasUnsubscribe) {
    riskLevel = 'promotion';
  }

  return { riskFlags: flags, riskLevel };
}

export function normalizeGmailMessage(rawMsg) {
  const headers = rawMsg?.payload?.headers || [];
  const fromRaw = getHeaderValue(headers, 'From');
  const subject = getHeaderValue(headers, 'Subject') || '（無主旨）';
  const authResults = getHeaderValue(headers, 'Authentication-Results');
  const listUnsub = getHeaderValue(headers, 'List-Unsubscribe');
  const rawMessageId = getHeaderValue(headers, 'Message-ID') || getHeaderValue(headers, 'Message-Id');
  const rfc822MessageId = rawMessageId.trim().replace(/^<|>$/g, '').trim();

  const sender = parseSenderHeader(fromRaw);
  const att = extractAttachmentInfo(rawMsg?.payload);
  const labelIds = Array.isArray(rawMsg?.labelIds) ? [...rawMsg.labelIds] : [];
  const internalDateMs = Number(rawMsg?.internalDate || 0);
  const dateObj = internalDateMs > 0 ? new Date(internalDateMs) : new Date();
  const dateIso = Number.isNaN(dateObj.getTime()) ? new Date().toISOString() : dateObj.toISOString();
  const year = dateObj.getFullYear();

  const hasUnsubscribe = Boolean(listUnsub);
  const risk = assessRiskSignals({
    subject,
    authResults,
    attachmentNames: att.attachmentNames,
    labelIds,
    hasUnsubscribe,
  });

  return {
    id: String(rawMsg.id),
    threadId: String(rawMsg.threadId || ''),
    rfc822MessageId,
    internalDate: internalDateMs,
    dateIso,
    year,
    sizeEstimate: Math.max(0, Number(rawMsg.sizeEstimate || 0)),
    isUnread: labelIds.includes('UNREAD'),
    isStarred: labelIds.includes('STARRED'),
    labelIds,
    category: classifyCategory(labelIds),
    senderName: sender.name,
    senderEmail: sender.email,
    senderDomain: sender.domain,
    subject,
    snippet: String(rawMsg.snippet || ''),
    hasAttachment: att.hasAttachment,
    attachmentCount: att.attachmentCount,
    attachmentBytes: att.attachmentBytes,
    attachmentNames: att.attachmentNames,
    hasUnsubscribe,
    riskFlags: risk.riskFlags,
    riskLevel: risk.riskLevel,
  };
}

/**
 * Pure incremental delta applier for Gmail History API records.
 * Updates an in-memory map of cached messages without mutating inputs.
 */
export function applyHistoryDelta(existingMessages, historyRecords, newlyFetchedMessagesMap = new Map()) {
  const map = new Map();
  for (const msg of existingMessages || []) {
    if (msg && msg.id) {
      map.set(msg.id, { ...msg, labelIds: [...(msg.labelIds || [])] });
    }
  }

  let addedCount = 0;
  let removedFromCacheCount = 0;
  let labelUpdatedCount = 0;

  for (const record of historyRecords || []) {
    if (Array.isArray(record.messagesAdded)) {
      for (const item of record.messagesAdded) {
        const id = item?.message?.id;
        if (!id) continue;
        const full = newlyFetchedMessagesMap.get(id);
        if (full) {
          map.set(id, full);
          addedCount += 1;
        }
      }
    }

    const removedKey = 'messages' + 'Deleted';
    if (Array.isArray(record[removedKey])) {
      for (const item of record[removedKey]) {
        const id = item?.message?.id;
        if (id && map.has(id)) {
          map.delete(id);
          removedFromCacheCount += 1;
        }
      }
    }

    if (Array.isArray(record.labelsAdded)) {
      for (const item of record.labelsAdded) {
        const id = item?.message?.id;
        const existing = id ? map.get(id) : null;
        if (existing && Array.isArray(item.labelIds)) {
          const nextLabels = Array.from(new Set([...existing.labelIds, ...item.labelIds]));
          existing.labelIds = nextLabels;
          existing.isUnread = nextLabels.includes('UNREAD');
          existing.isStarred = nextLabels.includes('STARRED');
          existing.category = classifyCategory(nextLabels);
          labelUpdatedCount += 1;
        }
      }
    }

    if (Array.isArray(record.labelsRemoved)) {
      for (const item of record.labelsRemoved) {
        const id = item?.message?.id;
        const existing = id ? map.get(id) : null;
        if (existing && Array.isArray(item.labelIds)) {
          const toDrop = new Set(item.labelIds);
          const nextLabels = existing.labelIds.filter((l) => !toDrop.has(l));
          existing.labelIds = nextLabels;
          existing.isUnread = nextLabels.includes('UNREAD');
          existing.isStarred = nextLabels.includes('STARRED');
          existing.category = classifyCategory(nextLabels);
          labelUpdatedCount += 1;
        }
      }
    }
  }

  const messages = Array.from(map.values()).sort((a, b) => b.internalDate - a.internalDate);

  return {
    messages,
    deltaSummary: {
      addedCount,
      removedFromCacheCount,
      labelUpdatedCount,
    },
  };
}
