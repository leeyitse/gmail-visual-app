/**
 * Gmail 視覺化管理 App — Main Controller (Milestone 3: 3-Place Filters, Original Links & Safe Modify + Undo)
 */

import {
  APP_CONFIG,
  getClientIdOverride,
  setClientIdOverride,
} from './config.js?v=20261228h';
import { applyTheme, cycleThemeMode, initTheme } from './theme.js?v=20261228h';
import {
  addHistoryEntry,
  clearAllCache,
  estimateCacheBytes,
  getAllHistory,
  getAllLabels,
  getAllMessages,
  getAllMeta,
  replaceAllMessages,
  updateHistoryEntry,
} from './db.js?v=20261228h';
import {
  ensureAccessToken,
  getTokenState,
  requestModifyUpgrade,
  revokeToken,
  scopeIncludesModify,
} from './auth.js?v=20261228h';
import { runGmailSync } from './sync.js?v=20261228h';
import {
  analyzeMessages,
  buildTreemapGroups,
  CATEGORY_LABELS,
  filterMessages,
  formatBytes,
  formatDateTime,
  generateExportSummary,
} from './analyzer.js?v=20261228h';
import { buildGmailOriginalLink, detectMobilePlatform } from './gmail-links.js?v=20261228h';
import {
  addSavedFilter,
  hasAnyActiveFilter,
  loadSavedFilters,
  removeSavedFilter,
  sanitizeFilterSnapshot,
} from './saved-filters.js?v=20261228h';
import {
  applyLocalActionToMessages,
  buildSafetyGateSummary,
  executeBatchActionCore,
  gmailPostJson,
  M3_ACTION_TYPES,
  undoHistoryEntryCore,
} from './m3-actions.js?v=20261228h';
import { createMockGmailDataset } from './mock-data.js?v=20261228h';

