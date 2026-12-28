/**
 * Realistic Mock Dataset for M1 UI Preview & Unit Testing
 *
 * 僅於使用者主動切換「模擬資料預覽」時顯示，絕不寫入真實 IndexedDB 快取。
 */

import { normalizeGmailMessage } from './gmail-parser.js?v=20261228i';

function makeRaw({
  id,
  from,
  subject,
  snippet,
  daysAgo,
  sizeEstimate,
  labelIds,
  attachments = [],
  authResults = 'mx.google.com; spf=pass; dkim=pass; dmarc=pass',
  listUnsubscribe = '',
}) {
  const internalDate = Date.now() - daysAgo * 24 * 60 * 60 * 1000;
  const headers = [
    { name: 'From', value: from },
    { name: 'Subject', value: subject },
    { name: 'Date', value: new Date(internalDate).toUTCString() },
    { name: 'Authentication-Results', value: authResults },
  ];
  if (listUnsubscribe) {
    headers.push({ name: 'List-Unsubscribe', value: listUnsubscribe });
  }

  return {
    id,
    threadId: `th-${id}`,
    labelIds,
    snippet,
    sizeEstimate,
    internalDate: String(internalDate),
    payload: {
      headers,
      mimeType: attachments.length > 0 ? 'multipart/mixed' : 'text/plain',
      parts: attachments.map((a, idx) => ({
        mimeType: a.mimeType || 'application/octet-stream',
        filename: a.filename,
        body: { size: a.size, attachmentId: `att-${id}-${idx}` },
      })),
    },
  };
}

