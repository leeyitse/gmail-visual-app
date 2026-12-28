/**
 * Gmail Original Message Deep-Link Builder — Desktop & Mobile Platform Branching (Pure / Testable)
 *
 * 規則：
 * - App 絕不讀取、不顯示、不快取信件內文
 * - 桌機維持：https://mail.google.com/mail/u/?authuser=<email>#all/<threadId>
 * - 手機（瀏覽器與 PWA）：https://mail.google.com/mail/mu/?authuser=<email>#cv/All%20Mail/<threadId>
 *   （避免 /mail/u/ 轉址行動版時把 #all/<threadId> 吃掉退回「主要」清單；同時保留 authuser 防止多帳號開錯）
 * - 若有快取 rfc822MessageId，另提供行動版搜尋備援連結 #tl/search/rfc822msgid:<id>
 * - 模擬資料或缺少有效帳號／ID 時回傳白話錯誤提示
 */

export function detectMobilePlatform({ userAgent, innerWidth, hasCoarsePointer } = {}) {
  const ua =
    userAgent !== undefined
      ? String(userAgent)
      : typeof navigator !== 'undefined'
        ? String(navigator.userAgent || '')
        : '';

  if (/Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(ua)) {
    return true;
  }

  const width =
    innerWidth !== undefined
      ? Number(innerWidth)
      : typeof window !== 'undefined'
        ? Number(window.innerWidth || 1200)
        : 1200;

  const coarse =
    hasCoarsePointer !== undefined
      ? Boolean(hasCoarsePointer)
      : typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(pointer: coarse)').matches
        : false;

  return coarse && width <= 960;
}

export function buildGmailOriginalLink(
  msg,
  accountEmail = '',
  { isMock = false, isMobile = false } = {}
) {
  if (isMock) {
    return {
      ok: false,
      url: null,
      fallbackSearchUrl: null,
      platform: isMobile ? 'mobile' : 'desktop',
      reason: '目前為模擬資料預覽，無法開啟真實 Gmail 原信；登入同步後即可直接開啟原信。',
    };
  }

  const targetId = String(msg?.threadId || msg?.id || '').trim();
  if (!targetId || targetId.startsWith('mock-')) {
    return {
      ok: false,
      url: null,
      fallbackSearchUrl: null,
      platform: isMobile ? 'mobile' : 'desktop',
      reason: '這封信件缺少有效的 Gmail 編號或連結已失效，請重新同步後再試。',
    };
  }

  const email = String(accountEmail || '').trim();
  if (!email || !email.includes('@')) {
    return {
      ok: false,
      url: null,
      fallbackSearchUrl: null,
      platform: isMobile ? 'mobile' : 'desktop',
      reason: '尚未取得登入帳號資訊，無法對應正確的 Gmail 帳號，請先重新同步。',
    };
  }

  const encodedUser = encodeURIComponent(email);
  const encodedId = encodeURIComponent(targetId);

  const rfcId = String(msg?.rfc822MessageId || '').trim().replace(/^<|>$/g, '').trim();
  const fallbackSearchUrl = rfcId
    ? `https://mail.google.com/mail/mu/?authuser=${encodedUser}#tl/search/${encodeURIComponent(`rfc822msgid:${rfcId}`)}`
    : null;

  if (isMobile) {
    // Mobile Gmail Web (/mail/mu/) direct conversation route (covers Inbox + Archived + All Mail)
    const mobileUrl = `https://mail.google.com/mail/mu/?authuser=${encodedUser}#cv/All%20Mail/${encodedId}`;
    return {
      ok: true,
      url: mobileUrl,
      fallbackSearchUrl,
      platform: 'mobile',
      reason: '',
    };
  }

  // Desktop Gmail Web (preserved unchanged)
  const desktopUrl = `https://mail.google.com/mail/u/?authuser=${encodedUser}#all/${encodedId}`;
  return {
    ok: true,
    url: desktopUrl,
    fallbackSearchUrl,
    platform: 'desktop',
    reason: '',
  };
}
