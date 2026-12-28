/**
 * IndexedDB Cache Layer — Gmail 視覺化管理 App (M1)
 *
 * 硬規則：
 * - 信件中繼資料、標籤與同步資訊一律存 IndexedDB（不存 localStorage，不外傳）
 * - Access Token 絕不寫入 IndexedDB 或 localStorage
 * - 登出或點「清除暫存資料」即完整清空 IndexedDB
 */

const DB_NAME = 'gmail-visual-app-cache';
const DB_VERSION = 1;
const STORE_MESSAGES = 'messages';
const STORE_LABELS = 'labels';
const STORE_META = 'meta';

const HISTORY_DB_NAME = 'gmail-visual-app-history';
const HISTORY_DB_VERSION = 1;
const STORE_HISTORY = 'history';

let dbPromise = null;
let historyDbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
        const msgStore = db.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
        msgStore.createIndex('internalDate', 'internalDate', { unique: false });
        msgStore.createIndex('senderEmail', 'senderEmail', { unique: false });
        msgStore.createIndex('sizeEstimate', 'sizeEstimate', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_LABELS)) {
        db.createObjectStore(STORE_LABELS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('無法開啟 IndexedDB'));
    };
  });

  return dbPromise;
}

export function openHistoryDb() {
  if (historyDbPromise) return historyDbPromise;

  historyDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const histStore = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        histStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        historyDbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      historyDbPromise = null;
      reject(request.error || new Error('無法開啟整理紀錄 IndexedDB'));
    };
  });

  return historyDbPromise;
}

export async function getAllMessages() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readonly');
    const req = tx.objectStore(STORE_MESSAGES).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function replaceAllMessages(messages) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    const store = tx.objectStore(STORE_MESSAGES);
    store.clear();

    for (const msg of messages) {
      if (msg && msg.id) {
        store.put(msg);
      }
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Upserts a batch of messages into IndexedDB without clearing existing cached items.
 * Used during throttled/resumable sync so progress is preserved across interruptions.
 */
export async function putMessagesBatch(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    const store = tx.objectStore(STORE_MESSAGES);

    for (const msg of messages) {
      if (msg && msg.id) {
        store.put(msg);
      }
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllLabels() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_LABELS, 'readonly');
    const req = tx.objectStore(STORE_LABELS).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function replaceAllLabels(labels) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_LABELS, 'readwrite');
    const store = tx.objectStore(STORE_LABELS);
    store.clear();

    for (const label of labels) {
      if (label && label.id) {
        store.put(label);
      }
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getMeta(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readonly');
    const req = tx.objectStore(STORE_META).get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => reject(req.error);
  });
}

export async function setMeta(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function setMetaBatch(entries) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    const store = tx.objectStore(STORE_META);
    for (const [key, value] of Object.entries(entries)) {
      store.put({ key, value });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllMeta() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readonly');
    const req = tx.objectStore(STORE_META).getAll();
    req.onsuccess = () => {
      const map = {};
      for (const item of req.result || []) {
        map[item.key] = item.value;
      }
      resolve(map);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function addHistoryEntry(entry) {
  const db = await openHistoryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    tx.objectStore(STORE_HISTORY).put(entry);
    tx.oncomplete = () => resolve(entry);
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateHistoryEntry(entry) {
  return addHistoryEntry(entry);
}

export async function getAllHistory() {
  const db = await openHistoryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readonly');
    const req = tx.objectStore(STORE_HISTORY).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Estimates the local IndexedDB cache byte footprint (UTF-8 encoded JSON size of cached records).
 */
export function estimateCacheBytes(messages = [], labels = [], meta = {}, history = []) {
  try {
    const payload = JSON.stringify({ messages, labels, meta, history });
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(payload).length;
    }
    return payload.length;
  } catch {
    return 0;
  }
}

/**
 * Completely wipes all cached messages, labels, metadata, and local history (called on sign-out or manual clear).
 */
export async function clearAllCache() {
  const [db, histDb] = await Promise.all([openDb(), openHistoryDb()]);
  await Promise.all([
    new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_MESSAGES, STORE_LABELS, STORE_META], 'readwrite');
      tx.objectStore(STORE_MESSAGES).clear();
      tx.objectStore(STORE_LABELS).clear();
      tx.objectStore(STORE_META).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }),
    new Promise((resolve, reject) => {
      const tx = histDb.transaction(STORE_HISTORY, 'readwrite');
      tx.objectStore(STORE_HISTORY).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }),
  ]);
}
