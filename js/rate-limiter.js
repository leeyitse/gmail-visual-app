/**
 * Gmail API Quota-Aware Steady Pacing & Adaptive Backoff Engine (M2 Calibrated)
 *
 * 校正說明（依據真實帳號實測）：
 * - Gmail API 實務上常因短時間突發並發（burst）或測試模式配額桶而提前回傳 403/429。
 * - 本模組改採「平穩錯開節奏（Steady Staggered Pacing）」取代突發式並發：
 *   - 安全每分鐘配額目標：2,000 units/min（對應約 400 封/分鐘上限，畫面百分比與實際限速體感一致）
 *   - 平穩間隔：每 220 ms 啟動 1 次請求（最大同時飛行數 2，每 10 封批次寫入斷點）
 *   - 預估穩定速率：約 220–270 封/分鐘（約 1,100–1,350 units/min），避免突發撞牆
 *   - 溫和退避＋快速恢復：遇 403/429 時從 1s 起跳、1.6x 遞增、上限鎖定 8s（含 0–20% jitter），
 *     共用冷卻鎖避免並發重複撞牆；連續成功 5 次即逐步恢復正常間隔
 */

export const GMAIL_QUOTA_COSTS = Object.freeze({
  PROFILE: 1,
  LABELS_LIST: 1,
  HISTORY_LIST: 2,
  MESSAGES_LIST: 5,
  MESSAGES_GET: 5,
});

export const THROTTLE_DEFAULTS = Object.freeze({
  MAX_UNITS_PER_MINUTE: 2000,
  WINDOW_MS: 60_000,
  CHECKPOINT_BATCH_SIZE: 10,
  MAX_CONCURRENCY: 2,
  BASE_REQUEST_INTERVAL_MS: 220,
  MAX_REQUEST_INTERVAL_MS: 600,
  ADAPTIVE_PENALTY_STEP_MS: 120,
  ADAPTIVE_RECOVERY_STEP_MS: 40,
  RECOVERY_SUCCESS_STREAK: 5,
  MAX_RETRIES: 8,
  BASE_BACKOFF_MS: 1000,
  BACKOFF_MULTIPLIER: 1.6,
  MAX_BACKOFF_MS: 8000,
  JITTER_RATIO: 0.2,
});

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
 * Gentle exponential backoff with jitter and a low cap (default 8s) so sync never stalls for 18s+.
 */
export function computeBackoffDelayMs(
  attempt,
  {
    baseMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
    multiplier = THROTTLE_DEFAULTS.BACKOFF_MULTIPLIER,
    maxMs = THROTTLE_DEFAULTS.MAX_BACKOFF_MS,
    jitterRatio = THROTTLE_DEFAULTS.JITTER_RATIO,
    retryAfterSec = null,
    randomFn = Math.random,
  } = {}
) {
  const expDelay = Math.min(maxMs, Math.round(baseMs * Math.pow(multiplier, Math.max(0, attempt - 1))));
  const jitter = Math.round(expDelay * jitterRatio * randomFn());
  const computed = Math.min(maxMs, expDelay + jitter);
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.max(computed, Math.min(maxMs, Math.round(retryAfterSec * 1000)));
  }
  return computed;
}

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
 * Sliding-window quota limiter + steady request-interval pacer + adaptive speed recovery.
 */
