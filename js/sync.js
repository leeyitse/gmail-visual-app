/**
 * Gmail Read-Only Sync Engine — Calibrated Steady Pacing, Gentle Backoff & Resumable (M2)
 *
 * 嚴格唯讀保證：
 * - 全程僅發送 HTTP GET 請求至 Gmail API v1（絕無 POST / PUT / PATCH / DELETE）
 * - 絕不呼叫寄信或永久刪除端點
 *
 * 節流與續抓保證：
 * - 平穩錯開節奏（每 220ms 啟動 1 次請求、最大並發 2、每 10 封寫入斷點），避免突發撞限速
 * - 校正安全配額上限：2,000 units/min，畫面百分比與實務限速體感一致
 * - 遇 403/429 採溫和退避（1s 起跳、上限 8s、共用冷卻鎖、連續成功 5 次逐步恢復）
 * - 全量與 historyId 增量同步皆保留 IndexedDB 斷點，全部完成才更新 historyId
 */

import { APP_CONFIG } from './config.js?v=20261228e';
import { ensureAccessToken } from './auth.js?v=20261228e';
import {
  getAllMeta,
  getAllMessages,
  putMessagesBatch,
  replaceAllLabels,
  replaceAllMessages,
  setMeta,
  setMetaBatch,
} from './db.js?v=20261228e';
import { applyHistoryDelta, normalizeGmailMessage } from './gmail-parser.js?v=20261228e';
import {
  defaultSleep,
  executeWithRetryAndThrottle,
  GMAIL_QUOTA_COSTS,
  QuotaRateLimiter,
  THROTTLE_DEFAULTS,
} from './rate-limiter.js?v=20261228e';

const MESSAGE_PARTIAL_FIELDS =
  'id,threadId,labelIds,snippet,sizeEstimate,internalDate,' +
  'payload(headers,mimeType,filename,body(size,attachmentId),' +
  'parts(mimeType,filename,body(size,attachmentId),parts(mimeType,filename,body(size,attachmentId))))';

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
 * Core resumable, steady-paced sync engine (injectable dependencies for unit tests).
 */
export async function runGmailSyncCore({
  apiGet,
  store,
  limiter = new QuotaRateLimiter({
    maxUnitsPerMinute: APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE,
    baseIntervalMs: APP_CONFIG.SYNC_REQUEST_INTERVAL_MS,
  }),
  forceFull = false,
  maxMessages = APP_CONFIG.DEFAULT_MAX_SCAN_MESSAGES,
  checkpointBatchSize = APP_CONFIG.SYNC_CHECKPOINT_BATCH_SIZE,
  maxConcurrency = APP_CONFIG.SYNC_MAX_CONCURRENCY,
  maxRetries = APP_CONFIG.SYNC_MAX_RETRIES,
  baseBackoffMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
  backoffMultiplier = THROTTLE_DEFAULTS.BACKOFF_MULTIPLIER,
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
      quotaPercent: limiter.getQuotaPercent(),
      estimatedMessagesPerMin: limiter.getEstimatedMessagesPerMin(),
      currentIntervalMs: limiter.currentIntervalMs,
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
        backoffMultiplier,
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
   * Fetches pending message IDs using a steady staggered worker pool (maxConcurrency = 2),
   * flushing to IndexedDB & updating checkpoint every `checkpointBatchSize` messages.
   */
  async function fetchPendingMessageDetails(allIds, checkpoint, stageLabel) {
    const completedSet = new Set(checkpoint.completedIds || []);
    const pendingIds = allIds.filter((id) => !completedSet.has(id));
    const totalCount = allIds.length;
    const newlyFetchedMap = new Map();
    const safeConcurrency = Math.max(1, maxConcurrency);
    const flushEvery = Math.max(1, checkpointBatchSize);

    emitProgress({
      phase: 'details',
      stageLabel,
      fetched: completedSet.size,
      total: totalCount,
      percent: totalCount > 0 ? Math.min(98, Math.round((completedSet.size / totalCount) * 100)) : 95,
      resumed,
      message:
        completedSet.size > 0
          ? `從上次斷點續抓中：已完成 ${completedSet.size.toLocaleString()} / ${totalCount.toLocaleString()} 封…`
          : `正在以平穩節奏讀取 ${totalCount.toLocaleString()} 封信件明細…`,
    });

    // Process in checkpoint groups so an error aborts cleanly while preserving completed groups
    for (let groupStart = 0; groupStart < pendingIds.length; groupStart += flushEvery) {
      const groupIds = pendingIds.slice(groupStart, groupStart + flushEvery);
      const groupMessages = [];
      const groupCompletedIds = [];
      let nextIdx = 0;

      const worker = async () => {
        while (nextIdx < groupIds.length) {
          const id = groupIds[nextIdx];
          nextIdx += 1;

          try {
            const raw = await throttledGet(
              `/messages/${encodeURIComponent(id)}`,
              { format: 'full', fields: MESSAGE_PARTIAL_FIELDS },
              GMAIL_QUOTA_COSTS.MESSAGES_GET,
              {
                stageLabel,
                fetched: completedSet.size + groupCompletedIds.length,
                total: totalCount,
                percent:
                  totalCount > 0
                    ? Math.min(98, Math.round(((completedSet.size + groupCompletedIds.length) / totalCount) * 100))
                    : 95,
                resumed,
              }
            );
            const normalized = normalizeGmailMessage(raw);
            groupMessages.push(normalized);
            newlyFetchedMap.set(id, normalized);
            groupCompletedIds.push(id);
          } catch (err) {
            if (err && err.status === 404) {
              groupCompletedIds.push(id);
            } else {
              // Persist any items already finished inside this group before throwing
              if (groupMessages.length > 0) {
                await store.putMessagesBatch(groupMessages);
              }
              if (groupCompletedIds.length > 0) {
                for (const cid of groupCompletedIds) completedSet.add(cid);
                checkpoint.completedIds = Array.from(completedSet);
                checkpoint.updatedAt = new Date().toISOString();
                await store.setMeta('syncCheckpoint', checkpoint);
              }
              throw err;
            }
          }

          const liveCompleted = completedSet.size + groupCompletedIds.length;
          const pct = totalCount > 0 ? Math.min(98, Math.round((liveCompleted / totalCount) * 100)) : 98;
          emitProgress({
            phase: 'details',
            stageLabel,
            fetched: liveCompleted,
            total: totalCount,
            percent: pct,
            resumed,
            message: `已讀取 ${liveCompleted.toLocaleString()} / ${totalCount.toLocaleString()} 封信件（${pct}%）…`,
          });
        }
      };

      const workerCount = Math.min(safeConcurrency, groupIds.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (groupMessages.length > 0) {
        await store.putMessagesBatch(groupMessages);
      }
      for (const cid of groupCompletedIds) completedSet.add(cid);
      checkpoint.completedIds = Array.from(completedSet);
      checkpoint.updatedAt = new Date().toISOString();
      await store.setMeta('syncCheckpoint', checkpoint);
    }

    return newlyFetchedMap;
  }

  // =========================================================================
  // PATH A: Incremental Sync via historyId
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
      }

      const newlyFetchedMap = await fetchPendingMessageDetails(
        checkpoint.addedIds,
        checkpoint,
        '增量同步新信件'
      );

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
        fallbackReason = 'historyId 已過期，已自動改為全量平穩掃描';
        await store.setMeta('syncCheckpoint', null);
      } else {
        throw err;
      }
    }
  }

  // =========================================================================
  // PATH B: Full Scan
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
    syncCheckpoint: null,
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
