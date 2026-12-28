/**
 * Gmail API Quota-Aware Rate Limiter & Exponential Backoff Engine (Pure / Testable)
 *
 * Gmail API 官方每人每分鐘上限為 15,000 quota units（每秒突發約 250 units）。
 * 本模組採保守安全邊際：
 * - 每分鐘上限：9,000 units（留 40% 安全餘裕）
 * - 並發數：3、每批 3 筆、批次間隔至少 350ms（實務每秒約 30–35 units）
 * - 遇 403（quota / rateLimitExceeded / userRateLimitExceeded）或 429：
 *   指數退避（2s → 4s → 8s → 16s → 32s → 60s）＋ 隨機 jitter（0%–30%），最多重試 6 次，
 *   期間每秒回報白話文倒數狀態，絕不直接失敗。
 */

export const GMAIL_QUOTA_COSTS = Object.freeze({
  PROFILE: 1,
  LABELS_LIST: 1,
  HISTORY_LIST: 2,
  MESSAGES_LIST: 5,
  MESSAGES_GET: 5,
});

export const THROTTLE_DEFAULTS = Object.freeze({
  MAX_UNITS_PER_MINUTE: 9000,
  WINDOW_MS: 60_000,
  BATCH_SIZE: 3,
  BATCH_CONCURRENCY: 3,
  MIN_BATCH_DELAY_MS: 350,
  MAX_RETRIES: 6,
  BASE_BACKOFF_MS: 2000,
  MAX_BACKOFF_MS: 60_000,
  JITTER_RATIO: 0.3,
});

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Determines whether an HTTP error from Gmail API is a retryable quota/rate-limit error.
 */
export function isRetryableQuotaError(status, detailText = '', errorReason = '') {
  if (status === 429) return true;
  if (status !== 403) return false;

  const combined = `${errorReason} ${detailText}`.toLowerCase();
  return (
    combined.includes('quota') ||
    combined.includes('ratelimitexceeded') ||
    combined.includes('userratelimitexceeded') ||
    combined.includes('total query cost') ||
    combined.includes('units per minute') ||
    combined.includes('too many requests')
  );
}

/**
 * Computes exponential backoff delay with jitter, respecting optional Retry-After header seconds.
 */
export function computeBackoffDelayMs(
  attempt,
  {
    baseMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
    maxMs = THROTTLE_DEFAULTS.MAX_BACKOFF_MS,
    jitterRatio = THROTTLE_DEFAULTS.JITTER_RATIO,
    retryAfterSec = null,
    randomFn = Math.random,
  } = {}
) {
  const expDelay = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = Math.round(expDelay * jitterRatio * randomFn());
  const computed = Math.min(maxMs, expDelay + jitter);
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.max(computed, Math.min(maxMs, Math.round(retryAfterSec * 1000)));
  }
  return computed;
}

/**
 * Sliding-window quota unit limiter (per minute).
 */
export class QuotaRateLimiter {
  constructor({
    maxUnitsPerMinute = THROTTLE_DEFAULTS.MAX_UNITS_PER_MINUTE,
    windowMs = THROTTLE_DEFAULTS.WINDOW_MS,
    nowFn = () => Date.now(),
    sleepFn = defaultSleep,
  } = {}) {
    this.maxUnitsPerMinute = maxUnitsPerMinute;
    this.windowMs = windowMs;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.entries = []; // { at: number, cost: number }
    this.totalUnitsConsumed = 0;
  }

  _prune(now) {
    const cutoff = now - this.windowMs;
    while (this.entries.length > 0 && this.entries[0].at <= cutoff) {
      this.entries.shift();
    }
  }

  getUsedUnitsInWindow() {
    const now = this.nowFn();
    this._prune(now);
    let sum = 0;
    for (const e of this.entries) sum += e.cost;
    return sum;
  }

  /**
   * Reserves `cost` quota units. If the 60s window budget would be exceeded,
   * waits (with countdown progress callback) until enough units free up.
   */
  async acquire(cost, onWait) {
    const safeCost = Math.max(1, Number(cost || 1));

    while (true) {
      const now = this.nowFn();
      this._prune(now);

      let used = 0;
      for (const e of this.entries) used += e.cost;

      if (used + safeCost <= this.maxUnitsPerMinute) {
        this.entries.push({ at: now, cost: safeCost });
        this.totalUnitsConsumed += safeCost;
        return {
          usedUnitsInWindow: used + safeCost,
          maxUnitsPerMinute: this.maxUnitsPerMinute,
          totalUnitsConsumed: this.totalUnitsConsumed,
        };
      }

      // Calculate how long until the oldest entry expires
      const oldest = this.entries[0];
      const waitMs = Math.max(250, oldest ? oldest.at + this.windowMs - now + 120 : 1000);
      await waitWithCountdown(waitMs, {
        sleepFn: this.sleepFn,
        onTick: (remainingSec) => {
          onWait?.({
            type: 'quota_window',
            remainingSec,
            usedUnitsInWindow: used,
            maxUnitsPerMinute: this.maxUnitsPerMinute,
            message: `已接近每分鐘配額安全上限（${used.toLocaleString()} / ${this.maxUnitsPerMinute.toLocaleString()} units），自動等候 ${remainingSec} 秒後繼續…`,
          });
        },
      });
    }
  }
}

/**
 * Sleeps for `totalMs` while emitting 1-second countdown ticks for plain-language UI updates.
 */
export async function waitWithCountdown(totalMs, { sleepFn = defaultSleep, onTick } = {}) {
  let remainingMs = Math.max(0, Math.round(totalMs));
  if (remainingMs === 0) return;

  while (remainingMs > 0) {
    const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
    onTick?.(remainingSec);
    const step = Math.min(1000, remainingMs);
    await sleepFn(step);
    remainingMs -= step;
  }
}

/**
 * Executes an async operation with quota acquisition and exponential backoff on 403 quota / 429.
 */
export async function executeWithRetryAndThrottle(
  fn,
  {
    cost = 5,
    limiter,
    maxRetries = THROTTLE_DEFAULTS.MAX_RETRIES,
    baseBackoffMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
    maxBackoffMs = THROTTLE_DEFAULTS.MAX_BACKOFF_MS,
    jitterRatio = THROTTLE_DEFAULTS.JITTER_RATIO,
    sleepFn = defaultSleep,
    randomFn = Math.random,
    onWait,
  } = {}
) {
  let attempt = 0;

  while (true) {
    if (limiter) {
      await limiter.acquire(cost, onWait);
    }

    try {
      return await fn();
    } catch (err) {
      const status = Number(err?.status || 0);
      const retryable = isRetryableQuotaError(status, err?.message || '', err?.reason || '');

      if (!retryable || attempt >= maxRetries) {
        throw err;
      }

      attempt += 1;
      const delayMs = computeBackoffDelayMs(attempt, {
        baseMs: baseBackoffMs,
        maxMs: maxBackoffMs,
        jitterRatio,
        retryAfterSec: err?.retryAfterSec ?? null,
        randomFn,
      });

      await waitWithCountdown(delayMs, {
        sleepFn,
        onTick: (remainingSec) => {
          onWait?.({
            type: 'backoff',
            attempt,
            maxRetries,
            remainingSec,
            status,
            message: `Google 限制速度，正在等候 ${remainingSec} 秒後自動繼續（第 ${attempt} / ${maxRetries} 次重試）…`,
          });
        },
      });
    }
  }
}
