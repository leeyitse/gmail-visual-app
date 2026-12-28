/**
 * Gmail Read-Only Sync Engine — Quota-Throttled, Backoff-Resilient & Resumable (M1)
 *
 * 嚴格唯讀保證：
 * - 全程僅發送 HTTP GET 請求至 Gmail API v1（絕無 POST / PUT / PATCH / DELETE）
 * - 絕不呼叫寄信或永久刪除端點
 *
 * 節流與續抓保證：
 * - 所有 API 呼叫皆經由 QuotaRateLimiter 控管每分鐘 quota units 用量（上限 9,000 units/min）
 * - 遇 403（Total Query Cost / quota / rateLimitExceeded / userRateLimitExceeded）或 429：
 *   指數退避＋隨機 jitter 自動重試（最多 6 次），期間回報白話文倒數
 * - 每批寫入 IndexedDB 並更新 syncCheckpoint；中斷或重整後再次同步會直接從進度續抓，
 *   全部完成後才更新 historyId 並清除 syncCheckpoint
 */

import { APP_CONFIG } from './config.js?v=20261228b';
import { ensureAccessToken } from './auth.js?v=20261228b';
import {
  getAllMeta,
  getAllMessages,
  putMessagesBatch,
  replaceAllLabels,
  replaceAllMessages,
  setMeta,
  setMetaBatch,
} from './db.js?v=20261228b';
import { applyHistoryDelta, normalizeGmailMessage } from './gmail-parser.js?v=20261228b';
import {
  defaultSleep,
  executeWithRetryAndThrottle,
  GMAIL_QUOTA_COSTS,
  QuotaRateLimiter,
  THROTTLE_DEFAULTS,
} from './rate-limiter.js?v=20261228b';

const MESSAGE_PARTIAL_FIELDS =
  'id,threadId,labelIds,snippet,sizeEstimate,internalDate,' +
  'payload(headers,mimeType,filename,body(size,attachmentId),' +
  'parts(mimeType,filename,body(size,attachmentId),parts(mimeType,filename,body(size,attachmentId))))';

/**
 * Strictly read-only HTTP GET wrapper for Gmail API v1.
 */
async function gmailGetRaw(path, params, token) {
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
    let reason = '';
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) {
        detail = `${response.status}: ${errJson.error.message}`;
      }
      if (Array.isArray(errJson?.error?.errors) && errJson.error.errors[0]?.reason) {
        reason = String(errJson.error.errors[0].reason);
      } else if (errJson?.error?.status) {
        reason = String(errJson.error.status);
      }
    } catch {
      // Ignore JSON parse errors
    }

    const retryAfterHeader = response.headers.get('Retry-After');
    const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : null;

    const err = new Error(`Gmail API 查詢失敗（${detail}）`);
    err.status = response.status;
    err.reason = reason;
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      err.retryAfterSec = retryAfterSec;
    }
    throw err;
  }

  return response.json();
}

function createBrowserStore() {
  return {
    getAllMeta,
    getAllMessages,
    putMessagesBatch,
    replaceAllMessages,
    replaceAllLabels,
    setMeta,
    setMetaBatch,
  };
}

/**
 * Core resumable, quota-throttled sync engine (injectable dependencies for unit tests).
 */