export class QuotaRateLimiter {
  constructor({
    maxUnitsPerMinute = THROTTLE_DEFAULTS.MAX_UNITS_PER_MINUTE,
    windowMs = THROTTLE_DEFAULTS.WINDOW_MS,
    baseIntervalMs = THROTTLE_DEFAULTS.BASE_REQUEST_INTERVAL_MS,
    maxIntervalMs = THROTTLE_DEFAULTS.MAX_REQUEST_INTERVAL_MS,
    penaltyStepMs = THROTTLE_DEFAULTS.ADAPTIVE_PENALTY_STEP_MS,
    recoveryStepMs = THROTTLE_DEFAULTS.ADAPTIVE_RECOVERY_STEP_MS,
    recoveryStreak = THROTTLE_DEFAULTS.RECOVERY_SUCCESS_STREAK,
    nowFn = () => Date.now(),
    sleepFn = defaultSleep,
  } = {}) {
    this.maxUnitsPerMinute = maxUnitsPerMinute;
    this.windowMs = windowMs;
    this.baseIntervalMs = baseIntervalMs;
    this.maxIntervalMs = maxIntervalMs;
    this.penaltyStepMs = penaltyStepMs;
    this.recoveryStepMs = recoveryStepMs;
    this.recoveryStreak = recoveryStreak;
    this.currentIntervalMs = baseIntervalMs;
    this.successStreak = 0;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.entries = [];
    this.totalUnitsConsumed = 0;
    this.nextLaunchAt = 0;
    this.cooldownUntil = 0;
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

  getQuotaPercent() {
    const used = this.getUsedUnitsInWindow();
    return Math.min(100, Math.round((used / Math.max(1, this.maxUnitsPerMinute)) * 100));
  }

  getEstimatedMessagesPerMin() {
    const perMsgMs = Math.max(100, this.currentIntervalMs);
    const byInterval = Math.floor(60_000 / perMsgMs);
    const byQuota = Math.floor(this.maxUnitsPerMinute / GMAIL_QUOTA_COSTS.MESSAGES_GET);
    return Math.min(byInterval, byQuota);
  }

  recordSuccess() {
    this.successStreak += 1;
    if (this.currentIntervalMs > this.baseIntervalMs && this.successStreak >= this.recoveryStreak) {
      this.currentIntervalMs = Math.max(
        this.baseIntervalMs,
        this.currentIntervalMs - this.recoveryStepMs
      );
      this.successStreak = 0;
    }
  }

  recordRateLimitHit(cooldownMs = 0) {
    this.successStreak = 0;
    this.currentIntervalMs = Math.min(
      this.maxIntervalMs,
      this.currentIntervalMs + this.penaltyStepMs
    );
    if (cooldownMs > 0) {
      this.cooldownUntil = Math.max(this.cooldownUntil, this.nowFn() + cooldownMs);
    }
  }

  /**
   * Reserves `cost` quota units and enforces smooth staggered request spacing.
   */
  async acquire(cost, onWait) {
    const safeCost = Math.max(1, Number(cost || 1));

    while (true) {
      const now = this.nowFn();

      // Respect shared cooldown if another request hit 403/429
      if (this.cooldownUntil > now) {
        const waitMs = this.cooldownUntil - now;
        await waitWithCountdown(waitMs, {
          sleepFn: this.sleepFn,
          onTick: (remainingSec) => {
            onWait?.({
              type: 'backoff',
              remainingSec,
              usedUnitsInWindow: this.getUsedUnitsInWindow(),
              maxUnitsPerMinute: this.maxUnitsPerMinute,
              message: `Google 限制速度，共用冷卻等候 ${remainingSec} 秒後自動繼續…`,
            });
          },
        });
        continue;
      }

      this._prune(now);
      let used = 0;
      for (const e of this.entries) used += e.cost;

      if (used + safeCost > this.maxUnitsPerMinute) {
        const oldest = this.entries[0];
        const waitMs = Math.max(250, oldest ? oldest.at + this.windowMs - now + 100 : 1000);
        await waitWithCountdown(waitMs, {
          sleepFn: this.sleepFn,
          onTick: (remainingSec) => {
            onWait?.({
              type: 'quota_window',
              remainingSec,
              usedUnitsInWindow: used,
              maxUnitsPerMinute: this.maxUnitsPerMinute,
              message: `本分鐘安全配額已達 ${used.toLocaleString()} / ${this.maxUnitsPerMinute.toLocaleString()} units，平穩等候 ${remainingSec} 秒後繼續…`,
            });
          },
        });
        continue;
      }

      // Enforce smooth staggered launch spacing (prevents micro-bursts)
      if (this.currentIntervalMs > 0) {
        const scheduledAt = Math.max(now, this.nextLaunchAt);
        this.nextLaunchAt = scheduledAt + this.currentIntervalMs;
        const delayMs = scheduledAt - now;
        if (delayMs > 0) {
          await this.sleepFn(delayMs);
        }
      }

      const stampedAt = this.nowFn();
      this.entries.push({ at: stampedAt, cost: safeCost });
      this.totalUnitsConsumed += safeCost;
      return {
        usedUnitsInWindow: this.getUsedUnitsInWindow(),
        maxUnitsPerMinute: this.maxUnitsPerMinute,
        totalUnitsConsumed: this.totalUnitsConsumed,
        currentIntervalMs: this.currentIntervalMs,
      };
    }
  }
}

/**
 * Executes an async operation with smooth quota pacing, gentle backoff (max 8s), and fast recovery.
 */
export async function executeWithRetryAndThrottle(
  fn,
  {
    cost = 5,
    limiter,
    maxRetries = THROTTLE_DEFAULTS.MAX_RETRIES,
    baseBackoffMs = THROTTLE_DEFAULTS.BASE_BACKOFF_MS,
    backoffMultiplier = THROTTLE_DEFAULTS.BACKOFF_MULTIPLIER,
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
      const res = await fn();
      limiter?.recordSuccess();
      return res;
    } catch (err) {
      const status = Number(err?.status || 0);
      const retryable = isRetryableQuotaError(status, err?.message || '', err?.reason || '');

      if (!retryable || attempt >= maxRetries) {
        throw err;
      }

      attempt += 1;
      const delayMs = computeBackoffDelayMs(attempt, {
        baseMs: baseBackoffMs,
        multiplier: backoffMultiplier,
        maxMs: maxBackoffMs,
        jitterRatio,
        retryAfterSec: err?.retryAfterSec ?? null,
        randomFn,
      });

      limiter?.recordRateLimitHit(delayMs);

      await waitWithCountdown(delayMs, {
        sleepFn,
        onTick: (remainingSec) => {
          onWait?.({
            type: 'backoff',
            attempt,
            maxRetries,
            remainingSec,
            status,
            message: `Google 限制速度，等候 ${remainingSec} 秒後平穩繼續（第 ${attempt} / ${maxRetries} 次重試，已自動放慢節奏）…`,
          });
        },
      });
    }
  }
}
