/**
 * Saved Filters Store — Common Filter Presets (Pure + localStorage adapter)
 *
 * 讓使用者將常用的四維篩選條件儲存為有名稱的標籤，一鍵套用或刪除。
 */

export const STORAGE_KEY_SAVED_FILTERS = 'gmail_visual_saved_filters_v1';

export const DEFAULT_SAVED_FILTERS = Object.freeze([
  {
    id: 'preset-unread-large',
    name: '未讀大附件',
    filters: { status: 'unread', type: 'has_attachment', time: 'all', size: 'gt_5mb' },
  },
  {
    id: 'preset-old-promo',
    name: '1年以上促銷',
    filters: { status: 'all', type: 'promotions', time: 'older_1y', size: 'all' },
  },
  {
    id: 'preset-risk-alerts',
    name: '風險警示信',
    filters: { status: 'risk', type: 'all', time: 'all', size: 'all' },
  },
]);

export function sanitizeFilterSnapshot(filters = {}) {
  return {
    query: String(filters.query || ''),
    status: String(filters.status || 'all'),
    type: String(filters.type || 'all'),
    time: String(filters.time || 'all'),
    size: String(filters.size || 'all'),
    labelId: String(filters.labelId || ''),
    labelName: String(filters.labelName || ''),
    senderEmail: String(filters.senderEmail || ''),
    senderLabel: String(filters.senderLabel || ''),
    riskKind: String(filters.riskKind || ''),
    year: filters.year != null && filters.year !== '' ? Number(filters.year) : null,
  };
}

export function hasAnyActiveFilter(filters = {}) {
  const f = sanitizeFilterSnapshot(filters);
  return Boolean(
    f.query.trim() ||
    f.status !== 'all' ||
    f.type !== 'all' ||
    f.time !== 'all' ||
    f.size !== 'all' ||
    f.labelId ||
    f.senderEmail ||
    f.riskKind ||
    f.year != null
  );
}

export function createSavedFilterItem(name, filters, nowMs = Date.now()) {
  const trimmed = String(name || '').trim();
  if (!trimmed) {
    throw new Error('請輸入常用篩選的名稱。');
  }
  if (!hasAnyActiveFilter(filters)) {
    throw new Error('請先設定至少一個篩選條件再儲存。');
  }
  return {
    id: `sf-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
    name: trimmed.slice(0, 24),
    filters: sanitizeFilterSnapshot(filters),
    createdAt: new Date(nowMs).toISOString(),
  };
}

export function loadSavedFilters(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return DEFAULT_SAVED_FILTERS.map((x) => ({ ...x, filters: sanitizeFilterSnapshot(x.filters) }));
  try {
    const raw = storage.getItem(STORAGE_KEY_SAVED_FILTERS);
    if (!raw) {
      return DEFAULT_SAVED_FILTERS.map((x) => ({ ...x, filters: sanitizeFilterSnapshot(x.filters) }));
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item.id === 'string' && typeof item.name === 'string')
      .map((item) => ({
        ...item,
        filters: sanitizeFilterSnapshot(item.filters),
      }));
  } catch {
    return DEFAULT_SAVED_FILTERS.map((x) => ({ ...x, filters: sanitizeFilterSnapshot(x.filters) }));
  }
}

export function persistSavedFilters(items, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY_SAVED_FILTERS, JSON.stringify(items));
  } catch {
    // Ignore storage quota issues
  }
}

export function addSavedFilter(existingList, name, filters, storage) {
  const item = createSavedFilterItem(name, filters);
  const next = [item, ...(existingList || [])].slice(0, 15);
  persistSavedFilters(next, storage);
  return { item, list: next };
}

export function removeSavedFilter(existingList, id, storage) {
  const next = (existingList || []).filter((item) => item.id !== id);
  persistSavedFilters(next, storage);
  return next;
}