export async function runGmailSyncCore({
  apiGet,
  store,
  limiter = new QuotaRateLimiter({ maxUnitsPerMinute: APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE }),
  forceFull = false,
  maxMessages = APP_CONFIG.DEFAULT_MAX_SCAN_MESSAGES,
  batchSize = APP_CONFIG.SYNC_BATCH_SIZE,
  batchConcurrency = APP_CONFIG.SYNC_BATCH_CONCURRENCY,
  batchDelayMs = APP_CONFIG.SYNC_BATCH_DELAY_MS,
  maxRetries = APP_CONFIG.SYNC_MAX_RETRIES,
  baseBackoffMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
  maxBackoffMs = THROTTLE_DEFAULTS.MAX_BACKOFF_MS,
  sleepFn = defaultSleep,
  randomFn = Math.random,
  authMeta = { renewed: false, durationMs: null },
  onProgress,
}) {
  const startedAt = Date.now();
  const prevMeta = (await store.getAllMeta()) || {};

  const emitProgress = (payload) => {
    onProgress?.({
      usedUnitsInWindow: limiter.getUsedUnitsInWindow(),
      maxUnitsPerMinute: limiter.maxUnitsPerMinute,
      ...payload,
    });
  };

  const throttledGet = (path, params, cost, progressContext = {}) =>
    executeWithRetryAndThrottle(
      () => apiGet(path, params),
      {
        cost,
        limiter,
        maxRetries,
        baseBackoffMs,
        maxBackoffMs,
        sleepFn,
        randomFn,
        onWait: (waitInfo) => {
          emitProgress({
            ...progressContext,
            phase: waitInfo.type === 'backoff' ? 'backoff' : 'throttling',
            isWaiting: true,
            waitType: waitInfo.type,
            attempt: waitInfo.attempt || null,
            maxRetries: waitInfo.maxRetries || null,
            remainingSec: waitInfo.remainingSec,
            message: waitInfo.message,
          });
        },
      }
    );

  emitProgress({
    phase: 'profile',
    stageLabel: '讀取帳號資訊',
    fetched: 0,
    total: 0,
    percent: 2,
    message: '正在讀取 Gmail 帳號資訊與標籤清單…',
  });

  const profile = await throttledGet('/profile', {}, GMAIL_QUOTA_COSTS.PROFILE, {
    stageLabel: '讀取帳號資訊',
    percent: 3,
  });
  const labelsRes = await throttledGet('/labels', {}, GMAIL_QUOTA_COSTS.LABELS_LIST, {
    stageLabel: '讀取標籤清單',
    percent: 5,
  });

  const labels = Array.isArray(labelsRes.labels) ? labelsRes.labels : [];
  await store.replaceAllLabels(labels);

  const accountEmail = String(profile.emailAddress || '');
  const existingCheckpoint =
    !forceFull &&
    prevMeta.syncCheckpoint &&
    prevMeta.syncCheckpoint.accountEmail === accountEmail
      ? prevMeta.syncCheckpoint
      : null;

  if (forceFull && prevMeta.syncCheckpoint) {
    await store.setMeta('syncCheckpoint', null);
  }

  const sameAccount = prevMeta.profile?.emailAddress === accountEmail;
  const hadPreviousSync = Boolean(prevMeta.historyId && sameAccount);

  let mode = existingCheckpoint
    ? existingCheckpoint.mode
    : !forceFull && hadPreviousSync
      ? 'incremental'
      : 'full';

  let resumed = Boolean(existingCheckpoint);
  let fallbackReason = null;
  let deltaSummary = null;
  let finalMessages = [];
  let nextHistoryId = String(profile.historyId || '');

  /**
   * Helper: fetches a list of pending message IDs in throttled batches,
   * persisting every batch to IndexedDB and updating the checkpoint.
   */
  async function fetchPendingMessageDetails(allIds, checkpoint, stageLabel) {
    const completedSet = new Set(checkpoint.completedIds || []);
    const pendingIds = allIds.filter((id) => !completedSet.has(id));
    const totalCount = allIds.length;
    let completedCount = completedSet.size;
    const newlyFetchedMap = new Map();

    const effectiveBatchSize = Math.max(1, Math.min(batchSize, batchConcurrency));

    emitProgress({
      phase: 'details',
      stageLabel,
      fetched: completedCount,
      total: totalCount,
      percent: totalCount > 0 ? Math.min(98, Math.round((completedCount / totalCount) * 100)) : 95,
      resumed,
      message:
        completedCount > 0
          ? `從上次進度續抓中：已完成 ${completedCount.toLocaleString()} / ${totalCount.toLocaleString()} 封…`
          : `準備分批讀取 ${totalCount.toLocaleString()} 封信件明細（每批 ${effectiveBatchSize} 封）…`,
    });

    for (let i = 0; i < pendingIds.length; i += effectiveBatchSize) {
      const chunk = pendingIds.slice(i, i + effectiveBatchSize);

      const batchResults = await Promise.all(
        chunk.map(async (id) => {
          try {
            const raw = await throttledGet(
              `/messages/${encodeURIComponent(id)}`,
              { format: 'full', fields: MESSAGE_PARTIAL_FIELDS },
              GMAIL_QUOTA_COSTS.MESSAGES_GET,
              {
                stageLabel,
                fetched: completedCount,
                total: totalCount,
                percent: totalCount > 0 ? Math.min(98, Math.round((completedCount / totalCount) * 100)) : 95,
                resumed,
              }
            );
            return { id, msg: normalizeGmailMessage(raw) };
          } catch (err) {
            if (err && err.status === 404) {
              return { id, msg: null };
            }
            throw err;
          }
        })
      );

      const toPersist = [];
      for (const item of batchResults) {
        completedSet.add(item.id);
        if (item.msg) {
          toPersist.push(item.msg);
          newlyFetchedMap.set(item.id, item.msg);
        }
      }

      if (toPersist.length > 0) {
        await store.putMessagesBatch(toPersist);
      }

      completedCount = completedSet.size;
      checkpoint.completedIds = Array.from(completedSet);
      checkpoint.updatedAt = new Date().toISOString();
      await store.setMeta('syncCheckpoint', checkpoint);

      const pct = totalCount > 0 ? Math.min(98, Math.round((completedCount / totalCount) * 100)) : 98;
      emitProgress({
        phase: 'details',
        stageLabel,
        fetched: completedCount,
        total: totalCount,
        percent: pct,
        resumed,
        message: `已讀取 ${completedCount.toLocaleString()} / ${totalCount.toLocaleString()} 封信件（${pct}%）…`,
      });

      if (i + effectiveBatchSize < pendingIds.length && batchDelayMs > 0) {
        await sleepFn(batchDelayMs);
      }
    }

    return newlyFetchedMap;
  }

  // =========================================================================
  // PATH A: Incremental Sync via historyId (with resume checkpoint)
  // =========================================================================
  if (mode === 'incremental') {
    const checkpoint = existingCheckpoint
      ? {
          ...existingCheckpoint,
          records: [...(existingCheckpoint.records || [])],
          addedIds: [...(existingCheckpoint.addedIds || [])],
          completedIds: [...(existingCheckpoint.completedIds || [])],
        }
      : {
          mode: 'incremental',
          accountEmail,
          startHistoryId: String(prevMeta.historyId),
          latestHistoryId: String(prevMeta.historyId),
          historyDone: false,
          nextPageToken: null,
          records: [],
          addedIds: [],
          completedIds: [],
          updatedAt: new Date().toISOString(),
        };

    try {
      let pageCount = 0;
      while (!checkpoint.historyDone) {
        pageCount += 1;
        emitProgress({
          phase: 'incremental',
          stageLabel: '增量異動檢查',
          fetched: checkpoint.records.length,
          total: 0,
          percent: Math.min(30, 8 + pageCount * 4),
          resumed,
          message: `透過 historyId 檢查異動中（第 ${pageCount} 頁，已收集 ${checkpoint.records.length.toLocaleString()} 筆異動）…`,
        });

        const data = await throttledGet(
          '/history',
          {
            startHistoryId: checkpoint.startHistoryId,
            maxResults: 500,
            pageToken: checkpoint.nextPageToken,
            historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
          },
          GMAIL_QUOTA_COSTS.HISTORY_LIST,
          {
            stageLabel: '增量異動檢查',
            fetched: checkpoint.records.length,
            total: 0,
            percent: Math.min(30, 8 + pageCount * 4),
            resumed,
          }
        );

        if (Array.isArray(data.history)) {
          checkpoint.records.push(...data.history);
        }
        if (data.historyId) {
          checkpoint.latestHistoryId = String(data.historyId);
        }
        checkpoint.nextPageToken = data.nextPageToken || null;
        if (!checkpoint.nextPageToken) {
          const addedSet = new Set();
          for (const rec of checkpoint.records) {
            if (Array.isArray(rec.messagesAdded)) {
              for (const item of rec.messagesAdded) {
                if (item?.message?.id) addedSet.add(item.message.id);
              }
            }
          }
          checkpoint.addedIds = Array.from(addedSet);
          checkpoint.historyDone = true;
        }

        checkpoint.updatedAt = new Date().toISOString();
        await store.setMeta('syncCheckpoint', checkpoint);

        if (!checkpoint.historyDone && batchDelayMs > 0) {
          await sleepFn(batchDelayMs);
        }
      }

      const newlyFetchedMap = await fetchPendingMessageDetails(
        checkpoint.addedIds,
        checkpoint,
        '增量同步新信件'
      );

      // Include any already-persisted messages from earlier resumed batches
      const existingMessages = (await store.getAllMessages()) || [];
      for (const msg of existingMessages) {
        if (checkpoint.addedIds.includes(msg.id) && !newlyFetchedMap.has(msg.id)) {
          newlyFetchedMap.set(msg.id, msg);
        }
      }

      const applied = applyHistoryDelta(existingMessages, checkpoint.records, newlyFetchedMap);
      finalMessages = applied.messages;
      deltaSummary = applied.deltaSummary;
      nextHistoryId = checkpoint.latestHistoryId || String(profile.historyId || prevMeta.historyId);

      await store.replaceAllMessages(finalMessages);
    } catch (err) {
      if (err && err.status === 404) {
        mode = 'full';
        resumed = false;
        fallbackReason = 'historyId 已過期，已自動改為全量節流掃描';
        await store.setMeta('syncCheckpoint', null);
      } else {
        throw err;
      }
    }
  }

  // =========================================================================
  // PATH B: Full Scan (with pageToken & message-detail resume checkpoint)
  // =========================================================================
  if (mode === 'full') {
    const checkpoint =
      existingCheckpoint && existingCheckpoint.mode === 'full'
        ? {
            ...existingCheckpoint,
            collectedIds: [...(existingCheckpoint.collectedIds || [])],
            completedIds: [...(existingCheckpoint.completedIds || [])],
          }
        : {
            mode: 'full',
            accountEmail,
            targetHistoryId: String(profile.historyId || ''),
            maxMessages,
            listingDone: false,
            nextPageToken: null,
            collectedIds: [],
            completedIds: [],
            updatedAt: new Date().toISOString(),
          };

    await store.setMeta('syncCheckpoint', checkpoint);

    let pageCount = 0;
    const collectedSet = new Set(checkpoint.collectedIds);

    while (!checkpoint.listingDone && collectedSet.size < checkpoint.maxMessages) {
      pageCount += 1;
      const remaining = checkpoint.maxMessages - collectedSet.size;

      emitProgress({
        phase: 'listing',
        stageLabel: '收集信件清單',
        fetched: collectedSet.size,
        total: checkpoint.maxMessages,
        percent: Math.min(18, 6 + Math.round((collectedSet.size / Math.max(1, checkpoint.maxMessages)) * 12)),
        resumed,
        message: `正在取得信件清單（第 ${pageCount} 頁，已收集 ${collectedSet.size.toLocaleString()} / ${checkpoint.maxMessages.toLocaleString()} 封）…`,
      });

      const data = await throttledGet(
        '/messages',
        {
          maxResults: Math.min(500, remaining),
          includeSpamTrash: 'false',
          pageToken: checkpoint.nextPageToken,
        },
        GMAIL_QUOTA_COSTS.MESSAGES_LIST,
        {
          stageLabel: '收集信件清單',
          fetched: collectedSet.size,
          total: checkpoint.maxMessages,
          percent: Math.min(18, 6 + Math.round((collectedSet.size / Math.max(1, checkpoint.maxMessages)) * 12)),
          resumed,
        }
      );

      if (Array.isArray(data.messages)) {
        for (const m of data.messages) {
          if (m && m.id && collectedSet.size < checkpoint.maxMessages) {
            collectedSet.add(m.id);
          }
        }
      }

      checkpoint.collectedIds = Array.from(collectedSet);
      checkpoint.nextPageToken = data.nextPageToken || null;
      if (!checkpoint.nextPageToken || collectedSet.size >= checkpoint.maxMessages) {
        checkpoint.listingDone = true;
      }

      checkpoint.updatedAt = new Date().toISOString();
      await store.setMeta('syncCheckpoint', checkpoint);

      if (!checkpoint.listingDone && batchDelayMs > 0) {
        await sleepFn(batchDelayMs);
      }
    }

    await fetchPendingMessageDetails(checkpoint.collectedIds, checkpoint, '分批讀取信件明細');

    const cachedAll = (await store.getAllMessages()) || [];
    const targetIdSet = new Set(checkpoint.collectedIds);
    finalMessages = cachedAll
      .filter((m) => m && targetIdSet.has(m.id))
      .sort((a, b) => b.internalDate - a.internalDate);

    await store.replaceAllMessages(finalMessages);
    nextHistoryId = checkpoint.targetHistoryId || String(profile.historyId || '');
  }

  emitProgress({
    phase: 'saving',
    stageLabel: '完成與更新進度碼',
    fetched: finalMessages.length,
    total: finalMessages.length,
    percent: 100,
    resumed,
    message: '全部抓取完成，正在更新 historyId 與本機快取狀態…',
  });

  const syncedAt = new Date().toISOString();
  const durationMs = Math.max(1, Date.now() - startedAt);

  const metaUpdate = {
    profile: {
      emailAddress: accountEmail,
      messagesTotal: Number(profile.messagesTotal || 0),
      threadsTotal: Number(profile.threadsTotal || 0),
    },
    historyId: nextHistoryId,
    syncCheckpoint: null, // Only cleared after 100% completion
    lastSyncAt: syncedAt,
    lastSyncType: mode,
    lastSyncDurationMs: durationMs,
    lastScanCap: maxMessages,
    cachedMessageCount: finalMessages.length,
    labelCount: labels.length,
    lastDeltaSummary: deltaSummary,
    lastFallbackReason: fallbackReason,
    lastSyncResumed: resumed,
    lastQuotaUnitsUsed: limiter.totalUnitsConsumed,
    lastAuthRenewed: authMeta.renewed,
    lastAuthDurationMs: authMeta.durationMs || null,
  };

  await store.setMetaBatch(metaUpdate);

  return {
    messages: finalMessages,
    labels,
    meta: { ...prevMeta, ...metaUpdate },
  };
}

/**
 * Browser entrypoint for Gmail read-only sync.
 */
export async function runGmailSync({
  forceFull = false,
  maxMessages = APP_CONFIG.DEFAULT_MAX_SCAN_MESSAGES,
  onProgress,
} = {}) {
  const prevMeta = await getAllMeta();
  const hadPreviousSync = Boolean(prevMeta.historyId && prevMeta.profile?.emailAddress);

  onProgress?.({
    phase: 'auth',
    stageLabel: '確認唯讀授權',
    fetched: 0,
    total: 0,
    percent: 1,
    message: '確認 Google 唯讀授權（gmail.readonly）…',
  });

  const { accessToken, renewed, durationMs: authDurationMs } = await ensureAccessToken({
    isRenewal: hadPreviousSync,
  });

  return runGmailSyncCore({
    apiGet: (path, params) => gmailGetRaw(path, params, accessToken),
    store: createBrowserStore(),
    forceFull,
    maxMessages,
    authMeta: { renewed, durationMs: authDurationMs },
    onProgress,
  });
}
