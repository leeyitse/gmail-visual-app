/**
 * Application Configuration — Gmail 視覺化管理 App (Milestone 1: Strictly Read-Only)
 *
 * 權限原則：
 * - M1 嚴格唯讀：只申請 gmail.readonly，僅使用 HTTP GET 查詢 Gmail API v1
 * - 永遠不開寄信權限、永遠不開完整刪除權限
 * - Client ID 預填於此設定檔，並提供設定頁本機覆寫
 */

export const ASSET_VERSION = '20261228b';

export const APP_CONFIG = Object.freeze({
  APP_NAME: 'Gmail 視覺化管理',
  MILESTONE: 'M1',
  VERSION: '1.0.1-m1',

  /**
   * 預填 Google Cloud OAuth 2.0 Web Client ID（與 drive-visual-app 同專案來源網域）。
   * 注意：需先在該 GCP 專案啟用 Gmail API，並確認 OAuth 同意畫面允許 gmail.readonly。
   */
  DEFAULT_CLIENT_ID: '141719657874-778u71flv1uvd8vhqhovi4h6oftr6b8q.apps.googleusercontent.com',

  /**
   * Milestone 1 嚴格唯讀權限（絕不申請寄信或永久刪除權限）。
   */
  OAUTH_SCOPE: 'https://www.googleapis.com/auth/gmail.readonly',

  GMAIL_API_BASE: 'https://gmail.googleapis.com/gmail/v1/users/me',
  DEFAULT_MAX_SCAN_MESSAGES: 1000,

  // 保守配額節流參數（官方上限 15,000 units/min/user）
  SYNC_MAX_UNITS_PER_MINUTE: 9000,
  SYNC_BATCH_SIZE: 3,
  SYNC_BATCH_CONCURRENCY: 3,
  SYNC_BATCH_DELAY_MS: 350,
  SYNC_MAX_RETRIES: 6,

  STORAGE_KEY_CLIENT_ID_OVERRIDE: 'gmail_visual_client_id_override',
  STORAGE_KEY_THEME: 'gmail_visual_theme_v1',
});

export function getActiveClientId() {
  try {
    const override = localStorage.getItem(APP_CONFIG.STORAGE_KEY_CLIENT_ID_OVERRIDE);
    if (override && override.trim().length > 0) {
      return override.trim();
    }
  } catch {
    // Ignore storage access issues in restricted contexts
  }
  return APP_CONFIG.DEFAULT_CLIENT_ID;
}

export function getClientIdOverride() {
  try {
    return localStorage.getItem(APP_CONFIG.STORAGE_KEY_CLIENT_ID_OVERRIDE) || '';
  } catch {
    return '';
  }
}

export function setClientIdOverride(value) {
  const trimmed = (value || '').trim();
  if (!trimmed) {
    localStorage.removeItem(APP_CONFIG.STORAGE_KEY_CLIENT_ID_OVERRIDE);
  } else {
    localStorage.setItem(APP_CONFIG.STORAGE_KEY_CLIENT_ID_OVERRIDE, trimmed);
  }
}

export function isClientIdConfigured(clientId = getActiveClientId()) {
  return (
    typeof clientId === 'string' &&
    clientId.length > 10 &&
    !clientId.startsWith('YOUR_') &&
    clientId.endsWith('.apps.googleusercontent.com')
  );
}