const state = {
  messages: [],
  labels: [],
  meta: {},
  history: [],
  mockDataset: null,
  mockHistory: [],
  isMockMode: false,
  isSyncing: false,
  isActing: false,
  m3BannerDismissed: false,
  activeView: 'overview',
  mobileTab: 'overview',
  exportFormat: 'markdown',
  treemapMode: 'sender',
  savedFilters: [],
  filters: sanitizeFilterSnapshot({}),
  selectedIds: new Set(),
  pendingGate: null, // { actionType, messages }
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, variant = 'safe') {
  const container = $('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4600);
}

function getActiveData() {
  if (state.isMockMode) {
    if (!state.mockDataset) {
      state.mockDataset = createMockGmailDataset();
    }
    return {
      messages: state.mockDataset.messages,
      labels: state.mockDataset.labels,
      meta: state.mockDataset.meta,
      history: state.mockHistory,
    };
  }
  return {
    messages: state.messages,
    labels: state.labels,
    meta: state.meta,
    history: state.history,
  };
}

function updateThemeButtons({ mode }) {
  const labelMap = { light: '淺色', dark: '深色', system: '系統' };
  document.querySelectorAll('[data-theme-set]').forEach((btn) => {
    const isCurrent = btn.dataset.themeSet === mode;
    btn.setAttribute('aria-pressed', String(isCurrent));
    if (btn.classList.contains('btn')) {
      btn.classList.toggle('btn-primary', isCurrent);
    }
  });
  const mobileLabel = $('mobile-theme-label');
  if (mobileLabel) mobileLabel.textContent = labelMap[mode] || '淺色';
}

function switchView(viewName, mobileTab = null, scrollTargetId = null) {
  state.activeView = viewName;
  if (mobileTab) {
    state.mobileTab = mobileTab;
    document.documentElement.dataset.mobileTab = mobileTab;
  }

  document.querySelectorAll('.view-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `view-${viewName}`);
  });

  document.querySelectorAll('.sidebar .nav-item-btn').forEach((btn) => {
    const matchView = btn.dataset.view === viewName;
    const matchTab = !btn.dataset.tab || !mobileTab || btn.dataset.tab === mobileTab;
    btn.classList.toggle('active', matchView && matchTab);
  });

  document.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
    const isMore = viewName === 'more' || viewName === 'verify' || viewName === 'settings' || viewName === 'history';
    if (btn.dataset.tab === 'more') {
      btn.classList.toggle('active', isMore);
    } else {
      btn.classList.toggle('active', viewName === 'overview' && btn.dataset.tab === state.mobileTab);
    }
  });

  if (scrollTargetId && window.innerWidth > 960) {
    const target = $(scrollTargetId);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } else {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function syncFilterInputsFromState() {
  const f = state.filters;
  // Desktop inline selects
  if ($('filter-search-input')) $('filter-search-input').value = f.query;
  if ($('filter-status')) $('filter-status').value = f.status;
  if ($('filter-type')) $('filter-type').value = f.type;
  if ($('filter-time')) $('filter-time').value = f.time;
  if ($('filter-size')) $('filter-size').value = f.size;

  // Mobile drawer selects (shared state)
  if ($('drawer-filter-status')) $('drawer-filter-status').value = f.status;
  if ($('drawer-filter-type')) $('drawer-filter-type').value = f.type;
  if ($('drawer-filter-time')) $('drawer-filter-time').value = f.time;
  if ($('drawer-filter-size')) $('drawer-filter-size').value = f.size;
}

function resetAllFilters() {
  state.filters = sanitizeFilterSnapshot({});
  syncFilterInputsFromState();
  renderAll();
}

function jumpToMessageListWithFilters(patch, { replace = false } = {}) {
  state.filters = replace
    ? sanitizeFilterSnapshot(patch)
    : sanitizeFilterSnapshot({ ...state.filters, ...patch });
  syncFilterInputsFromState();
  switchView('overview', 'cleanup', 'section-messages');
  renderAll();
}

function renderSyncProgress(info = {}) {
  const banner = $('sync-progress-banner');
  if (!banner) return;

  const isWaiting = Boolean(info.isWaiting || info.phase === 'backoff' || info.phase === 'throttling');
  banner.classList.toggle('banner-warn', isWaiting);
  banner.classList.toggle('banner-info', !isWaiting);

  const stageBadge = $('sync-stage-badge');
  if (stageBadge) {
    stageBadge.textContent = isWaiting
      ? info.waitType === 'backoff'
        ? `溫和退避 (${info.attempt || 1}/${info.maxRetries || APP_CONFIG.SYNC_MAX_RETRIES})`
        : '配額平穩等候'
      : info.stageLabel || '同步中';
    stageBadge.className = isWaiting ? 'tag warn' : 'tag accent';
  }

  const countText = $('sync-count-text');
  if (countText) {
    const fetched = Number(info.fetched || 0);
    const total = Number(info.total || 0);
    if (total > 0) {
      countText.textContent = `已抓 ${fetched.toLocaleString()} / ${total.toLocaleString()} 封`;
    } else if (fetched > 0) {
      countText.textContent = `已處理 ${fetched.toLocaleString()} 筆`;
    } else {
      countText.textContent = '準備中…';
    }
  }

  const pct = Math.max(0, Math.min(100, Math.round(Number(info.percent ?? 0))));
  if ($('sync-percent-text')) $('sync-percent-text').textContent = `${pct}%`;
  if ($('sync-progress-track')) $('sync-progress-track').setAttribute('aria-valuenow', String(pct));

  const fill = $('sync-progress-fill');
  if (fill) {
    fill.style.width = `${Math.max(2, pct)}%`;
    fill.classList.toggle('waiting', isWaiting);
  }

  if ($('sync-progress-msg') && info.message) {
    $('sync-progress-msg').textContent = info.message;
  }

  const quotaEl = $('sync-quota-text');
  if (quotaEl) {
    const used = Number(info.usedUnitsInWindow || 0);
    const max = Number(info.maxUnitsPerMinute || APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE);
    const qPct = info.quotaPercent != null ? info.quotaPercent : Math.min(100, Math.round((used / Math.max(1, max)) * 100));
    const speed = info.estimatedMessagesPerMin ? ` · 約 ${info.estimatedMessagesPerMin} 封/分鐘` : '';
    quotaEl.textContent = `節流配額：${qPct}%（${used.toLocaleString()} / ${max.toLocaleString()} units）${speed}`;
  }

  const resumeNote = $('sync-resume-note');
  if (resumeNote) {
    resumeNote.textContent = info.resumed
      ? '✓ 已從上次斷點續抓，不重頭扣配額'
      : '已自動分批存檔，中斷可續抓';
  }
}

function renderResumeBanner(activeMeta) {
  const banner = $('resume-checkpoint-banner');
  if (!banner) return;

  const cp = !state.isMockMode && !state.isSyncing ? activeMeta.syncCheckpoint : null;
  if (!cp) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  const completed = Array.isArray(cp.completedIds) ? cp.completedIds.length : 0;
  const total = cp.mode === 'incremental'
    ? (Array.isArray(cp.addedIds) ? cp.addedIds.length : 0)
    : (Array.isArray(cp.collectedIds) ? cp.collectedIds.length : 0);

  $('resume-checkpoint-title').textContent =
    total > 0
      ? `上次同步尚未完成（已保留 ${completed.toLocaleString()} / ${total.toLocaleString()} 封進度）`
      : '上次同步尚未完成（已保留清單分頁進度）';
}

function renderM3UpgradeBanner(activeMeta) {
  const banner = $('m3-upgrade-banner');
  if (!banner) return;
  const tokenState = getTokenState();
  const hasSavedRealSync = !state.isMockMode && Boolean(activeMeta.lastSyncAt);
  const alreadyHasModify = tokenState.hasModify || scopeIncludesModify(activeMeta.lastGrantedScope);
  banner.hidden = state.m3BannerDismissed || !hasSavedRealSync || alreadyHasModify;
}

function renderStatusHeader(activeMeta) {
  const online = navigator.onLine;
  const tokenState = getTokenState();

  const statusDot = $('status-dot');
  const statusText = $('cache-status-text');
  const offlineBanner = $('offline-banner');
  const mockPill = $('mock-mode-pill');
  const mockBtn = $('btn-toggle-mock');
  const authDot = $('auth-dot');
  const accountEmailText = $('account-email-text');
  const mobileSyncTime = $('mobile-sync-time');
  const syncLabel = $('btn-sync-label');

  if (mockPill) mockPill.hidden = !state.isMockMode;
  if (mockBtn) mockBtn.textContent = state.isMockMode ? '結束模擬' : '模擬預覽';
  if (syncLabel) {
    syncLabel.textContent = state.isSyncing
      ? '同步中…'
      : !state.isMockMode && activeMeta.syncCheckpoint
        ? '繼續同步'
        : '立即同步';
  }

  if (state.isSyncing) {
    statusDot.className = 'status-dot syncing';
    statusText.textContent = '平穩同步中…';
  } else if (!online) {
    statusDot.className = 'status-dot offline';
    statusText.textContent = activeMeta.lastSyncAt
      ? `離線 · 上次更新 ${formatDateTime(activeMeta.lastSyncAt)}`
      : '離線模式（尚無暫存）';
  } else if (state.isMockMode) {
    statusDot.className = 'status-dot online';
    statusText.textContent = '模擬資料預覽中';
  } else if (activeMeta.syncCheckpoint) {
    statusDot.className = 'status-dot offline';
    statusText.textContent = '尚有未完成進度可續抓';
  } else if (activeMeta.lastSyncAt) {
    statusDot.className = 'status-dot online';
    statusText.textContent = `上次更新 ${formatDateTime(activeMeta.lastSyncAt)}`;
  } else {
    statusDot.className = 'status-dot';
    statusText.textContent = '尚未同步';
  }

  if (offlineBanner) {
    offlineBanner.hidden = online;
    if (!online) {
      $('offline-banner-title').textContent = activeMeta.lastSyncAt
        ? `離線模式 · 上次更新 ${formatDateTime(activeMeta.lastSyncAt)}`
        : '目前處於離線模式';
    }
  }

  if (mobileSyncTime) {
    mobileSyncTime.textContent = state.isMockMode
      ? '模擬資料'
      : activeMeta.lastSyncAt
        ? `更新於 ${formatDateTime(activeMeta.lastSyncAt).slice(5)}`
        : '尚未同步';
  }

  if (tokenState.isValid && activeMeta.profile?.emailAddress && !state.isMockMode) {
    authDot.className = 'status-dot online';
    accountEmailText.textContent = activeMeta.profile.emailAddress;
  } else if (state.isMockMode) {
    authDot.className = 'status-dot online';
    accountEmailText.textContent = '模擬帳號';
  } else if (activeMeta.profile?.emailAddress) {
    authDot.className = 'status-dot offline';
    accountEmailText.textContent = activeMeta.profile.emailAddress;
  } else {
    authDot.className = 'status-dot';
    accountEmailText.textContent = '一鍵登入';
  }
}

function renderSavedFilters() {
  const buildHtml = (list) => {
    if (!list || list.length === 0) {
      return '<span class="card-subtitle" style="margin: 0;">尚未儲存常用篩選</span>';
    }
    return list
      .map(
        (item) => `
        <span class="saved-filter-pill">
          <button class="saved-filter-apply" type="button" data-apply-saved-filter="${escapeHtml(item.id)}">${escapeHtml(item.name)}</button>
          <button class="saved-filter-del" type="button" data-delete-saved-filter="${escapeHtml(item.id)}" aria-label="刪除常用篩選 ${escapeHtml(item.name)}">×</button>
        </span>
      `
      )
      .join('');
  };

  const html = buildHtml(state.savedFilters);
  if ($('saved-filters-list')) $('saved-filters-list').innerHTML = html;
  if ($('drawer-saved-filters-list')) $('drawer-saved-filters-list').innerHTML = html;
}

function renderTreemap(messages, stats) {
  $('panel-total-size-badge').textContent = `總計 ${formatBytes(stats.totalBytes)}`;
  const stage = $('treemap-stage');
  const groups = buildTreemapGroups(messages, state.treemapMode);

  document.querySelectorAll('[data-treemap-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.treemapMode === state.treemapMode);
  });

  if (groups.length === 0) {
    stage.style.gridTemplateColumns = '1fr';
    stage.innerHTML = '<div class="card-subtitle">尚未同步資料，請登入同步或開啟模擬預覽。</div>';
  } else {
    const col1 = [groups[0]].filter(Boolean);
    const col2 = [groups[1], groups[2]].filter(Boolean);
    const col3 = groups.slice(3, 6);
    const cols = [col1, col2, col3].filter((c) => c.length > 0);

    const colWeights = cols.map((c) => Math.min(44, Math.max(28, c.reduce((s, item) => s + item.pct, 0))));
    stage.style.gridTemplateColumns = window.innerWidth <= 960
      ? '1fr'
      : colWeights.map((w) => `minmax(0, ${w}fr)`).join(' ');

    stage.innerHTML = cols
      .map((col) => {
        const blocks = col
          .map((item) => {
            const flexVal = Math.max(22, item.pct);
            return `
              <button
                class="tm-block ${item.toneClass}"
                type="button"
                style="flex: ${flexVal};"
                data-tm-type="${escapeHtml(item.filterType)}"
                data-tm-value="${escapeHtml(item.filterValue)}"
                data-tm-label="${escapeHtml(item.label)}"
              >
                <div class="tm-top">
                  <span class="tm-name">${escapeHtml(item.label)}</span>
                  <span class="tm-pct tabular">${item.pct}%</span>
                </div>
                <div class="tm-bottom">
                  <div class="tm-size tabular">${formatBytes(item.bytes)}</div>
                  <div class="tm-sub tabular">${item.count.toLocaleString()} 封</div>
                </div>
              </button>
            `;
          })
          .join('');
        return `<div class="treemap-col">${blocks}</div>`;
      })
      .join('');
  }

  const catGrid = $('category-equal-grid');
  if (stats.categories.length === 0) {
    catGrid.innerHTML = '<div class="card-subtitle">尚無分類統計。</div>';
  } else {
    catGrid.innerHTML = stats.categories
      .map((c) => {
        const isActive = state.filters.type === c.key;
        return `
          <button
            class="cat-grid-card ${isActive ? 'active' : ''}"
            type="button"
            data-cat-filter="${escapeHtml(c.key)}"
          >
            <span class="cat-grid-name">${escapeHtml(c.label)}</span>
            <span class="cat-grid-meta tabular">${c.count.toLocaleString()} 封 · ${formatBytes(c.bytes)}</span>
          </button>
        `;
      })
      .join('');
  }
}

