/**
 * Gmail Original Message Deep-Link Builder (Pure / Testable)
 *
 * 規則：
 * - App 絕不讀取、不顯示、不快取信件內文
 * - 點信件標題以新分頁外部開啟 Gmail 原信（桌機、手機網頁、PWA 皆相容）
 * - 連結使用 authuser=<email> 與 threadId/messageId，確保多帳號不會開錯帳號
 * - 模擬資料或缺少有效帳號／ID 時回傳白話錯誤提示
 */

export function buildGmailOriginalLink(msg, accountEmail = '', { isMock = false } = {}) {
  if (isMock) {
    return {
      ok: false,
      url: null,
      reason: '目前為模擬資料預覽，無法開啟真實 Gmail 原信；登入同步後即可直接開啟原信。',
    };
  }

  const targetId = String(msg?.threadId || msg?.id || '').trim();
  if (!targetId || targetId.startsWith('mock-')) {
    return {
      ok: false,
      url: null,
      reason: '這封信件缺少有效的 Gmail 編號或連結已失效，請重新同步後再試。',
    };
  }

  const email = String(accountEmail || '').trim();
  if (!email || !email.includes('@')) {
    return {
      ok: false,
      url: null,
      reason: '尚未取得登入帳號資訊，無法對應正確的 Gmail 帳號，請先重新同步。',
    };
  }

  const encodedUser = encodeURIComponent(email);
  const encodedId = encodeURIComponent(targetId);
  const url = `https://mail.google.com/mail/u/?authuser=${encodedUser}#all/${encodedId}`;

  return {
    ok: true,
    url,
    reason: '',
  };
}
