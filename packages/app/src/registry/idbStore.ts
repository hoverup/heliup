// SPDX-License-Identifier: GPL-3.0-only

import type { RegistryDoc, RegistryStore } from '@heliup/core';

const DB_VERSION = 1;
const STORE_NAME = 'registry';
const DOC_KEY = 'doc';

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/**
 * Browser persistence for the fleet registry: the whole `RegistryDoc` lives
 * under one key in one object store. The registry loads once and saves after
 * each mutation, so a fresh connection per call keeps things simple and
 * avoids stale database handles across tabs.
 */
export class IdbRegistryStore implements RegistryStore {
  constructor(private readonly dbName = 'heliup') {}

  async load(): Promise<RegistryDoc | null> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const value = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(DOC_KEY));
      return value === undefined ? null : (value as RegistryDoc);
    } finally {
      db.close();
    }
  }

  async save(doc: RegistryDoc): Promise<void> {
    // JSON round-trip decouples the persisted value from the live document,
    // matching MemoryRegistryStore semantics.
    const plain = JSON.parse(JSON.stringify(doc)) as RegistryDoc;
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(plain, DOC_KEY);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      });
    } finally {
      db.close();
    }
  }

  private openDb(): Promise<IDBDatabase> {
    const request = indexedDB.open(this.dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    return requestToPromise(request);
  }
}