function renderRiskLists(stats) {
  const rd = stats.riskDetails;
  $('panel-risk-alert-badge').textContent = `${rd.totalAlerts} 警示`;
  const stack = $('risk-group-stack');

  const renderMessageItems = (items, emptyText, riskKind) => {
    if (items.length === 0) {
      return `<div class="card-subtitle">${emptyText}</div>`;
    }
    return `
      <div class="risk-item-list">
        ${items
          .map(
            (item) => `
          <button class="risk-item-btn" type="button" data-risk-filter="${escapeHtml(riskKind)}">
            <div class="risk-item-main">
              <div class="risk-item-subject">${escapeHtml(item.subject)}</div>
              <div class="risk-item-reason">${escapeHtml(item.senderName)} · ${escapeHtml(item.reason)}</div>
            </div>
            <div class="risk-item-right tabular">${formatBytes(item.sizeEstimate)}</div>
          </button>
        `
          )
          .join('')}
      </div>
    `;
  };

  const promoRows =
    rd.promotions.senders.length === 0
      ? '<div class="card-subtitle">目前沒有偵測到促銷寄件者。</div>'
      : `
      <div class="risk-item-list">
        ${rd.promotions.senders
          .map(
            (s, idx) => `
          <button
            class="risk-item-btn"
            type="button"
            data-promo-sender="${escapeHtml(s.email)}"
            data-promo-label="${escapeHtml(s.name)}"
          >
            <div class="risk-item-main">
              <div class="risk-item-subject">#${idx + 1} ${escapeHtml(s.name)}</div>
              <div class="risk-item-reason">${escapeHtml(s.reason)}</div>
            </div>
            <div class="risk-item-right tabular">${s.count} 封 · ${formatBytes(s.bytes)}</div>
          </button>
        `
          )
          .join('')}
      </div>
    `;

  stack.innerHTML = `
    <div class="risk-group-box danger">
      <div class="risk-group-head">
        <div>
          <div class="risk-group-title">疑似釣魚／驗證異常</div>
          <div class="risk-group-stat tabular">${rd.phishing.count} 封 · ${formatBytes(rd.phishing.bytes)}</div>
        </div>
        <button class="btn btn-sm" type="button" data-risk-filter="phishing">看清單</button>
      </div>
      ${renderMessageItems(rd.phishing.items, '未發現疑似釣魚或寄件驗證失敗的信件。', 'phishing')}
    </div>

    <div class="risk-group-box warn">
      <div class="risk-group-head">
        <div>
          <div class="risk-group-title">含可疑附件</div>
          <div class="risk-group-stat tabular">${rd.suspiciousAttachments.count} 封 · ${formatBytes(rd.suspiciousAttachments.bytes)}</div>
        </div>
        <button class="btn btn-sm" type="button" data-risk-filter="suspicious_attachment">看清單</button>
      </div>
      ${renderMessageItems(rd.suspiciousAttachments.items, '未發現含壓縮檔、網頁檔或執行檔的可疑附件。', 'suspicious_attachment')}
    </div>

    <div class="risk-group-box info">
      <div class="risk-group-head">
        <div>
          <div class="risk-group-title">促銷寄件者排行</div>
          <div class="risk-group-stat tabular">共 ${rd.promotions.count} 封 · ${formatBytes(rd.promotions.bytes)}</div>
        </div>
        <button class="btn btn-sm" type="button" data-risk-filter="promotion">看全部促銷</button>
      </div>
      ${promoRows}
    </div>
  `;
}

function renderDormantYearChart(stats) {
  $('timeline-dormant-badge').textContent = `超過 1 年：${stats.dormantCount.toLocaleString()} 封 · ${formatBytes(stats.dormantBytes)}`;
  const chart = $('timeline-chart');

  if (!stats.yearChart || stats.yearChart.length === 0) {
    chart.innerHTML = '<div class="card-subtitle">尚未同步資料。</div>';
    return;
  }

  chart.innerHTML = stats.yearChart
    .map((y) => {
      const isActive = state.filters.year === y.year;
      return `
        <button
          class="timeline-col-btn ${isActive ? 'active' : ''}"
          type="button"
          data-year-filter="${y.year}"
          aria-pressed="${isActive}"
        >
          <span class="timeline-size tabular">${formatBytes(y.bytes)}</span>
          <div class="timeline-bar-wrap">
            <div class="timeline-bar ${y.ageTier}" style="height: ${y.heightPct}%;"></div>
          </div>
          <span class="timeline-year tabular">${y.year}</span>
          <span class="timeline-count tabular">${y.count.toLocaleString()} 封</span>
        </button>
      `;
    })
    .join('');
}

function buildSubjectLinkHtml(m, accountEmail) {
  const isMobile = detectMobilePlatform();
  const linkInfo = buildGmailOriginalLink(m, accountEmail, {
    isMock: state.isMockMode,
    isMobile,
  });
  const unreadClass = m.isUnread ? 'unread' : '';
  if (linkInfo.ok) {
    return `
      <a
        class="msg-subject-link msg-subject ${unreadClass}"
        href="${escapeHtml(linkInfo.url)}"
        target="_blank"
        rel="noopener noreferrer"
        data-open-original="${escapeHtml(m.id)}"
        title="在新分頁開啟 Gmail 原信（帳號：${escapeHtml(accountEmail)}）"
      >
        <span>${escapeHtml(m.subject)}</span>
        <span class="msg-ext-icon" aria-hidden="true">↗</span>
      </a>
    `;
  }
  return `
    <a
      class="msg-subject-link msg-subject ${unreadClass}"
      href="#open-original"
      data-open-original-invalid="${escapeHtml(linkInfo.reason)}"
      title="${escapeHtml(linkInfo.reason)}"
    >
      <span>${escapeHtml(m.subject)}</span>
      <span class="msg-ext-icon" aria-hidden="true">↗</span>
    </a>
  `;
}

