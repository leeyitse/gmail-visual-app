/**
 * Gmail 視覺化管理 App — Main Controller (Milestone 2: Strictly Read-Only Visualization)
 */

import {
  APP_CONFIG,
  getClientIdOverride,
  setClientIdOverride,
} from './config.js?v=20261228d';
import { applyTheme, cycleThemeMode, initTheme } from './theme.js?v=20261228d';
import {
  clearAllCache,
  getAllLabels,
  getAllMessages,
  getAllMeta,
} from './db.js?v=20261228d';
import { getTokenState, revokeToken } from './auth.js?v=20261228d';
import { runGmailSync } from './sync.js?v=20261228d';
import {
  analyzeMessages,
  buildTreemapGroups,
  CATEGORY_LABELS,
  filterMessages,
  formatBytes,
  formatDateTime,
  generateExportSummary,
} from './analyzer.js?v=20261228d';
import { createMockGmailDataset } from './mock-data.js?v=20261228d';

const state = {
  messages: [],
  labels: [],
  meta: {},
  isMockMode: false,
  isSyncing: false,
  activeView: 'overview',
  mobileTab: 'overview',
  exportFormat: 'markdown',
  treemapMode: 'sender', // 'sender' | 'category'
  filters: {
    query: '',
    status: 'all',
    type: 'all',
    time: 'all',
    size: 'all',
    senderEmail: '',
    senderLabel: '',
    riskKind: '',
    year: null,
  },
  selectedIds: new Set(),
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
  }, 4500);
}

