/**
 * Gmail 視覺化管理 App — Main Controller (Milestone 1: Strictly Read-Only)
 */

import {
  APP_CONFIG,
  getClientIdOverride,
  setClientIdOverride,
} from './config.js?v=20261228b';
import { applyTheme, cycleThemeMode, initTheme } from './theme.js?v=20261228b';
import {
  clearAllCache,
  getAllLabels,
  getAllMessages,
  getAllMeta,
} from './db.js?v=20261228b';
import { getTokenState, revokeToken } from './auth.js?v=20261228b';
import { runGmailSync } from './sync.js?v=20261228b';
import {
  analyzeMessages,
  CATEGORY_LABELS,
  formatBytes,
  formatDateTime,
  generateExportSummary,
} from './analyzer.js?v=20261228b';
import { createMockGmailDataset } from './mock-data.js?v=20261228b';

const state = {
  messages: [],
  labels: [],
  meta: {},
  isMockMode: false,
  isSyncing: false,
  activeView: 'overview',
  mobileTab: 'overview',
  exportFormat: 'markdown',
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
        ? `限速退避重試 (${info.attempt || 1}/${info.maxRetries || APP_CONFIG.SYNC_MAX_RETRIES})`
        : '配額節流等候'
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
  const pctText = $('sync-percent-text');
  if (pctText) pctText.textContent = `${pct}%`;

  const track = $('sync-progress-track');
  if (track) track.setAttribute('aria-valuenow', String(pct));

  const fill = $('sync-progress-fill');
  if (fill) {
    fill.style.width = `${Math.max(2, pct)}%`;
    fill.classList.toggle('waiting', isWaiting);
  }

  const msgEl = $('sync-progress-msg');
  if (msgEl && info.message) {
    msgEl.textContent = info.message;
  }

  const quotaEl = $('sync-quota-text');
  if (quotaEl) {
    const used = Number(info.usedUnitsInWindow || 0);
    const max = Number(info.maxUnitsPerMinute || APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE);
    quotaEl.textContent = `本分鐘配額：${used.toLocaleString()} / ${max.toLocaleString()} units（安全節流中）`;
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
  $('resume-checkpoint-desc').textContent =
    '點右側「從斷點繼續同步」會直接接續未完成的部分，不會重頭抓取也不會重複消耗配額。';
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
    statusText.textContent = '節流同步中…';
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

function renderOverview(messages) {
  const stats = analyzeMessages(messages);
  const hasData = messages.length > 0;

  $('overview-empty-banner').hidden = hasData;

  $('nav-pill-storage').textContent = formatBytes(stats.totalBytes);
  $('nav-pill-risk').textContent = `${stats.riskSummary.totalAlerts} 警示`;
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

  $('panel-total-size-badge').textContent = `總計 ${formatBytes(stats.totalBytes)}`;
  const senderContainer = $('sender-bar-list');
  if (stats.topSenders.length === 0) {
    senderContainer.innerHTML = '<div class="card-subtitle">尚未同步資料，請登入同步或開啟模擬預覽。</div>';
  } else {
    const maxBytes = Math.max(1, stats.topSenders[0].bytes);
    senderContainer.innerHTML = stats.topSenders
      .slice(0, 6)
      .map((s) => {
        const pct = Math.max(4, Math.round((s.bytes / maxBytes) * 100));
        return `
          <div class="sender-bar-item">
            <div class="sender-bar-top">
              <div class="sender-name-wrap">
                ${escapeHtml(s.name)}<span class="sender-sub-email">${escapeHtml(s.email)}</span>
              </div>
              <div class="sender-metrics tabular">${formatBytes(s.bytes)} · ${s.count} 封</div>
            </div>
            <div class="sender-bar-track">
              <div class="sender-bar-fill" style="width: ${pct}%;"></div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  $('panel-risk-alert-badge').textContent = `${stats.riskSummary.totalAlerts} 警示`;
  $('risk-phishing-count').textContent = stats.riskSummary.phishingCount.toLocaleString();
  $('risk-attach-count').textContent = stats.riskSummary.suspiciousAttachmentCount.toLocaleString();
  $('risk-promo-count').textContent = stats.riskSummary.promotionCount.toLocaleString();

  const catRow = $('category-chip-row');
  catRow.innerHTML = stats.categories
    .map(
      (c) =>
        `<span class="cat-chip"><strong>${escapeHtml(c.label)}</strong><span class="tabular">${c.count} 封 · ${formatBytes(c.bytes)}</span></span>`
    )
    .join('');

  $('msg-list-count-badge').textContent = `${stats.totalCount.toLocaleString()} 封`;
  const previewItems = messages.slice(0, 30);

  const tbody = $('msg-table-body');
  const mobileList = $('msg-mobile-list');

  if (previewItems.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="card-subtitle">尚未同步信件資料。</td></tr>';
    mobileList.innerHTML = '<div class="card-subtitle">尚未同步信件資料。</div>';
    return;
  }

  function buildStatusTags(m) {
    const tags = [];
    if (m.isUnread) tags.push('<span class="tag accent">未讀</span>');
    if (m.riskLevel === 'phishing') tags.push('<span class="tag danger">疑似釣魚</span>');
    else if (m.riskLevel === 'suspicious_attachment') tags.push('<span class="tag warn">可疑附件</span>');
    else if (m.category === 'promotions') tags.push('<span class="tag">促銷</span>');
    else tags.push(`<span class="tag">${escapeHtml(CATEGORY_LABELS[m.category] || '一般')}</span>`);
    if (m.hasAttachment) tags.push(`<span class="tag">📎 ${m.attachmentCount}</span>`);
    return tags.join(' ');
  }

  tbody.innerHTML = previewItems
    .map(
      (m) => `
      <tr>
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
    `
    )
    .join('');

  mobileList.innerHTML = previewItems
    .map(
      (m) => `
      <article class="msg-mobile-item">
        <div class="msg-mobile-line1">${escapeHtml(m.subject)}</div>
        <div class="msg-mobile-line2">
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(m.senderName)}</span>
          <strong class="tabular" style="flex-shrink: 0;">${formatBytes(m.sizeEstimate)}</strong>
        </div>
        <div class="msg-mobile-line3">
          <span style="display: inline-flex; gap: 5px; flex-wrap: wrap;">${buildStatusTags(m)}</span>
          <span class="tabular">${formatDateTime(m.dateIso).slice(0, 10)}</span>
        </div>
      </article>
    `
    )
    .join('');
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
    ? 'M1 唯讀已授權（gmail.readonly）'
    : 'M1 唯讀（尚未授權）';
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
    a.download = `gmail-summary-m1.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已下載 gmail-summary-m1.${ext}。`, 'safe');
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

  // Optional non-destructive preview of throttled progress + backoff UI (?demo=progress)
  if (demoParam === 'progress') {
    $('sync-progress-banner').hidden = false;
    renderSyncProgress({
      phase: 'backoff',
      isWaiting: true,
      waitType: 'backoff',
      attempt: 2,
      maxRetries: APP_CONFIG.SYNC_MAX_RETRIES,
      remainingSec: 8,
      stageLabel: '分批讀取信件明細',
      fetched: 342,
      total: 1000,
      percent: 34,
      usedUnitsInWindow: 1715,
      maxUnitsPerMinute: APP_CONFIG.SYNC_MAX_UNITS_PER_MINUTE,
      resumed: true,
      message: 'Google 限制速度，正在等候 8 秒後自動繼續（第 2 / 6 次重試）…',
    });
  }
}

init();