function renderFilteredMessageList(messages, meta) {
  const { filtered, totalCount, totalBytes, activeChips } = filterMessages(messages, state.filters);
  const accountEmail = meta.profile?.emailAddress || '';

  $('msg-list-count-badge').textContent = `符合 ${totalCount.toLocaleString()} 封，共 ${formatBytes(totalBytes)}`;
  if ($('mobile-filter-badge')) {
    $('mobile-filter-badge').textContent = activeChips.length > 0 ? `(${activeChips.length})` : '';
  }
  if ($('btn-drawer-apply')) {
    $('btn-drawer-apply').textContent = `套用（符合 ${totalCount.toLocaleString()} 封）`;
  }

  // Active Filter Chips
  const chipsRow = $('active-filter-chips');
  if (activeChips.length === 0) {
    chipsRow.hidden = true;
    chipsRow.innerHTML = '';
  } else {
    chipsRow.hidden = false;
    chipsRow.innerHTML = activeChips
      .map(
        (c) => `
        <span class="active-filter-chip">
          <span>${escapeHtml(c.label)}</span>
          <button type="button" data-remove-chip="${escapeHtml(c.key)}" aria-label="移除 ${escapeHtml(c.label)}">×</button>
        </span>
      `
      )
      .join('');
  }

  const allMatchedSelected =
    filtered.length > 0 && filtered.every((m) => state.selectedIds.has(m.id));
  const matchedSelectedCount = filtered.filter((m) => state.selectedIds.has(m.id)).length;

  if ($('btn-select-all-matched')) {
    $('btn-select-all-matched').textContent = allMatchedSelected ? '取消全選結果' : `全選符合結果（${totalCount}）`;
  }
  if ($('chk-table-header-all')) {
    $('chk-table-header-all').checked = allMatchedSelected;
  }
  if ($('chk-sticky-select-all')) {
    $('chk-sticky-select-all').checked = allMatchedSelected;
    $('chk-sticky-select-all').indeterminate = !allMatchedSelected && matchedSelectedCount > 0;
  }
  if ($('sticky-select-all-label')) {
    $('sticky-select-all-label').textContent = allMatchedSelected
      ? `取消全選（${totalCount}）`
      : `全選符合結果（${totalCount}）`;
  }
  if ($('sticky-selected-count')) {
    $('sticky-selected-count').textContent = `已選 ${state.selectedIds.size.toLocaleString()} 封`;
  }
  if ($('btn-sticky-clear-selection')) {
    $('btn-sticky-clear-selection').hidden = state.selectedIds.size === 0 || allMatchedSelected;
  }

  const previewItems = filtered.slice(0, 60);
  const tbody = $('msg-table-body');
  const mobileList = $('msg-mobile-list');

  if (previewItems.length === 0) {
    const emptyMsg = messages.length === 0 ? '尚未同步信件資料。' : '沒有符合目前篩選條件的信件，請調整或清除條件。';
    tbody.innerHTML = `<tr><td colspan="6" class="card-subtitle">${emptyMsg}</td></tr>`;
    mobileList.innerHTML = `<div class="card-subtitle">${emptyMsg}</div>`;
  } else {
    const buildStatusTags = (m) => {
      const tags = [];
      if (m.isUnread) tags.push('<span class="tag accent">未讀</span>');
      if (m.isStarred) tags.push('<span class="tag warn">★ 星號</span>');
      if (!m.labelIds?.includes('INBOX')) tags.push('<span class="tag">已封存</span>');
      if (m.riskLevel === 'phishing') tags.push('<span class="tag danger">疑似釣魚</span>');
      else if (m.riskLevel === 'suspicious_attachment') tags.push('<span class="tag warn">可疑附件</span>');
      else if (m.category === 'promotions') tags.push('<span class="tag">促銷</span>');
      else tags.push(`<span class="tag">${escapeHtml(CATEGORY_LABELS[m.category] || '一般')}</span>`);
      if (m.hasAttachment) tags.push(`<span class="tag">📎 ${m.attachmentCount}</span>`);
      return tags.join(' ');
    };

    tbody.innerHTML = previewItems
      .map((m) => {
        const checked = state.selectedIds.has(m.id) ? 'checked' : '';
        return `
          <tr>
            <td><input class="msg-checkbox" type="checkbox" data-msg-select="${escapeHtml(m.id)}" ${checked} aria-label="選取信件" /></td>
            <td>
              <div style="font-weight: 600;">${escapeHtml(m.senderName)}</div>
              <div style="font-size: 12px; color: var(--text-muted);">${escapeHtml(m.senderEmail)}</div>
            </td>
            <td>
              ${buildSubjectLinkHtml(m, accountEmail)}
              <div class="msg-snippet">${escapeHtml(m.snippet)}</div>
            </td>
            <td><div style="display: flex; gap: 5px; flex-wrap: wrap;">${buildStatusTags(m)}</div></td>
            <td class="tabular" style="white-space: nowrap;">${formatDateTime(m.dateIso).slice(0, 10)}</td>
            <td class="tabular" style="white-space: nowrap; font-weight: 600;">${formatBytes(m.sizeEstimate)}</td>
          </tr>
        `;
      })
      .join('');

    mobileList.innerHTML = previewItems
      .map((m) => {
        const checked = state.selectedIds.has(m.id) ? 'checked' : '';
        return `
          <article class="msg-mobile-item">
            <div class="msg-mobile-line1-row">
              <input class="msg-checkbox" type="checkbox" data-msg-select="${escapeHtml(m.id)}" ${checked} aria-label="選取信件" style="margin-top: 2px;" />
              <div class="msg-mobile-line1" style="min-width: 0; flex: 1;">${buildSubjectLinkHtml(m, accountEmail)}</div>
            </div>
            <div class="msg-mobile-line2">
              <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(m.senderName)}</span>
              <strong class="tabular" style="flex-shrink: 0;">${formatBytes(m.sizeEstimate)}</strong>
            </div>
            <div class="msg-mobile-line3">
              <span style="display: inline-flex; gap: 5px; flex-wrap: wrap;">${buildStatusTags(m)}</span>
              <span class="tabular">${formatDateTime(m.dateIso).slice(0, 10)}</span>
            </div>
          </article>
        `;
      })
      .join('');
  }

  const selectedMessages = messages.filter((m) => state.selectedIds.has(m.id));
  const selBar = $('selection-summary-bar');
  if (selectedMessages.length === 0) {
    selBar.hidden = true;
  } else {
    selBar.hidden = false;
    const selBytes = selectedMessages.reduce((s, m) => s + Math.max(0, Number(m.sizeEstimate || 0)), 0);
    $('selection-summary-text').textContent = `已選取 ${selectedMessages.length.toLocaleString()} 封信件 · 合計 ${formatBytes(selBytes)}`;
    $('selection-action-note').textContent = state.isMockMode
      ? '模擬預覽模式：可安全測試安全閘門確認與一鍵復原，不會觸碰任何真實信件。'
      : '任何整理前都會先開安全閘門列清單確認，只進垃圾桶不永久刪除，並支援一鍵復原。';
  }
}

function renderHistoryView(history) {
  $('nav-pill-history').textContent = `${history.length} 筆`;
  const container = $('history-list');
  if (!container) return;

  if (!history || history.length === 0) {
    container.innerHTML =
      '<p class="card-subtitle">尚無整理紀錄。於信件清單勾選信件並透過安全閘門確認後，紀錄會顯示於此。</p>';
    return;
  }

  container.innerHTML = history
    .map((entry) => {
      const sendersText = (entry.topSenders || [])
        .map((s) => `${s.name} (${s.count})`)
        .join('、');
      const simTag = entry.isSimulation ? '<span class="tag warn">模擬演練</span>' : '';
      const labelTag = entry.labelName ? `<span class="tag accent">標籤：${escapeHtml(entry.labelName)}</span>` : '';
      const statusBtn = entry.undone
        ? `<span class="tag safe">✓ 已復原（${formatDateTime(entry.undoneAt)}）</span>`
        : `<button class="btn btn-primary btn-sm" type="button" data-undo-history="${escapeHtml(entry.id)}">一鍵復原</button>`;

      return `
        <article class="history-card ${entry.undone ? 'undone' : ''}">
          <div>
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <strong>${escapeHtml(entry.actionTitle)}</strong>
              <span class="tag tabular">${entry.count} 封 · ${formatBytes(entry.totalBytes)}</span>
              ${labelTag}
              ${simTag}
            </div>
            <div class="history-meta">
              執行時間：${formatDateTime(entry.createdAt)}${sendersText ? ` · 主要寄件者：${escapeHtml(sendersText)}` : ''}
            </div>
          </div>
          <div>${statusBtn}</div>
        </article>
      `;
    })
    .join('');
}

