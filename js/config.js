/**
 * Application Configuration — Gmail 視覺化管理 App (Milestone 3: Safe Modify + Undo)
 *
 * 權限原則：
 * - 預設唯讀：gmail.readonly（同步、視覺化、篩選照常運作）
 * - 整理升級：最高僅到 gmail.modify（封存、移到垃圾桶、加標籤），不同意時唯讀照常
 * - 永遠不開寄信權限、永遠不開永久刪除權限或完整存取權限
 */

export const ASSET_VERSION = '20261228f';

export const APP_CONFIG = Object.freeze({
  APP_NAME: 'Gmail 視覺化管理',
  MILESTONE: 'M3',
  VERSION: '1.3.0-m3',

  DEFAULT_CLIENT_ID: '141719657874-778u71flv1uvd8vhqhovi4h6oftr6b8q.apps.googleusercontent.com',

  /**
   * 預設唯讀權限與 M3 最高整理權限（僅限此兩者，絕不申請寄信或永久刪除權限）。
   */
  OAUTH_SCOPE: 'https://www.googleapis.com/auth/gmail.readonly',
  OAUTH_SCOPE_READONLY: 'https://www.googleapis.com/auth/gmail.readonly',
  OAUTH_SCOPE_MODIFY: 'https://www.googleapis.com/auth/gmail.modify',

  GMAIL_API_BASE: 'https://gmail.googleapis.com/gmail/v1/users/me',
  DEFAULT_MAX_SCAN_MESSAGES: 1000,

  // 維持 M2 校正後平穩節流參數（不退步）
  SYNC_MAX_UNITS_PER_MINUTE: 2000,
  SYNC_CHECKPOINT_BATCH_SIZE: 10,
  SYNC_MAX_CONCURRENCY: 2,
  SYNC_REQUEST_INTERVAL_MS: 220,
  SYNC_MAX_RETRIES: 8,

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
    // Ignore storage access issues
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
