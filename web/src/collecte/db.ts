// Offline drafts in IndexedDB (text, photo and audio as Blob).
// A single database "temporal-capsule", one "drafts" store indexed by local id.

import type { Draft } from '../shared/types';

const DB_NAME = 'temporal-capsule';
const DB_VERSION = 1;
const STORE = 'drafts';

let dbPromise: Promise<IDBDatabase> | null = null;

export class DraftStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftStoreError';
  }
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new DraftStoreError('Offline storage is not available in this browser.'));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      reject(new DraftStoreError('Offline storage is not available in this browser.'));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('capsuleToken', 'capsuleToken', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => {
      reject(new DraftStoreError('Offline storage could not be opened on this device.'));
    };
    req.onblocked = () => {
      reject(new DraftStoreError('Offline storage is in use by another tab.'));
    };
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new DraftStoreError('Offline storage refused the operation.'));
    tx.onerror = () => reject(new DraftStoreError('Offline storage refused the operation.'));
  });
}

function reqResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new DraftStoreError('Could not read from offline storage.'));
  });
}

export function isDraftStoreAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

/** Lists a capsule's drafts, sorted by ascending createdAt then id. */
export async function listDrafts(token: string): Promise<Draft[]> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const all = await reqResult(tx.objectStore(STORE).getAll() as IDBRequest<Draft[]>);
  return all
    .filter((d) => d && d.capsuleToken === token && typeof d.id === 'string')
    .sort((a, b) => {
      const ta = new Date(a.createdAt).getTime();
      const tb = new Date(b.createdAt).getTime();
      const diff = (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
}

export async function putDraft(draft: Draft): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(draft);
  await txDone(tx);
}

export async function deleteDraft(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(id);
  await txDone(tx);
}

export async function deleteDrafts(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  for (const id of ids) tx.objectStore(STORE).delete(id);
  await txDone(tx);
}