function renderOverview(messages, meta) {
  const stats = analyzeMessages(messages);
  $('overview-empty-banner').hidden = messages.length > 0;

  $('nav-pill-storage').textContent = formatBytes(stats.totalBytes);
  $('nav-pill-risk').textContent = `${stats.riskSummary.totalAlerts} 警示`;
  $('nav-pill-dormant').textContent = `${stats.dormantCount.toLocaleString()} 封`;
  $('nav-pill-total').textContent = `${stats.totalCount.toLocaleString()} 封`;

  $('kpi-unread').innerHTML = `${stats.unreadCount.toLocaleString()} <span class="unit">封</span>`;
  $('kpi-unread-sub').textContent = `佔已掃描 ${stats.unreadRatio}%`;

  if (stats.largestSender) {
    $('kpi-top-sender-size').textContent = formatBytes(stats.largestSender.bytes);
    $('kpi-top-sender-name').textContent = `${stats.largestSender.name}（${stats.largestSender.count} 封）`;
  } else {
    $('kpi-top-sender-size').textContent = '0 B';
    $('kpi-top-sender-name').textContent = '尚未同步資料';
  }

  $('kpi-attach-size').textContent = formatBytes(stats.attachmentTotalBytes);
  $('kpi-attach-count').textContent = `${stats.attachmentMsgCount.toLocaleString()} 封含附件信件`;

  $('kpi-dormant-count').innerHTML = `${stats.dormantCount.toLocaleString()} <span class="unit">封</span>`;
  $('kpi-dormant-sub').textContent = `超過 1 年 · ${formatBytes(stats.dormantBytes)}`;

  renderTreemap(messages, stats);
  renderRiskLists(stats);
  renderDormantYearChart(stats);
  renderSavedFilters();
  renderFilteredMessageList(messages, meta);
}

function renderVerifyAndSettings(messages, labels, meta, history) {
  const stats = analyzeMessages(messages);
  const tokenState = getTokenState();

  $('verify-cached-count').textContent = stats.totalCount.toLocaleString();
  $('verify-cached-bytes').textContent = formatBytes(stats.totalBytes);
  $('verify-history-id').textContent = meta.historyId || '—';

  const modeTag = $('verify-sync-mode-tag');
  if (meta.syncCheckpoint && !state.isMockMode) {
    modeTag.textContent = '待續抓';
    modeTag.className = 'tag warn';
  } else if (meta.lastSyncType === 'incremental') {
    modeTag.textContent = '增量同步';
    modeTag.className = 'tag safe';
  } else if (meta.lastSyncType === 'full') {
    modeTag.textContent = '全量掃描';
    modeTag.className = 'tag accent';
  } else if (meta.lastSyncType === 'mock') {
    modeTag.textContent = '模擬資料';
    modeTag.className = 'tag warn';
  } else {
    modeTag.textContent = '未同步';
    modeTag.className = 'tag';
  }

  $('diag-email').textContent = meta.profile?.emailAddress || '尚未登入';
  $('diag-official-messages').textContent =
    meta.profile?.messagesTotal != null ? `${Number(meta.profile.messagesTotal).toLocaleString()} 封` : '—';
  $('diag-official-threads').textContent =
    meta.profile?.threadsTotal != null ? `${Number(meta.profile.threadsTotal).toLocaleString()} 串` : '—';
  $('diag-label-count').textContent = labels.length ? `${labels.length} 個標籤` : '—';
  $('diag-granted-scope').textContent = meta.lastGrantedScope || (state.isMockMode ? '模擬模式（未連線）' : '尚未授權');

  $('diag-online-badge').textContent = navigator.onLine ? '線上' : '離線';
  $('diag-online-badge').className = navigator.onLine ? 'tag safe' : 'tag warn';

  $('diag-last-sync-at').textContent = formatDateTime(meta.lastSyncAt);
  $('diag-sync-duration').textContent =
    meta.lastSyncDurationMs != null ? `${(meta.lastSyncDurationMs / 1000).toFixed(2)} 秒` : '—';

  $('diag-token-state').textContent = tokenState.isValid
    ? `有效（剩餘約 ${Math.ceil(tokenState.remainingMs / 60000)} 分鐘）`
    : '尚未登入或已過期（僅存記憶體）';

  const audit = meta.tokenAudit;
  $('diag-token-audit').textContent = audit
    ? `${audit.signInCount || 0} 次登入 · ${audit.renewalCount || 0} 次續期`
    : '0 次登入 · 0 次續期';

  if (meta.lastDeltaSummary) {
    const d = meta.lastDeltaSummary;
    $('diag-delta-summary').textContent = `新增 ${d.addedCount} · 移除快取 ${d.removedFromCacheCount} · 標籤異動 ${d.labelUpdatedCount}`;
  } else if (meta.lastFallbackReason) {
    $('diag-delta-summary').textContent = meta.lastFallbackReason;
  } else if (meta.lastQuotaUnitsUsed != null) {
    $('diag-delta-summary').textContent = `上次同步約消耗 ${Number(meta.lastQuotaUnitsUsed).toLocaleString()} quota units`;
  } else {
    $('diag-delta-summary').textContent = '—';
  }

  // Settings view (including local cache size)
  $('input-default-client-id').value = APP_CONFIG.DEFAULT_CLIENT_ID;
  $('input-override-client-id').value = getClientIdOverride();
  $('settings-permission-status').textContent = tokenState.hasModify
    ? '已授權整理等級（gmail.modify，永不寄信／永不永久刪除）'
    : tokenState.isValid
      ? '唯讀模式（gmail.readonly）'
      : '唯讀（尚未授權）';
  $('settings-cache-count').textContent = `${state.messages.length.toLocaleString()} 封（IndexedDB）`;

  const estimatedBytes = estimateCacheBytes(state.messages, state.labels, state.meta, state.history);
  $('settings-cache-size').textContent =
    state.messages.length > 0
      ? `約 ${formatBytes(estimatedBytes)}（IndexedDB 本機暫存）`
      : '0 B（尚無本機暫存）';
}

function renderAll() {
  const { messages, labels, meta, history } = getActiveData();
  renderStatusHeader(meta);
  renderResumeBanner(meta);
  renderM3UpgradeBanner(meta);
  renderOverview(messages, meta);
  renderHistoryView(history);
  renderVerifyAndSettings(messages, labels, meta, history);
}

async function reloadCachedFromDb() {
  try {
    const [messages, labels, meta, history] = await Promise.all([
      getAllMessages(),
      getAllLabels(),
      getAllMeta(),
      getAllHistory(),
    ]);
    state.messages = messages;
    state.labels = labels;
    state.meta = meta;
    state.history = history;
  } catch {
    // Ignore IndexedDB unavailability
  }
}

async function handleSync({ forceFull = false } = {}) {
  if (state.isSyncing) return;
  if (!navigator.onLine) {
    showToast('目前處於離線狀態，請恢復網路連線後再同步。', 'warn');
    return;
  }

  state.isSyncing = true;
  state.isMockMode = false;
  $('sync-progress-banner').hidden = false;
  $('resume-checkpoint-banner').hidden = true;
  $('btn-sync-now').disabled = true;
  renderSyncProgress({
    phase: 'auth',
    stageLabel: '確認授權',
    fetched: 0,
    total: 0,
    percent: 1,
    quotaPercent: 0,
    message: '正在確認 Google 授權…',
  });
  renderStatusHeader(state.meta);

  try {
    const result = await runGmailSync({
      forceFull,
      onProgress: (info) => {
        renderSyncProgress(info);
      },
    });

    state.messages = result.messages;
    state.labels = result.labels;
    state.meta = result.meta;

    const modeText = result.meta.lastSyncType === 'incremental' ? '增量同步' : '全量掃描';
    showToast(`${modeText}完成！已快取 ${result.messages.length.toLocaleString()} 封信件中繼資料。`, 'safe');
  } catch (err) {
    await reloadCachedFromDb();
    const hasCheckpoint = Boolean(state.meta.syncCheckpoint);
    const baseMsg = err?.message || '同步暫時中斷，請稍後再試。';
    showToast(
      hasCheckpoint
        ? `${baseMsg}（已保留已抓進度，稍後點「繼續同步」會直接續抓）`
        : baseMsg,
      'danger'
    );
  } finally {
    state.isSyncing = false;
    $('sync-progress-banner').hidden = true;
    $('btn-sync-now').disabled = false;
    renderAll();
  }
}

