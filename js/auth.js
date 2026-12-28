/**
 * Google Identity Services (GIS) OAuth 2.0 Token Model — Strictly Read-Only (M1)
 *
 * - 只申請 gmail.readonly
 * - Access Token 僅存於記憶體，不寫入 localStorage 或 IndexedDB
 * - 記錄登入與續期時間／次數，供 M1 驗證登入續期實際體感
 */

import { APP_CONFIG, getActiveClientId, isClientIdConfigured } from './config.js?v=20261228b';
import { getMeta, setMeta } from './db.js?v=20261228b';

let tokenClient = null;
let initializedClientId = null;
let accessToken = null;
let tokenExpiresAt = 0;

const TOKEN_SAFETY_BUFFER_MS = 60 * 1000;

function isGisLoaded() {
  return Boolean(window.google && window.google.accounts && window.google.accounts.oauth2);
}

export function getTokenState() {
  const now = Date.now();
  const hasToken = Boolean(accessToken);
  const remainingMs = hasToken ? Math.max(0, tokenExpiresAt - now) : 0;
  const isValid = hasToken && remainingMs > TOKEN_SAFETY_BUFFER_MS;

  return {
    hasToken,
    isValid,
    expiresAt: tokenExpiresAt || null,
    remainingMs,
    scope: APP_CONFIG.OAUTH_SCOPE,
  };
}

export function getAccessToken() {
  const state = getTokenState();
  return state.isValid ? accessToken : null;
}

async function recordTokenAudit(eventType, durationMs, expiresInSec) {
  try {
    const existing = (await getMeta('tokenAudit')) || {
      signInCount: 0,
      renewalCount: 0,
      lastAuthAt: null,
      lastRenewalDurationMs: null,
      history: [],
    };

    const nowIso = new Date().toISOString();
    const isRenewal = eventType === 'renewal';

    const updated = {
      signInCount: existing.signInCount + (isRenewal ? 0 : 1),
      renewalCount: existing.renewalCount + (isRenewal ? 1 : 0),
      lastAuthAt: nowIso,
      lastRenewalDurationMs: durationMs,
      lastExpiresInSec: expiresInSec,
      history: [
        {
          type: eventType,
          at: nowIso,
          durationMs,
          expiresInSec,
          scope: APP_CONFIG.OAUTH_SCOPE,
        },
        ...(existing.history || []),
      ].slice(0, 12),
    };

    await setMeta('tokenAudit', updated);
    return updated;
  } catch {
    return null;
  }
}

export function requestAccessToken({ prompt = '', isRenewal = false } = {}) {
  const clientId = getActiveClientId();

  if (!isClientIdConfigured(clientId)) {
    return Promise.reject(
      new Error('尚未設定有效的 Google OAuth Client ID。請於「設定」頁確認或填入 Client ID。')
    );
  }

  if (!isGisLoaded()) {
    return Promise.reject(
      new Error('Google 登入元件（GIS）尚未載入，請確認網路連線正常後重試。（離線時仍可直接瀏覽上次暫存資料）')
    );
  }

  return new Promise((resolve, reject) => {
    const startedAt = performance.now();

    if (!tokenClient || initializedClientId !== clientId) {
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: APP_CONFIG.OAUTH_SCOPE,
        callback: () => {},
      });
      initializedClientId = clientId;
    }

    tokenClient.callback = async (response) => {
      if (response.error) {
        reject(new Error(`Google 授權未完成：${response.error_description || response.error}`));
        return;
      }

      const durationMs = Math.round(performance.now() - startedAt);
      const expiresInSec = Number(response.expires_in || 3600);

      accessToken = response.access_token;
      tokenExpiresAt = Date.now() + expiresInSec * 1000;

      const grantedScope = response.scope || APP_CONFIG.OAUTH_SCOPE;
      await setMeta('lastGrantedScope', grantedScope);
      const audit = await recordTokenAudit(isRenewal ? 'renewal' : 'signin', durationMs, expiresInSec);

      resolve({
        accessToken,
        expiresAt: tokenExpiresAt,
        durationMs,
        grantedScope,
        audit,
      });
    };

    tokenClient.error_callback = (err) => {
      reject(new Error(`授權視窗已關閉或遭封鎖：${err?.type || 'unknown'}`));
    };

    tokenClient.requestAccessToken({ prompt });
  });
}

export async function ensureAccessToken({ isRenewal = false } = {}) {
  const valid = getAccessToken();
  if (valid) {
    return { accessToken: valid, renewed: false };
  }
  const result = await requestAccessToken({ prompt: '', isRenewal });
  return { accessToken: result.accessToken, renewed: true, durationMs: result.durationMs };
}

export function revokeToken() {
  const tokenToRevoke = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;

  return new Promise((resolve) => {
    if (tokenToRevoke && isGisLoaded()) {
      try {
        window.google.accounts.oauth2.revoke(tokenToRevoke, () => resolve());
        return;
      } catch {
        // Proceed even if revoke call fails offline
      }
    }
    resolve();
  });
}
