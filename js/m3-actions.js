/**
 * M3 Batch Organization Engine — Safety Gate, gmail.modify Actions & One-Click Undo
 *
 * 硬性安全原則：
 * - 權限最高僅到 https://www.googleapis.com/auth/gmail.modify
 * - 僅支援：批次封存（移除 INBOX）、移到垃圾桶（/trash，絕不永久刪除）、批次加標籤（batchModify）
 * - 永遠不呼叫寄信端點、永遠不呼叫永久刪除端點、永遠不使用 HTTP DELETE
 * - 所有寫入前皆先產生安全閘門清單（範圍、封數、總大小、主要寄件者）由使用者確認
 * - 每次操作寫入本機操作紀錄，支援一鍵復原（恢復 INBOX / untrash / 移除標籤）
 */

import { APP_CONFIG } from './config.js?v=20261228e';
import { formatBytes } from './analyzer.js?v=20261228e';
import {
  defaultSleep,
  executeWithRetryAndThrottle,
  GMAIL_QUOTA_COSTS,
  QuotaRateLimiter,
} from './rate-limiter.js?v=20261228e';

export const M3_ACTION_TYPES = Object.freeze({
  ARCHIVE: 'archive',
  TRASH: 'trash',
  ADD_LABEL: 'add_label',
});

export const M3_ACTION_LABELS = Object.freeze({
  archive: '批次封存（移出收件匣）',
  trash: '批次移到垃圾桶（30 天內可救回）',
  add_label: '批次加上標籤',
});

/**
 * Builds the Safety Gate confirmation summary shown BEFORE any write action executes.
 */
export function buildSafetyGateSummary(actionType, selectedMessages = [], { labelId = '', labelName = '' } = {}) {
  const items = Array.isArray(selectedMessages) ? selectedMessages : [];
  const count = items.length;
  const totalBytes = items.reduce((s, m) => s + Math.max(0, Number(m.sizeEstimate || 0)), 0);

  const senderCounts = new Map();
  for (const m of items) {
    const key = m.senderName || m.senderEmail || '未知寄件者';
    senderCounts.set(key, (senderCounts.get(key) || 0) + 1);
  }
  const topSenders = Array.from(senderCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, cnt]) => ({ name, count: cnt }));

  let scopeDescription = '';
  let undoDescription = '';

  if (actionType === M3_ACTION_TYPES.ARCHIVE) {
    scopeDescription = '將勾選信件移出「收件匣（INBOX）」，信件仍完整保留在「所有郵件」中，不會刪除。';
    undoDescription = '可於「整理紀錄」一鍵復原回「收件匣」。';
  } else if (actionType === M3_ACTION_TYPES.TRASH) {
    scopeDescription = '將勾選信件移到「垃圾桶（TRASH）」（絕不永久刪除，30 天內可還原）。';
    undoDescription = '可於「整理紀錄」一鍵從垃圾桶救回。';
  } else if (actionType === M3_ACTION_TYPES.ADD_LABEL) {
    const targetName = labelName || labelId || '指定標籤';
    scopeDescription = `為勾選信件加上標籤「${targetName}」，不影響收件匣狀態也不會刪除信件。`;
    undoDescription = `可於「整理紀錄」一鍵移除標籤「${targetName}」。`;
  } else {
    throw new Error(`不支援的整理操作類型：${actionType}`);
  }

  return {
    actionType,
    actionTitle: M3_ACTION_LABELS[actionType] || actionType,
    count,
    totalBytes,
    totalSizeFormatted: formatBytes(totalBytes),
    topSenders,
    scopeDescription,
    undoDescription,
    labelId,
    labelName,
    items: items.map((m) => ({
      id: m.id,
      subject: m.subject || '（無主旨）',
      senderName: m.senderName || m.senderEmail || '未知寄件者',
      sizeEstimate: Number(m.sizeEstimate || 0),
    })),
  };
}

/**
 * Strictly POST-only wrapper for Gmail modify/trash/untrash endpoints.
 */
