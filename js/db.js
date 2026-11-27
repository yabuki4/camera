// IndexedDB による保存（書類・ページ・元画像）

const DB_NAME = 'pocketscan';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pages')) {
        const s = db.createObjectStore('pages', { keyPath: 'id' });
        s.createIndex('docId', 'docId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('transaction aborted'));
  });
}

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

export const db = {
  async listDocs() {
    const docs = await tx(['docs'], 'readonly', (t) => wrap(t.objectStore('docs').getAll()));
    return docs.sort((a, b) => b.createdAt - a.createdAt);
  },
  getDoc: (id) => tx(['docs'], 'readonly', (t) => wrap(t.objectStore('docs').get(id))),
  putDoc: (doc) => tx(['docs'], 'readwrite', (t) => wrap(t.objectStore('docs').put({ ...doc, updatedAt: Date.now() }))),
  getPage: (id) => tx(['pages'], 'readonly', (t) => wrap(t.objectStore('pages').get(id))),
  putPage: (page) => tx(['pages'], 'readwrite', (t) => wrap(t.objectStore('pages').put(page))),
  async getPages(doc) {
    const pages = await tx(['pages'], 'readonly', (t) =>
      Promise.all(doc.pageIds.map((id) => wrap(t.objectStore('pages').get(id)))));
    return pages.filter(Boolean);
  },
  async allPages() {
    return tx(['pages'], 'readonly', (t) => wrap(t.objectStore('pages').getAll()));
  },
  async addPages(doc, pages) {
    return tx(['docs', 'pages'], 'readwrite', (t) => {
      pages.forEach((p) => t.objectStore('pages').put(p));
      const updated = { ...doc, pageIds: [...doc.pageIds, ...pages.map((p) => p.id)], updatedAt: Date.now() };
      t.objectStore('docs').put(updated);
      return updated;
    });
  },
  async deletePage(doc, pageId) {
    return tx(['docs', 'pages'], 'readwrite', (t) => {
      t.objectStore('pages').delete(pageId);
      const updated = { ...doc, pageIds: doc.pageIds.filter((id) => id !== pageId), updatedAt: Date.now() };
      t.objectStore('docs').put(updated);
      return updated;
    });
  },
  async deleteDoc(doc) {
    return tx(['docs', 'pages'], 'readwrite', (t) => {
      doc.pageIds.forEach((id) => t.objectStore('pages').delete(id));
      t.objectStore('docs').delete(doc.id);
    });
  },
  async clearAll() {
    return tx(['docs', 'pages'], 'readwrite', (t) => {
      t.objectStore('docs').clear();
      t.objectStore('pages').clear();
    });
  },
};
