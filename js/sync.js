/**
 * Gmail Read-Only Sync Engine (Milestone 1)
 *
 * 嚴格唯讀保證：
 * - 全程僅發送 HTTP GET 請求至 Gmail API v1（絕無 POST / PUT / PATCH / DELETE）
 * - 絕不呼叫寄信（send）或永久刪除（delete）端點
 * - 首次全量掃描：取得 profile（含 historyId、messagesTotal）＋ labels ＋ 近期信件中繼資料
 * - 後續增量同步：GET /history?startHistoryId=...，若 404（historyId 過期）則自動退回全量掃描
 */

import { APP_CONFIG } from './config.js?v=20261228a';
import { ensureAccessToken } from './auth.js?v=20261228a';
import {
  getAllMeta,
  getAllMessages,
  replaceAllLabels,
  replaceAllMessages,
  setMetaBatch,
} from './db.js?v=20261228a';
import { applyHistoryDelta, normalizeGmailMessage } from './gmail-parser.js?v=20261228a';

const MESSAGE_PARTIAL_FIELDS =
  'id,threadId,labelIds,snippet,sizeEstimate,internalDate,' +
  'payload(headers,mimeType,filename,body(size,attachmentId),' +
  'parts(mimeType,filename,body(size,attachmentId),parts(mimeType,filename,body(size,attachmentId))))';

/**
 * Strictly read-only HTTP GET wrapper for Gmail API v1.
 */
async function gmailGet(path, params, token) {
  const url = new URL(`${APP_CONFIG.GMAIL_API_BASE}${path}`);
  for (const [key, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') {
          url.searchParams.append(key, String(item));
        }
      }
    } else if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) {
        detail = `${response.status}: ${errJson.error.message}`;
      }
    } catch {
      // Ignore JSON parse errors
    }
    const err = new Error(`Gmail API 查詢失敗（${detail}）`);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

async function fetchMessageDetailsBatch(ids, token, onProgress) {
  const results = [];
  const concurrency = APP_CONFIG.SYNC_BATCH_CONCURRENCY;
  let completed = 0;

  for (let i = 0; i < ids.length; i += concurrency) {
    const chunk = ids.slice(i, i + concurrency);
    const settled = await Promise.all(
      chunk.map(async (id) => {
        try {
          const raw = await gmailGet(
            `/messages/${encodeURIComponent(id)}`,
            {
              format: 'full',
              fields: MESSAGE_PARTIAL_FIELDS,
            },
            token
          );
          return normalizeGmailMessage(raw);
        } catch (err) {
          if (err && err.status === 404) {
            return null;
          }
          throw err;
        }
      })
    );

    for (const item of settled) {
      if (item) results.push(item);
    }

    completed += chunk.length;
    onProgress?.({
      phase: 'details',
      message: `正在讀取信件中繼資料與附件大小（${completed.toLocaleString()} / ${ids.length.toLocaleString()} 封）…`,
      fetched: completed,
      total: ids.length,
    });
  }

  return results;
}

async function fetchFullMessageIds(token, maxMessages, onProgress) {
  const ids = [];
  let pageToken = null;
  let pageCount = 0;

  do {
    pageCount += 1;
    const remaining = maxMessages - ids.length;
    if (remaining <= 0) break;

    onProgress?.({
      phase: 'listing',
      message: `正在取得信件清單（第 ${pageCount} 頁，已收集 ${ids.length.toLocaleString()} 封）…`,
      fetched: ids.length,
    });

    const data = await gmailGet(
      '/messages',
      {
        maxResults: Math.min(500, remaining),
        includeSpamTrash: 'false',
        pageToken,
      },
      token
    );

    if (Array.isArray(data.messages)) {
      for (const m of data.messages) {
        if (m && m.id && ids.length < maxMessages) {
          ids.push(m.id);
        }
      }
    }

    pageToken = data.nextPageToken || null;
  } while (pageToken && ids.length < maxMessages);

  return ids;
}

async function fetchIncrementalHistory(token, startHistoryId, onProgress) {
  const records = [];
  let pageToken = null;
  let latestHistoryId = startHistoryId;
  let pageCount = 0;

  do {
    pageCount += 1;
    onProgress?.({
      phase: 'incremental',
      message: `正在透過 historyId 增量同步（第 ${pageCount} 頁，已取得 ${records.length.toLocaleString()} 筆異動）…`,
    });

    const data = await gmailGet(
      '/history',
      {
        startHistoryId,
        maxResults: 500,
        pageToken,
        historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
      },
      token
    );

    if (Array.isArray(data.history)) {
      records.push(...data.history);
    }
    if (data.historyId) {
      latestHistoryId = String(data.historyId);
    }
    pageToken = data.nextPageToken || null;
  } while (pageToken);

  return { records, latestHistoryId };
}