export function createMockGmailDataset() {
  const rawList = [
    makeRaw({
      id: 'mock-001',
      from: '設計部 專案通知 <design-hub@studio-cloud.tw>',
      subject: '2026 Q4 品牌視覺規範與高解析簡報檔',
      snippet: '附上最新版品牌手冊 PDF 與會議錄影精華，請於本週五前確認。',
      daysAgo: 2,
      sizeEstimate: 18_400_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'],
      attachments: [
        { filename: 'Brand-Guide-2026-Q4.pdf', size: 12_800_000 },
        { filename: 'Keynote-Review.mp4', size: 5_200_000 },
      ],
    }),
    makeRaw({
      id: 'mock-002',
      from: '設計部 專案通知 <design-hub@studio-cloud.tw>',
      subject: '首頁改版設計稿與元件庫輸出',
      snippet: '已完成桌機與手機雙版本切圖與 Figma 匯出檔。',
      daysAgo: 18,
      sizeEstimate: 14_200_000,
      labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
      attachments: [{ filename: 'Homepage-Assets-v3.pdf', size: 13_900_000 }],
    }),
    makeRaw({
      id: 'mock-003',
      from: '設計部 專案通知 <design-hub@studio-cloud.tw>',
      subject: '年度攝影素材備份清單（第一批）',
      snippet: '高畫質活動照片已整理完成，附件為精選高解析檔案。',
      daysAgo: 420,
      sizeEstimate: 21_500_000,
      labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
      attachments: [{ filename: 'Event-Photos-Raw.pdf', size: 20_800_000 }],
    }),
    makeRaw({
      id: 'mock-004',
      from: '電商購物週報 <deals@mega-shop-promo.example>',
      subject: '限時 48 小時！會員專屬折扣碼最高折 $1,200',
      snippet: '全站滿額免運，精選家電與 3C 配件限時特價中。',
      daysAgo: 1,
      sizeEstimate: 420_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      listUnsubscribe: '<mailto:unsub@mega-shop-promo.example>',
    }),
    makeRaw({
      id: 'mock-005',
      from: '電商購物週報 <deals@mega-shop-promo.example>',
      subject: '週末閃購開跑：精選咖啡與居家用品 5 折起',
      snippet: '立即領取本週折價券，數量有限售完為止。',
      daysAgo: 9,
      sizeEstimate: 380_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      listUnsubscribe: '<mailto:unsub@mega-shop-promo.example>',
    }),
    makeRaw({
      id: 'mock-006',
      from: '電商購物週報 <deals@mega-shop-promo.example>',
      subject: '會員點數即將到期提醒',
      snippet: '您有 350 點將於月底到期，立即折抵消費。',
      daysAgo: 55,
      sizeEstimate: 310_000,
      labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
      listUnsubscribe: '<mailto:unsub@mega-shop-promo.example>',
    }),
    makeRaw({
      id: 'mock-007',
      from: '雲端帳單中心 <billing@cloud-service.example>',
      subject: '2026 年 11 月電子發票與帳單明細',
      snippet: '本期帳單金額 NT$0（免費額度內），附件為 PDF 明細。',
      daysAgo: 12,
      sizeEstimate: 1_850_000,
      labelIds: ['INBOX', 'CATEGORY_UPDATES'],
      attachments: [{ filename: 'Invoice-2026-11.pdf', size: 1_650_000 }],
    }),
    makeRaw({
      id: 'mock-008',
      from: '安全中心提醒 <security-alert@fake-verify-login.example>',
      subject: '【緊急】您的帳號異常，請立即驗證密碼以免停權通知',
      snippet: '系統偵測到異常登入，請於 24 小時內點擊連結確認密碼。',
      daysAgo: 3,
      sizeEstimate: 95_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'],
      authResults: 'mx.google.com; spf=fail; dkim=fail; dmarc=fail',
    }),
    makeRaw({
      id: 'mock-009',
      from: '包裹配送中心 <delivery@unknown-parcel.example>',
      subject: '您的包裹地址有誤，請開啟附件核對配送單',
      snippet: '請下載附件解壓縮後核對收件人資訊。',
      daysAgo: 6,
      sizeEstimate: 640_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'],
      attachments: [{ filename: 'Parcel-Receipt-Confirm.zip', size: 580_000 }],
    }),
    makeRaw({
      id: 'mock-010',
      from: '財務會計組 <finance@company-internal.tw>',
      subject: '2024 年度報稅憑證與扣繳憑單歸檔',
      snippet: '附上 2024 年度電子扣繳憑單 PDF，請妥善保存。',
      daysAgo: 680,
      sizeEstimate: 6_400_000,
      labelIds: ['INBOX', 'STARRED', 'CATEGORY_PERSONAL'],
      attachments: [{ filename: 'Tax-2024-Summary.pdf', size: 6_100_000 }],
    }),
    makeRaw({
      id: 'mock-011',
      from: '航空里程俱樂部 <miles@sky-airline.example>',
      subject: '2023 年度飛行紀錄與里程結算報告',
      snippet: '感謝您這一年搭乘本航空，以下是您的里程總覽。',
      daysAgo: 1095,
      sizeEstimate: 2_300_000,
      labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
      listUnsubscribe: '<mailto:unsub@sky-airline.example>',
    }),
    makeRaw({
      id: 'mock-012',
      from: '研討會主辦單位 <info@tech-summit.tw>',
      subject: '2022 台灣雲端技術年會講義簡報下載',
      snippet: '感謝參與本屆年會，所有場次簡報已打包附上。',
      daysAgo: 1490,
      sizeEstimate: 9_800_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_FORUMS'],
      attachments: [{ filename: 'Summit-2022-Slides.pdf', size: 9_400_000 }],
    }),
    makeRaw({
      id: 'mock-013',
      from: '社群動態通知 <notify@social-network.example>',
      subject: '本週有 5 位聯絡人分享了新動態',
      snippet: '看看您關注的創作者與朋友最近發佈了什麼。',
      daysAgo: 4,
      sizeEstimate: 190_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_SOCIAL'],
      listUnsubscribe: '<mailto:unsub@social-network.example>',
    }),
    makeRaw({
      id: 'mock-014',
      from: '線上課程平台 <hello@learn-academy.example>',
      subject: '2021 課程結業證書與專案原始碼存檔',
      snippet: '恭喜完成所有單元！附件為您的電子結業證書。',
      daysAgo: 1850,
      sizeEstimate: 4_750_000,
      labelIds: ['INBOX', 'CATEGORY_UPDATES'],
      attachments: [{ filename: 'Certificate-2021.pdf', size: 4_500_000 }],
    }),
    makeRaw({
      id: 'mock-015',
      from: '系統備份排程 <archive-bot@nas-home.local>',
      subject: '2020 年度相簿備份索引與摘要清單',
      snippet: '年度封存作業已完成，附件為完整索引 PDF。',
      daysAgo: 2210,
      sizeEstimate: 8_600_000,
      labelIds: ['INBOX'],
      attachments: [{ filename: 'Backup-Index-2020.pdf', size: 8_200_000 }],
    }),
    makeRaw({
      id: 'mock-016',
      from: '銀行客服中心 <notice@fake-bank-alert.example>',
      subject: 'Urgent Action Required: Verify your account immediately',
      snippet: 'Your account will be suspended unless you confirm your password within 12 hours.',
      daysAgo: 14,
      sizeEstimate: 82_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'],
      authResults: 'mx.google.com; spf=softfail; dkim=fail; dmarc=fail',
    }),
    makeRaw({
      id: 'mock-017',
      from: '發票對帳通知 <invoice@unknown-vendor.example>',
      subject: '請核對本月請款單明細（附壓縮檔）',
      snippet: '附件為加密壓縮檔，請解壓後點開 HTML 表單核對。',
      daysAgo: 21,
      sizeEstimate: 1_250_000,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'],
      attachments: [{ filename: 'Payment-Form.html', size: 1_120_000 }],
    }),
    makeRaw({
      id: 'mock-018',
      from: '旅遊訂房優惠 <promo@trip-deals.example>',
      subject: '2025 春季早鳥機加酒限時優惠開賣',
      snippet: '精選日本與歐洲航線限時折扣，會員再享 5% 回饋。',
      daysAgo: 410,
      sizeEstimate: 620_000,
      labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
      listUnsubscribe: '<mailto:unsub@trip-deals.example>',
    }),
  ];

  const messages = rawList.map(normalizeGmailMessage);

  // Attach fake user custom labels (including nested labels) for M3 UI preview & unit tests
  const customLabelAssignments = {
    'mock-001': ['Label_work', 'Label_work_design'],
    'mock-002': ['Label_work_design'],
    'mock-003': ['Label_work_design'],
    'mock-007': ['Label_finance_tax'],
    'mock-010': ['Label_finance_tax'],
    'mock-011': ['Label_travel'],
    'mock-012': ['Label_learn'],
    'mock-014': ['Label_learn'],
    'mock-015': ['Label_work'],
    'mock-018': ['Label_travel'],
  };
  for (const m of messages) {
    const extra = customLabelAssignments[m.id];
    if (extra) {
      m.labelIds = Array.from(new Set([...m.labelIds, ...extra]));
    }
  }

  const labels = [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'UNREAD', name: 'UNREAD', type: 'system' },
    { id: 'STARRED', name: 'STARRED', type: 'system' },
    { id: 'CATEGORY_PERSONAL', name: 'CATEGORY_PERSONAL', type: 'system' },
    { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', type: 'system' },
    { id: 'CATEGORY_UPDATES', name: 'CATEGORY_UPDATES', type: 'system' },
    { id: 'CATEGORY_SOCIAL', name: 'CATEGORY_SOCIAL', type: 'system' },
    { id: 'CATEGORY_FORUMS', name: 'CATEGORY_FORUMS', type: 'system' },
    { id: 'Label_work', name: '工作', type: 'user' },
    { id: 'Label_work_design', name: '工作/設計專案', type: 'user' },
    { id: 'Label_finance_tax', name: '財務/報稅憑證', type: 'user' },
    { id: 'Label_travel', name: '旅遊與里程', type: 'user' },
    { id: 'Label_learn', name: '學習進修', type: 'user' },
  ];

  const meta = {
    profile: {
      emailAddress: 'demo.preview@gmail.com',
      messagesTotal: messages.length,
      threadsTotal: messages.length,
    },
    historyId: 'MOCK-9845210',
    lastSyncAt: new Date().toISOString(),
    lastSyncType: 'mock',
    lastSyncDurationMs: 42,
    cachedMessageCount: messages.length,
    labelCount: labels.length,
    isMock: true,
  };

  return { messages, labels, meta };
}
