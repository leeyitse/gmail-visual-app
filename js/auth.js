/**
 * Google Identity Services (GIS) OAuth 2.0 Token Model — Progressive Read-Only -> Modify (M3)
 *
 * - 預設僅申請 gmail.readonly；使用者主動點擊「啟用整理功能」才申請 gmail.modify
 * - 若使用者不同意升級，唯讀功能照常運作
 * - Access Token 僅存於記憶體，不寫入 localStorage 或 IndexedDB
 */

import { APP_CONFIG, getActiveClientId, isClientIdConfigured } from './config.js?v=20261228h';
import { getMeta, setMeta } from './db.js?v=20261228h';

let tokenClient = null;
let initializedClientId = null;
let initializedScope = null;
let accessToken = null;
let tokenExpiresAt = 0;
let activeGrantedScope = '';

const TOKEN_SAFETY_BUFFER_MS = 60 * 1000;

function isGisLoaded() {
  return Boolean(window.google && window.google.accounts && window.google.accounts.oauth2);
}

export function scopeIncludesModify(scopeStr = '') {
  return String(scopeStr || '').includes(APP_CONFIG.OAUTH_SCOPE_MODIFY);
}

export function getTokenState() {
  const now = Date.now();
  const hasToken = Boolean(accessToken);
  const remainingMs = hasToken ? Math.max(0, tokenExpiresAt - now) : 0;
  const isValid = hasToken && remainingMs > TOKEN_SAFETY_BUFFER_MS;
  const hasModify = isValid && scopeIncludesModify(activeGrantedScope);

  return {
    hasToken,
    isValid,
    hasModify,
    expiresAt: tokenExpiresAt || null,
    remainingMs,
    scope: activeGrantedScope || APP_CONFIG.OAUTH_SCOPE_READONLY,
  };
}

export function getAccessToken() {
  const state = getTokenState();
  return state.isValid ? accessToken : null;
}

async function recordTokenAudit(eventType, durationMs, expiresInSec, grantedScope) {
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
          scope: grantedScope,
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

export function requestAccessToken({
  prompt = '',
  isRenewal = false,
  scope = APP_CONFIG.OAUTH_SCOPE_READONLY,
} = {}) {
  const clientId = getActiveClientId();
  const safeScope =
    scope === APP_CONFIG.OAUTH_SCOPE_MODIFY
      ? APP_CONFIG.OAUTH_SCOPE_MODIFY
      : APP_CONFIG.OAUTH_SCOPE_READONLY;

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

    if (!tokenClient || initializedClientId !== clientId || initializedScope !== safeScope) {
      tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: safeScope,
        callback: () => {},
      });
      initializedClientId = clientId;
      initializedScope = safeScope;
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
      activeGrantedScope = response.scope || safeScope;

      await setMeta('lastGrantedScope', activeGrantedScope);
      const audit = await recordTokenAudit(
        isRenewal ? 'renewal' : safeScope === APP_CONFIG.OAUTH_SCOPE_MODIFY ? 'upgrade_modify' : 'signin',
        durationMs,
        expiresInSec,
        activeGrantedScope
      );

      resolve({
        accessToken,
        expiresAt: tokenExpiresAt,
        durationMs,
        grantedScope: activeGrantedScope,
        hasModify: scopeIncludesModify(activeGrantedScope),
        audit,
      });
    };

    tokenClient.error_callback = (err) => {
      reject(new Error(`授權視窗已關閉或取消（唯讀功能仍可正常使用）：${err?.type || 'cancelled'}`));
    };

    tokenClient.requestAccessToken({ prompt });
  });
}

export async function ensureAccessToken({ isRenewal = false, requireModify = false } = {}) {
  const state = getTokenState();
  if (state.isValid && (!requireModify || state.hasModify)) {
    return { accessToken, renewed: false, hasModify: state.hasModify };
  }

  const targetScope = requireModify
    ? APP_CONFIG.OAUTH_SCOPE_MODIFY
    : scopeIncludesModify(activeGrantedScope)
      ? APP_CONFIG.OAUTH_SCOPE_MODIFY
      : APP_CONFIG.OAUTH_SCOPE_READONLY;

  const result = await requestAccessToken({
    prompt: requireModify ? 'consent' : '',
    isRenewal: !requireModify && isRenewal,
    scope: targetScope,
  });

  if (requireModify && !result.hasModify) {
    throw new Error('未取得 gmail.modify 整理權限，無法執行寫入整理（唯讀檢視仍可照常使用）。');
  }

  return {
    accessToken: result.accessToken,
    renewed: true,
    durationMs: result.durationMs,
    hasModify: result.hasModify,
  };
}

export async function requestModifyUpgrade() {
  return ensureAccessToken({ requireModify: true });
}

export function revokeToken() {
  const tokenToRevoke = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;
  activeGrantedScope = '';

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