/**
 * Runs either an initial full scan or an incremental sync via Gmail historyId.
 * @param {{ forceFull?: boolean, maxMessages?: number, onProgress?: (info: object) => void }} options
 */
export async function runGmailSync({
  forceFull = false,
  maxMessages = APP_CONFIG.DEFAULT_MAX_SCAN_MESSAGES,
  onProgress,
} = {}) {
  const startedAt = performance.now();
  const prevMeta = await getAllMeta();
  const hadPreviousSync = Boolean(prevMeta.historyId && prevMeta.profile?.emailAddress);

  onProgress?.({
    phase: 'auth',
    message: '確認 Google 唯讀授權（gmail.readonly）…',
  });

  const { accessToken, renewed, durationMs: authDurationMs } = await ensureAccessToken({
    isRenewal: hadPreviousSync,
  });

  onProgress?.({
    phase: 'profile',
    message: '讀取 Gmail 帳號基本資訊與標籤清單…',
  });

  const [profile, labelsRes] = await Promise.all([
    gmailGet('/profile', {}, accessToken),
    gmailGet('/labels', {}, accessToken),
  ]);

  const labels = Array.isArray(labelsRes.labels) ? labelsRes.labels : [];
  const sameAccount = prevMeta.profile?.emailAddress === profile.emailAddress;
  let shouldRunIncremental = !forceFull && hadPreviousSync && sameAccount;

  let finalMessages = [];
  let nextHistoryId = String(profile.historyId || '');
  let syncType = 'full';
  let deltaSummary = null;
  let fallbackReason = null;

  if (shouldRunIncremental) {
    try {
      const { records, latestHistoryId } = await fetchIncrementalHistory(
        accessToken,
        String(prevMeta.historyId),
        onProgress
      );

      const addedIds = new Set();
      for (const rec of records) {
        if (Array.isArray(rec.messagesAdded)) {
          for (const item of rec.messagesAdded) {
            if (item?.message?.id) addedIds.add(item.message.id);
          }
        }
      }

      const newlyFetchedMap = new Map();
      if (addedIds.size > 0) {
        const fetched = await fetchMessageDetailsBatch(Array.from(addedIds), accessToken, onProgress);
        for (const msg of fetched) {
          newlyFetchedMap.set(msg.id, msg);
        }
      }

      const existing = await getAllMessages();
      const applied = applyHistoryDelta(existing, records, newlyFetchedMap);
      finalMessages = applied.messages;
      deltaSummary = applied.deltaSummary;
      nextHistoryId = latestHistoryId || String(profile.historyId || prevMeta.historyId);
      syncType = 'incremental';
    } catch (err) {
      if (err && err.status === 404) {
        shouldRunIncremental = false;
        fallbackReason = 'historyId 已過期，已自動執行全量重新掃描';
      } else {
        throw err;
      }
    }
  }

  if (!shouldRunIncremental) {
    syncType = 'full';
    nextHistoryId = String(profile.historyId || '');
    const ids = await fetchFullMessageIds(accessToken, maxMessages, onProgress);
    finalMessages = await fetchMessageDetailsBatch(ids, accessToken, onProgress);
    finalMessages.sort((a, b) => b.internalDate - a.internalDate);
  }

  onProgress?.({
    phase: 'saving',
    message: '正在將信件中繼資料寫入本機 IndexedDB 快取…',
  });

  await Promise.all([
    replaceAllMessages(finalMessages),
    replaceAllLabels(labels),
  ]);

  const syncedAt = new Date().toISOString();
  const durationMs = Math.round(performance.now() - startedAt);

  const metaUpdate = {
    profile: {
      emailAddress: profile.emailAddress || '',
      messagesTotal: Number(profile.messagesTotal || 0),
      threadsTotal: Number(profile.threadsTotal || 0),
    },
    historyId: nextHistoryId,
    lastSyncAt: syncedAt,
    lastSyncType: syncType,
    lastSyncDurationMs: durationMs,
    lastScanCap: maxMessages,
    cachedMessageCount: finalMessages.length,
    labelCount: labels.length,
    lastDeltaSummary: deltaSummary,
    lastFallbackReason: fallbackReason,
    lastAuthRenewed: renewed,
    lastAuthDurationMs: authDurationMs || null,
  };

  await setMetaBatch(metaUpdate);

  return {
    messages: finalMessages,
    labels,
    meta: { ...prevMeta, ...metaUpdate },
  };
}