async function handleUpgradeModify() {
  try {
    await requestModifyUpgrade();
    await reloadCachedFromDb();
    state.m3BannerDismissed = true;
    renderAll();
    showToast('已啟用 M3 整理權限（gmail.modify）！寫入前皆經安全閘門確認並支援一鍵復原。', 'safe');
  } catch (err) {
    showToast(err?.message || '未升級整理權限，唯讀功能仍可照常使用。', 'warn');
  }
}

function openSafetyGate(actionType) {
  const { messages, labels } = getActiveData();
  const selectedMessages = messages.filter((m) => state.selectedIds.has(m.id));
  if (selectedMessages.length === 0) {
    showToast('請先勾選至少 1 封信件。', 'warn');
    return;
  }

  state.pendingGate = { actionType, messages: selectedMessages };

  const labelWrap = $('gate-label-wrap');
  const labelSelect = $('gate-label-select');
  let selectedLabelId = '';
  let selectedLabelName = '';

  if (actionType === M3_ACTION_TYPES.ADD_LABEL) {
    const userLabels = (labels || []).filter((l) => l.type === 'user');
    const availableLabels =
      userLabels.length > 0
        ? userLabels
        : [
            { id: 'STARRED', name: '已加星號 (STARRED)' },
            { id: 'IMPORTANT', name: '重要 (IMPORTANT)' },
          ];

    labelSelect.innerHTML = availableLabels
      .map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`)
      .join('');
    selectedLabelId = availableLabels[0].id;
    selectedLabelName = availableLabels[0].name;
    labelWrap.hidden = false;
  } else {
    labelWrap.hidden = true;
  }

  renderSafetyGateBody(actionType, selectedMessages, selectedLabelId, selectedLabelName);
  $('safety-gate-modal').hidden = false;
}

function renderSafetyGateBody(actionType, selectedMessages, labelId = '', labelName = '') {
  const summary = buildSafetyGateSummary(actionType, selectedMessages, { labelId, labelName });
  $('gate-modal-title').textContent = `安全閘門：${summary.actionTitle}`;
  $('gate-modal-subtitle').textContent = state.isMockMode
    ? '目前為模擬資料演練，確認後只更新畫面與模擬紀錄，不觸碰真實 Gmail。'
    : '確認清單後才會透過 gmail.modify 執行，只進垃圾桶絕不永久刪除，並可一鍵復原。';

  const sendersStr = summary.topSenders.map((s) => `${s.name}（${s.count} 封）`).join('、') || '—';
  const box = $('gate-summary-box');
  box.className = `gate-summary-box ${actionType === M3_ACTION_TYPES.TRASH ? 'danger' : ''}`;
  box.innerHTML = `
    <div><strong>影響範圍：</strong>${escapeHtml(summary.scopeDescription)}</div>
    <div class="gate-stats-grid">
      <div class="gate-stat-pill"><strong>預計影響封數：</strong><span class="tabular">${summary.count.toLocaleString()} 封</span></div>
      <div class="gate-stat-pill"><strong>合計空間大小：</strong><span class="tabular">${summary.totalSizeFormatted}</span></div>
    </div>
    <div><strong>主要寄件者：</strong>${escapeHtml(sendersStr)}</div>
    <div style="margin-top: 4px; font-size: 12.5px; color: var(--text-secondary);">✓ ${escapeHtml(summary.undoDescription)}</div>
  `;

  $('gate-file-list').innerHTML = summary.items
    .slice(0, 40)
    .map(
      (item) => `
      <li class="gate-file-item">
        <span class="gate-file-title">${escapeHtml(item.subject)}</span>
        <span class="tabular" style="flex-shrink: 0; color: var(--text-secondary);">${escapeHtml(item.senderName)} · ${formatBytes(item.sizeEstimate)}</span>
      </li>
    `
    )
    .join('');

  $('btn-gate-confirm').textContent = state.isMockMode
    ? `確認模擬執行（${summary.count} 封）`
    : `確認執行（${summary.count} 封）`;
}

async function confirmSafetyGateExecution() {
  if (!state.pendingGate || state.isActing) return;
  const { actionType, messages } = state.pendingGate;
  const labelSelect = $('gate-label-select');
  const labelId = actionType === M3_ACTION_TYPES.ADD_LABEL ? labelSelect?.value || '' : '';
  const labelName =
    actionType === M3_ACTION_TYPES.ADD_LABEL
      ? labelSelect?.options?.[labelSelect.selectedIndex]?.text || labelId
      : '';

  state.isActing = true;
  $('btn-gate-confirm').disabled = true;

  try {
    let apiPost = null;
    if (!state.isMockMode) {
      const { accessToken } = await ensureAccessToken({ requireModify: true });
      apiPost = (path, body) => gmailPostJson(path, body, accessToken);
    }

    const entry = await executeBatchActionCore({
      actionType,
      messages,
      labelId,
      labelName,
      apiPost,
      isSimulation: state.isMockMode,
    });

    if (state.isMockMode) {
      state.mockDataset.messages = applyLocalActionToMessages(state.mockDataset.messages, entry, { isUndo: false });
      state.mockHistory = [entry, ...state.mockHistory];
    } else {
      state.messages = applyLocalActionToMessages(state.messages, entry, { isUndo: false });
      await replaceAllMessages(state.messages);
      await addHistoryEntry(entry);
      state.history = await getAllHistory();
    }

    state.selectedIds.clear();
    state.pendingGate = null;
    $('safety-gate-modal').hidden = true;
    renderAll();
    showToast(`已完成「${entry.actionTitle}」（${entry.count} 封），隨時可至「整理紀錄」一鍵復原。`, 'safe');
  } catch (err) {
    showToast(err?.message || '整理操作未完成，信件未被改動。', 'danger');
  } finally {
    state.isActing = false;
    $('btn-gate-confirm').disabled = false;
  }
}

async function handleUndoHistory(entryId) {
  if (state.isActing) return;
  const { history } = getActiveData();
  const entry = history.find((h) => h.id === entryId);
  if (!entry || entry.undone) return;

  state.isActing = true;
  try {
    let apiPost = null;
    if (!entry.isSimulation) {
      const { accessToken } = await ensureAccessToken({ requireModify: true });
      apiPost = (path, body) => gmailPostJson(path, body, accessToken);
    }

    const updatedEntry = await undoHistoryEntryCore({ entry, apiPost });

    if (entry.isSimulation && state.mockDataset) {
      state.mockDataset.messages = applyLocalActionToMessages(state.mockDataset.messages, updatedEntry, { isUndo: true });
      state.mockHistory = state.mockHistory.map((h) => (h.id === entryId ? updatedEntry : h));
    } else {
      state.messages = applyLocalActionToMessages(state.messages, updatedEntry, { isUndo: true });
      await replaceAllMessages(state.messages);
      await updateHistoryEntry(updatedEntry);
      state.history = await getAllHistory();
    }

    renderAll();
    showToast(`已一鍵復原「${updatedEntry.actionTitle}」（${updatedEntry.count} 封）！`, 'safe');
  } catch (err) {
    showToast(err?.message || '復原未完成，請稍後再試。', 'danger');
  } finally {
    state.isActing = false;
  }
}

function openExportModal() {
  const modal = $('export-modal');
  if (!modal) return;
  modal.hidden = false;
  refreshExportPreview();
}

function refreshExportPreview() {
  const { messages, meta } = getActiveData();
  const maskSensitive = Boolean($('chk-mask-sensitive')?.checked);
  const text = generateExportSummary(messages, meta, {
    maskSensitive,
    format: state.exportFormat,
  });
  $('export-preview-text').textContent = text;
}

function bindEvents() {
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView(btn.dataset.view, btn.dataset.tab || null, btn.dataset.scrollTarget || null);
    });
  });

  document.querySelectorAll('[data-view-link]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      switchView(link.dataset.viewLink, 'overview');
    });
  });

  document.querySelectorAll('[data-mobile-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.mobileJump;
      const scrollMap = {
        storage: 'section-storage',
        risk: 'section-risk',
        cleanup: 'section-messages',
      };
      switchView('overview', targetTab, scrollMap[targetTab] || null);
    });
  });

  // 1. Overview KPI cards & Quick-Filter Strip (shared filter state)
  document.querySelectorAll('[data-kpi-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.kpiFilter;
      if (kind === 'unread') jumpToMessageListWithFilters({ status: 'unread' }, { replace: true });
      else if (kind === 'risk') jumpToMessageListWithFilters({ status: 'risk' }, { replace: true });
      else if (kind === 'has_attachment') jumpToMessageListWithFilters({ type: 'has_attachment' }, { replace: true });
      else if (kind === 'older_1y') jumpToMessageListWithFilters({ time: 'older_1y' }, { replace: true });
      else if (kind === 'large_5mb') jumpToMessageListWithFilters({ type: 'has_attachment', size: 'gt_5mb' }, { replace: true });
      else if (kind === 'promotions') jumpToMessageListWithFilters({ type: 'promotions' }, { replace: true });
      else if (kind === 'top_sender') {
        const stats = analyzeMessages(getActiveData().messages);
        if (stats.largestSender) {
          jumpToMessageListWithFilters(
            { senderEmail: stats.largestSender.email, senderLabel: stats.largestSender.name },
            { replace: true }
          );
        } else {
          switchView('overview', 'storage', 'section-storage');
        }
      }
    });
  });

  // Treemap Mode Toggle
  document.querySelectorAll('[data-treemap-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.treemapMode = btn.dataset.treemapMode;
      renderAll();
    });
  });

  // 2. Mobile Bottom-Sheet Filter Drawer
  $('btn-open-filter-drawer')?.addEventListener('click', () => {
    syncFilterInputsFromState();
    $('filter-drawer-backdrop').hidden = false;
  });
  const closeDrawer = () => {
    $('filter-drawer-backdrop').hidden = true;
  };
  $('btn-close-filter-drawer')?.addEventListener('click', closeDrawer);
  $('btn-drawer-apply')?.addEventListener('click', closeDrawer);
  $('btn-drawer-clear')?.addEventListener('click', () => {
    resetAllFilters();
  });
  $('filter-drawer-backdrop')?.addEventListener('click', (e) => {
    if (e.target === $('filter-drawer-backdrop')) closeDrawer();
  });

  // Sync drawer selects directly with shared state.filters
  $('drawer-filter-status')?.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('drawer-filter-type')?.addEventListener('change', (e) => {
    state.filters.type = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('drawer-filter-time')?.addEventListener('change', (e) => {
    state.filters.time = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('drawer-filter-size')?.addEventListener('change', (e) => {
    state.filters.size = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });

  // 3. Save Filter Modal
  $('btn-open-save-filter')?.addEventListener('click', () => {
    if (!hasAnyActiveFilter(state.filters)) {
      showToast('請先選擇至少一個篩選條件，再儲存成常用篩選。', 'warn');
      return;
    }
    $('input-saved-filter-name').value = '';
    $('save-filter-modal').hidden = false;
    $('input-saved-filter-name').focus();
  });
  const closeSaveFilter = () => {
    $('save-filter-modal').hidden = true;
  };
  $('btn-close-save-filter')?.addEventListener('click', closeSaveFilter);
  $('btn-cancel-save-filter')?.addEventListener('click', closeSaveFilter);
  $('save-filter-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    try {
      const name = $('input-saved-filter-name').value;
      const { item, list } = addSavedFilter(state.savedFilters, name, state.filters);
      state.savedFilters = list;
      closeSaveFilter();
      renderSavedFilters();
      showToast(`已儲存常用篩選「${item.name}」。`, 'safe');
    } catch (err) {
      showToast(err?.message || '儲存常用篩選失敗。', 'warn');
    }
  });

  // Event delegation for dynamic elements
  document.addEventListener('click', (e) => {
    // Invalid / mock original mail link click -> plain-language toast
    const invalidLink = e.target.closest('[data-open-original-invalid]');
    if (invalidLink) {
      e.preventDefault();
      showToast(invalidLink.dataset.openOriginalInvalid, 'warn');
      return;
    }

    const applySavedBtn = e.target.closest('[data-apply-saved-filter]');
    if (applySavedBtn) {
      const id = applySavedBtn.dataset.applySavedFilter;
      const found = state.savedFilters.find((f) => f.id === id);
      if (found) {
        state.filters = sanitizeFilterSnapshot(found.filters);
        syncFilterInputsFromState();
        renderAll();
        closeDrawer();
        showToast(`已套用常用篩選「${found.name}」。`, 'safe');
      }
      return;
    }

    const delSavedBtn = e.target.closest('[data-delete-saved-filter]');
    if (delSavedBtn) {
      const id = delSavedBtn.dataset.deleteSavedFilter;
      state.savedFilters = removeSavedFilter(state.savedFilters, id);
      renderSavedFilters();
      showToast('已刪除該常用篩選標籤。', 'safe');
      return;
    }

    const undoBtn = e.target.closest('[data-undo-history]');
    if (undoBtn) {
      handleUndoHistory(undoBtn.dataset.undoHistory);
      return;
    }

    const tmBtn = e.target.closest('[data-tm-type]');
    if (tmBtn) {
      const fType = tmBtn.dataset.tmType;
      const fVal = tmBtn.dataset.tmValue;
      const fLabel = tmBtn.dataset.tmLabel;
      if (fType === 'sender' && fVal) {
        jumpToMessageListWithFilters({ senderEmail: fVal, senderLabel: fLabel });
      } else if (fType === 'category' && fVal) {
        jumpToMessageListWithFilters({ type: fVal });
      }
      return;
    }

    const catBtn = e.target.closest('[data-cat-filter]');
    if (catBtn) {
      const cat = catBtn.dataset.catFilter;
      jumpToMessageListWithFilters({ type: state.filters.type === cat ? 'all' : cat });
      return;
    }

    const riskBtn = e.target.closest('[data-risk-filter]');
    if (riskBtn) {
      jumpToMessageListWithFilters({ riskKind: riskBtn.dataset.riskFilter });
      return;
    }

    const promoBtn = e.target.closest('[data-promo-sender]');
    if (promoBtn) {
      jumpToMessageListWithFilters({
        senderEmail: promoBtn.dataset.promoSender,
        senderLabel: promoBtn.dataset.promoLabel,
      });
      return;
    }

    const yearBtn = e.target.closest('[data-year-filter]');
    if (yearBtn) {
      const yr = Number(yearBtn.dataset.yearFilter);
      const nextYear = state.filters.year === yr ? null : yr;
      jumpToMessageListWithFilters({ year: nextYear });
      return;
    }

    const removeChipBtn = e.target.closest('[data-remove-chip]');
    if (removeChipBtn) {
      const key = removeChipBtn.dataset.removeChip;
      if (key === 'query') state.filters.query = '';
      else if (key === 'senderEmail') {
        state.filters.senderEmail = '';
        state.filters.senderLabel = '';
      } else if (key === 'riskKind') state.filters.riskKind = '';
      else if (key === 'year') state.filters.year = null;
      else if (key in state.filters) state.filters[key] = 'all';
      syncFilterInputsFromState();
      renderAll();
    }
  });

  // Desktop 4-Axis Filter Inputs
  $('filter-search-input')?.addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    const { messages, meta } = getActiveData();
    renderFilteredMessageList(messages, meta);
  });
  $('filter-status')?.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('filter-type')?.addEventListener('change', (e) => {
    state.filters.type = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('filter-time')?.addEventListener('change', (e) => {
    state.filters.time = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });
  $('filter-size')?.addEventListener('change', (e) => {
    state.filters.size = e.target.value;
    syncFilterInputsFromState();
    renderAll();
  });

  $('btn-clear-all-filters')?.addEventListener('click', resetAllFilters);

  const toggleSelectAllMatched = () => {
    const { messages, meta } = getActiveData();
    const { filtered } = filterMessages(messages, state.filters);
    const allSelected = filtered.length > 0 && filtered.every((m) => state.selectedIds.has(m.id));
    if (allSelected) {
      for (const m of filtered) state.selectedIds.delete(m.id);
    } else {
      for (const m of filtered) state.selectedIds.add(m.id);
    }
    renderFilteredMessageList(messages, meta);
  };

  $('btn-select-all-matched')?.addEventListener('click', toggleSelectAllMatched);
  $('btn-sticky-select-all')?.addEventListener('click', toggleSelectAllMatched);
  $('chk-table-header-all')?.addEventListener('change', toggleSelectAllMatched);
  const clearAllSelection = () => {
    state.selectedIds.clear();
    const { messages, meta } = getActiveData();
    renderFilteredMessageList(messages, meta);
  };
  $('btn-clear-selection')?.addEventListener('click', clearAllSelection);
  $('btn-sticky-clear-selection')?.addEventListener('click', clearAllSelection);

  // M3 Batch Action Triggers -> Safety Gate Modal
  $('btn-batch-archive')?.addEventListener('click', () => openSafetyGate(M3_ACTION_TYPES.ARCHIVE));
  $('btn-batch-label')?.addEventListener('click', () => openSafetyGate(M3_ACTION_TYPES.ADD_LABEL));
  $('btn-batch-trash')?.addEventListener('click', () => openSafetyGate(M3_ACTION_TYPES.TRASH));

  $('gate-label-select')?.addEventListener('change', (e) => {
    if (!state.pendingGate) return;
    const sel = e.target;
    const labelName = sel.options?.[sel.selectedIndex]?.text || sel.value;
    renderSafetyGateBody(state.pendingGate.actionType, state.pendingGate.messages, sel.value, labelName);
  });

  const closeGate = () => {
    state.pendingGate = null;
    $('safety-gate-modal').hidden = true;
  };
  $('btn-close-gate-modal')?.addEventListener('click', closeGate);
  $('btn-gate-cancel')?.addEventListener('click', closeGate);
  $('btn-gate-confirm')?.addEventListener('click', confirmSafetyGateExecution);

  // M3 Upgrade Controls
  $('btn-m3-keep-readonly')?.addEventListener('click', () => {
    state.m3BannerDismissed = true;
    renderAll();
    showToast('已維持唯讀模式，所有檢視與篩選功能皆可照常使用。', 'safe');
  });
  $('btn-m3-upgrade-auth')?.addEventListener('click', handleUpgradeModify);
  $('btn-settings-upgrade-modify')?.addEventListener('click', handleUpgradeModify);

  // Individual message checkbox delegation (never triggers original-mail link)
  document.addEventListener('change', (e) => {
    const chk = e.target.closest('[data-msg-select]');
    if (!chk) return;
    e.stopPropagation();
    const id = chk.dataset.msgSelect;
    if (chk.checked) state.selectedIds.add(id);
    else state.selectedIds.delete(id);
    const { messages, meta } = getActiveData();
    renderFilteredMessageList(messages, meta);
  });

  document.querySelectorAll('[data-theme-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.themeSet);
    });
  });

  $('btn-mobile-theme')?.addEventListener('click', () => {
    cycleThemeMode();
  });

  $('btn-sync-now')?.addEventListener('click', () => handleSync({ forceFull: false }));
  $('btn-resume-sync')?.addEventListener('click', () => handleSync({ forceFull: false }));
  $('btn-onboarding-signin')?.addEventListener('click', () => handleSync({ forceFull: false }));
  $('btn-account-action')?.addEventListener('click', () => {
    if (getTokenState().isValid) {
      switchView('verify');
    } else {
      handleSync({ forceFull: false });
    }
  });
  $('btn-force-full-scan')?.addEventListener('click', () => handleSync({ forceFull: true }));
  $('more-sync-btn')?.addEventListener('click', () => {
    switchView('overview', 'overview');
    handleSync({ forceFull: false });
  });

  const toggleMock = () => {
    state.isMockMode = !state.isMockMode;
    if (state.isMockMode && !state.mockDataset) {
      state.mockDataset = createMockGmailDataset();
    }
    state.selectedIds.clear();
    renderAll();
    showToast(
      state.isMockMode
        ? '已切換為模擬資料預覽（不會寫入真實快取或觸碰真實信件）。'
        : '已結束模擬預覽，恢復顯示本機真實暫存資料。',
      'safe'
    );
  };
  $('btn-toggle-mock')?.addEventListener('click', toggleMock);
  $('btn-onboarding-mock')?.addEventListener('click', () => {
    state.isMockMode = true;
    state.mockDataset = createMockGmailDataset();
    renderAll();
    showToast('已開啟模擬資料預覽（不會寫入真實快取）。', 'safe');
  });
  $('more-mock-btn')?.addEventListener('click', () => {
    toggleMock();
    switchView('overview', 'overview');
  });

  $('client-id-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('input-override-client-id').value;
    setClientIdOverride(val);
    showToast('Client ID 設定已儲存（僅存於本機瀏覽器）。', 'safe');
  });

  $('btn-reset-client-id')?.addEventListener('click', () => {
    setClientIdOverride('');
    $('input-override-client-id').value = '';
    showToast('已恢復預設 Client ID。', 'safe');
  });

  $('btn-clear-cache')?.addEventListener('click', async () => {
    await clearAllCache();
    state.messages = [];
    state.labels = [];
    state.meta = {};
    state.history = [];
    state.selectedIds.clear();
    state.isMockMode = false;
    renderAll();
    showToast('已清除本機 IndexedDB 暫存資料。', 'safe');
  });

  $('btn-sign-out')?.addEventListener('click', async () => {
    await revokeToken();
    await clearAllCache();
    state.messages = [];
    state.labels = [];
    state.meta = {};
    state.history = [];
    state.selectedIds.clear();
    state.isMockMode = false;
    renderAll();
    showToast('已登出 Google 帳號並清空本機所有暫存。', 'safe');
  });

  $('btn-export-advisor')?.addEventListener('click', openExportModal);
  $('more-export-btn')?.addEventListener('click', openExportModal);
  $('btn-close-export-modal')?.addEventListener('click', () => {
    $('export-modal').hidden = true;
  });
  $('chk-mask-sensitive')?.addEventListener('change', refreshExportPreview);

  document.querySelectorAll('[data-export-format]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportFormat = btn.dataset.exportFormat;
      document.querySelectorAll('[data-export-format]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      refreshExportPreview();
    });
  });

  $('btn-copy-export')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('export-preview-text').textContent || '');
      showToast('已複製摘要文字到剪貼簿。', 'safe');
    } catch {
      showToast('瀏覽器拒絕自動複製，請手動選取文字複製。', 'warn');
    }
  });

  $('btn-download-export')?.addEventListener('click', () => {
    const content = $('export-preview-text').textContent || '';
    const ext = state.exportFormat === 'json' ? 'json' : 'md';
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `gmail-summary-m3.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已下載 gmail-summary-m3.${ext}。`, 'safe');
  });

  window.addEventListener('online', () => renderAll());
  window.addEventListener('offline', () => renderAll());
}

async function init() {
  initTheme(updateThemeButtons);
  state.savedFilters = loadSavedFilters();
  bindEvents();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore SW errors in restricted preview contexts
    });
  }

  await reloadCachedFromDb();

  const params = new URLSearchParams(window.location.search);
  const demoParam = params.get('demo');
  if ((demoParam === '1' || demoParam === 'progress') && state.messages.length === 0) {
    state.isMockMode = true;
    state.mockDataset = createMockGmailDataset();
  }

  renderAll();
}

init();