function getActiveData() {
  if (state.isMockMode) {
    return createMockGmailDataset();
  }
  return {
    messages: state.messages,
    labels: state.labels,
    meta: state.meta,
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
  if ($('filter-search-input')) $('filter-search-input').value = f.query;
  if ($('filter-status')) $('filter-status').value = f.status;
  if ($('filter-type')) $('filter-type').value = f.type;
  if ($('filter-time')) $('filter-time').value = f.time;
  if ($('filter-size')) $('filter-size').value = f.size;
}

function resetAllFilters() {
  state.filters = {
    query: '',
    status: 'all',
    type: 'all',
    time: 'all',
    size: 'all',
    senderEmail: '',
    senderLabel: '',
    riskKind: '',
    year: null,
  };
  syncFilterInputsFromState();
  renderAll();
}

function jumpToMessageListWithFilters(patch) {
  state.filters = { ...state.filters, ...patch };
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

  // Render Equal-Width Aligned Category Grid (Nelson Requirement)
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

function renderFilteredMessageList(messages) {
  const { filtered, totalCount, totalBytes, activeChips } = filterMessages(messages, state.filters);

  $('msg-list-count-badge').textContent = `符合 ${totalCount.toLocaleString()} 封 · ${formatBytes(totalBytes)}`;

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
  const selectAllBtn = $('btn-select-all-matched');
  if (selectAllBtn) {
    selectAllBtn.textContent = allMatchedSelected ? '取消全選結果' : `全選符合結果（${totalCount}）`;
  }
  const headerChk = $('chk-table-header-all');
  if (headerChk) {
    headerChk.checked = allMatchedSelected;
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
              <div class="msg-subject ${m.isUnread ? 'unread' : ''}">${escapeHtml(m.subject)}</div>
              <div class="msg-snippet">${escapeHtml(m.snippet)}</div>
            </td>
            <td><div style="display: flex; gap: 5px; flex-wrap: wrap;">${buildStatusTags(m)}</div></td>
            <td class="tabular" style="white-space: nowrap;">${formatDateTime(m.dateIso).slice(0, 10)}</td>
            <td class="tabular" style="white-space: nowrap; font-weight: 600;">${formatBytes(m.sizeEstimate)}</td>
          </tr>
        `;
      })
      .join('');

    // Mobile 3-line stacked cards
    mobileList.innerHTML = previewItems
      .map((m) => {
        const checked = state.selectedIds.has(m.id) ? 'checked' : '';
        return `
          <article class="msg-mobile-item">
            <div class="msg-mobile-line1-row">
              <input class="msg-checkbox" type="checkbox" data-msg-select="${escapeHtml(m.id)}" ${checked} aria-label="選取信件" style="margin-top: 2px;" />
              <div class="msg-mobile-line1">${escapeHtml(m.subject)}</div>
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

  // Selection Summary Bar (M2 Read-Only)
  const selectedMessages = messages.filter((m) => state.selectedIds.has(m.id));
  const selBar = $('selection-summary-bar');
  if (selectedMessages.length === 0) {
    selBar.hidden = true;
  } else {
    selBar.hidden = false;
    const selBytes = selectedMessages.reduce((s, m) => s + Math.max(0, Number(m.sizeEstimate || 0)), 0);
    $('selection-summary-text').textContent = `已選取 ${selectedMessages.length.toLocaleString()} 封信件 · 合計 ${formatBytes(selBytes)}`;
  }
}

function renderOverview(messages) {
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
  renderFilteredMessageList(messages);
}

function renderVerifyAndSettings(messages, labels, meta) {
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

  $('input-default-client-id').value = APP_CONFIG.DEFAULT_CLIENT_ID;
  $('input-override-client-id').value = getClientIdOverride();
  $('settings-permission-status').textContent = tokenState.isValid
    ? 'M2 唯讀已授權（gmail.readonly）'
    : 'M2 唯讀（尚未授權）';
  $('settings-cache-count').textContent = `${state.messages.length.toLocaleString()} 封（IndexedDB）`;
}

function renderAll() {
  const { messages, labels, meta } = getActiveData();
  renderStatusHeader(meta);
  renderResumeBanner(meta);
  renderOverview(messages);
  renderVerifyAndSettings(messages, labels, meta);
}

async function reloadCachedFromDb() {
  try {
    const [messages, labels, meta] = await Promise.all([
      getAllMessages(),
      getAllLabels(),
      getAllMeta(),
    ]);
    state.messages = messages;
    state.labels = labels;
    state.meta = meta;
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
    stageLabel: '確認唯讀授權',
    fetched: 0,
    total: 0,
    percent: 1,
    quotaPercent: 0,
    message: '正在確認 Google 唯讀授權（gmail.readonly）…',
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

  document.querySelectorAll('[data-kpi-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.kpiFilter;
      if (kind === 'unread') jumpToMessageListWithFilters({ status: 'unread' });
      else if (kind === 'has_attachment') jumpToMessageListWithFilters({ type: 'has_attachment' });
      else if (kind === 'older_1y') jumpToMessageListWithFilters({ time: 'older_1y' });
    });
  });

  // Treemap Mode Toggle
  document.querySelectorAll('[data-treemap-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.treemapMode = btn.dataset.treemapMode;
      renderAll();
    });
  });

  // Event delegation for dynamic M2 interactive elements
  document.addEventListener('click', (e) => {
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

  // 4-Axis Filter Inputs
  $('filter-search-input')?.addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    renderFilteredMessageList(getActiveData().messages);
  });
  $('filter-status')?.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    renderFilteredMessageList(getActiveData().messages);
  });
  $('filter-type')?.addEventListener('change', (e) => {
    state.filters.type = e.target.value;
    renderAll();
  });
  $('filter-time')?.addEventListener('change', (e) => {
    state.filters.time = e.target.value;
    renderFilteredMessageList(getActiveData().messages);
  });
  $('filter-size')?.addEventListener('change', (e) => {
    state.filters.size = e.target.value;
    renderFilteredMessageList(getActiveData().messages);
  });

  $('btn-clear-all-filters')?.addEventListener('click', resetAllFilters);

  const toggleSelectAllMatched = () => {
    const { messages } = getActiveData();
    const { filtered } = filterMessages(messages, state.filters);
    const allSelected = filtered.length > 0 && filtered.every((m) => state.selectedIds.has(m.id));
    if (allSelected) {
      for (const m of filtered) state.selectedIds.delete(m.id);
    } else {
      for (const m of filtered) state.selectedIds.add(m.id);
    }
    renderFilteredMessageList(messages);
  };

  $('btn-select-all-matched')?.addEventListener('click', toggleSelectAllMatched);
  $('chk-table-header-all')?.addEventListener('change', toggleSelectAllMatched);
  $('btn-clear-selection')?.addEventListener('click', () => {
    state.selectedIds.clear();
    renderFilteredMessageList(getActiveData().messages);
  });

  // Individual message checkbox delegation
  document.addEventListener('change', (e) => {
    const chk = e.target.closest('[data-msg-select]');
    if (!chk) return;
    const id = chk.dataset.msgSelect;
    if (chk.checked) state.selectedIds.add(id);
    else state.selectedIds.delete(id);
    renderFilteredMessageList(getActiveData().messages);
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
    state.selectedIds.clear();
    renderAll();
    showToast(
      state.isMockMode
        ? '已切換為模擬資料預覽（不會寫入真實快取）。'
        : '已結束模擬預覽，恢復顯示本機真實暫存資料。',
      'safe'
    );
  };
  $('btn-toggle-mock')?.addEventListener('click', toggleMock);
  $('btn-onboarding-mock')?.addEventListener('click', () => {
    state.isMockMode = true;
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
    a.download = `gmail-summary-m2.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已下載 gmail-summary-m2.${ext}。`, 'safe');
  });

  window.addEventListener('online', () => renderAll());
  window.addEventListener('offline', () => renderAll());
}

async function init() {
  initTheme(updateThemeButtons);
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
  }

  renderAll();

  if (demoParam === 'progress') {
    $('sync-progress-banner').hidden = false;
    renderSyncProgress({
      phase: 'details',
      stageLabel: '分批讀取信件明細',
      fetched: 480,
      total: 1000,
      percent: 48,
      usedUnitsInWindow: 1250,
      maxUnitsPerMinute: APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE,
      quotaPercent: 63,
      estimatedMessagesPerMin: 270,
      resumed: false,
      message: '已讀取 480 / 1,000 封信件（48%）…',
    });
  }
}

init();
