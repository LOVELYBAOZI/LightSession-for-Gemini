/* LightSession for Gemini — 共享 IndexedDB 封装（后台 / 弹窗 / 阅读页共用） */
(function (global) {
  'use strict';
  const DB_NAME = 'lsgemini';
  const STORE = 'chats';
  const VERSION = 1;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function store(db, mode) {
    return db.transaction(STORE, mode).objectStore(STORE);
  }

  function asPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  global.LSG_DB = {
    async putChat(chat) {
      const db = await openDB();
      try { await asPromise(store(db, 'readwrite').put(chat)); } finally { db.close(); }
    },
    async getChat(id) {
      const db = await openDB();
      try { return await asPromise(store(db, 'readonly').get(id)); } finally { db.close(); }
    },
    async getAllChats() {
      const db = await openDB();
      try {
        const all = (await asPromise(store(db, 'readonly').getAll())) || [];
        return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      } finally { db.close(); }
    },
    async deleteChat(id) {
      const db = await openDB();
      try { await asPromise(store(db, 'readwrite').delete(id)); } finally { db.close(); }
    }
  };
})(globalThis);