export async function gmailPostJson(path, body, token) {
  const url = `${APP_CONFIG.GMAIL_API_BASE}${path}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    let reason = '';
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) detail = `${response.status}: ${errJson.error.message}`;
      if (Array.isArray(errJson?.error?.errors) && errJson.error.errors[0]?.reason) {
        reason = String(errJson.error.errors[0].reason);
      }
    } catch {
      // Ignore parse errors
    }
    const err = new Error(`Gmail 整理 API 失敗（${detail}）`);
    err.status = response.status;
    err.reason = reason;
    throw err;
  }

  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

/**
 * Executes a confirmed M3 batch action (archive, trash, or add_label) and returns a history entry.
 * Injectable `apiPost` and `limiter` for safe unit testing without touching real emails.
 */
export async function executeBatchActionCore({
  actionType,
  messages = [],
  labelId = '',
  labelName = '',
  apiPost,
  limiter = new QuotaRateLimiter({ maxUnitsPerMinute: 2000, baseIntervalMs: 180 }),
  sleepFn = defaultSleep,
  isSimulation = false,
  onProgress,
}) {
  const ids = messages.map((m) => m.id).filter(Boolean);
  if (ids.length === 0) {
    throw new Error('請先勾選至少 1 封信件。');
  }

  const summary = buildSafetyGateSummary(actionType, messages, { labelId, labelName });

  if (!isSimulation) {
    if (actionType === M3_ACTION_TYPES.ARCHIVE) {
      // batchModify accepts up to 1000 IDs per POST (cost: 50 units)
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        await executeWithRetryAndThrottle(
          () => apiPost('/messages/batchModify', { ids: chunk, removeLabelIds: ['INBOX'] }),
          { cost: 50, limiter, sleepFn }
        );
        onProgress?.({ done: Math.min(ids.length, i + chunk.length), total: ids.length });
      }
    } else if (actionType === M3_ACTION_TYPES.ADD_LABEL) {
      if (!labelId) throw new Error('請選擇要加上的標籤。');
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        await executeWithRetryAndThrottle(
          () => apiPost('/messages/batchModify', { ids: chunk, addLabelIds: [labelId] }),
          { cost: 50, limiter, sleepFn }
        );
        onProgress?.({ done: Math.min(ids.length, i + chunk.length), total: ids.length });
      }
    } else if (actionType === M3_ACTION_TYPES.TRASH) {
      // Strictly /trash ONLY (never permanent delete)
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        await executeWithRetryAndThrottle(
          () => apiPost(`/messages/${encodeURIComponent(id)}/trash`, null),
          { cost: GMAIL_QUOTA_COSTS.MESSAGES_GET, limiter, sleepFn }
        );
        onProgress?.({ done: i + 1, total: ids.length });
      }
    } else {
      throw new Error(`不支援的操作類型：${actionType}`);
    }
  }

  const nowIso = new Date().toISOString();
  const historyEntry = {
    id: `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: nowIso,
    actionType,
    actionTitle: summary.actionTitle,
    count: summary.count,
    totalBytes: summary.totalBytes,
    topSenders: summary.topSenders,
    labelId: labelId || '',
    labelName: labelName || '',
    messageIds: ids,
    // Keep snapshots for instant local cache undo restore
    messageSnapshots: messages.map((m) => ({ ...m, labelIds: [...(m.labelIds || [])] })),
    isSimulation: Boolean(isSimulation),
    undone: false,
    undoneAt: null,
  };

  return historyEntry;
}

/**
 * Reverses a previously executed M3 history entry (one-click Undo).
 */
export async function undoHistoryEntryCore({
  entry,
  apiPost,
  limiter = new QuotaRateLimiter({ maxUnitsPerMinute: 2000, baseIntervalMs: 180 }),
  sleepFn = defaultSleep,
}) {
  if (!entry || entry.undone) {
    throw new Error('這筆操作紀錄已經復原過了。');
  }

  const ids = Array.isArray(entry.messageIds) ? entry.messageIds : [];
  if (ids.length === 0) {
    throw new Error('操作紀錄缺少信件編號，無法復原。');
  }

  if (!entry.isSimulation) {
    if (entry.actionType === M3_ACTION_TYPES.ARCHIVE) {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        await executeWithRetryAndThrottle(
          () => apiPost('/messages/batchModify', { ids: chunk, addLabelIds: ['INBOX'] }),
          { cost: 50, limiter, sleepFn }
        );
      }
    } else if (entry.actionType === M3_ACTION_TYPES.ADD_LABEL) {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        await executeWithRetryAndThrottle(
          () => apiPost('/messages/batchModify', { ids: chunk, removeLabelIds: [entry.labelId] }),
          { cost: 50, limiter, sleepFn }
        );
      }
    } else if (entry.actionType === M3_ACTION_TYPES.TRASH) {
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        await executeWithRetryAndThrottle(
          () => apiPost(`/messages/${encodeURIComponent(id)}/untrash`, null),
          { cost: GMAIL_QUOTA_COSTS.MESSAGES_GET, limiter, sleepFn }
        );
      }
    } else {
      throw new Error(`不支援復原的操作類型：${entry.actionType}`);
    }
  }

  return {
    ...entry,
    undone: true,
    undoneAt: new Date().toISOString(),
  };
}

/**
 * Applies an M3 action or undo to an in-memory message list so the UI reflects changes immediately.
 */
export function applyLocalActionToMessages(messages = [], entry, { isUndo = false } = {}) {
  const idSet = new Set(entry.messageIds || []);

  if (!isUndo) {
    if (entry.actionType === M3_ACTION_TYPES.TRASH) {
      return messages.filter((m) => !idSet.has(m.id));
    }
    return messages.map((m) => {
      if (!idSet.has(m.id)) return m;
      const labels = new Set(m.labelIds || []);
      if (entry.actionType === M3_ACTION_TYPES.ARCHIVE) {
        labels.delete('INBOX');
      } else if (entry.actionType === M3_ACTION_TYPES.ADD_LABEL && entry.labelId) {
        labels.add(entry.labelId);
      }
      return { ...m, labelIds: Array.from(labels) };
    });
  }

  // Undo path
  if (entry.actionType === M3_ACTION_TYPES.TRASH) {
    const existingIds = new Set(messages.map((m) => m.id));
    const restored = (entry.messageSnapshots || []).filter((s) => !existingIds.has(s.id));
    return [...messages, ...restored].sort((a, b) => Number(b.internalDate || 0) - Number(a.internalDate || 0));
  }

  return messages.map((m) => {
    if (!idSet.has(m.id)) return m;
    const labels = new Set(m.labelIds || []);
    if (entry.actionType === M3_ACTION_TYPES.ARCHIVE) {
      labels.add('INBOX');
    } else if (entry.actionType === M3_ACTION_TYPES.ADD_LABEL && entry.labelId) {
      labels.delete(entry.labelId);
    }
    return { ...m, labelIds: Array.from(labels) };
  });
}
