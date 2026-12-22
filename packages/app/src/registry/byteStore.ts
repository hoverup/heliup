// SPDX-License-Identifier: GPL-3.0-only

/**
 * The browser's {@link ByteStore}: content-addressed objects in IndexedDB.
 *
 * One object store, keyed by sha256 hex, holding the journal's binary
 * payloads — an ESC's application region, its settings page. Its own database
 * (like the ESC backups it now underlies) so the registry document stays
 * small enough to load on every page view.
 *
 * Reads RE-HASH what comes back: a store that could hand out bytes that no
 * longer hash to their own key would silently corrupt every restore built on
 * it, and IndexedDB in a browser profile is exactly the kind of storage that
 * rots. A mismatch throws — loud, like everything between a flash and "no way
 * back".
 */

import { sha256Hex, type ByteStore } from '@heliup/core';

const DB_NAME = 'heliup-objects';
const DB_VERSION = 1;
const STORE_NAME = 'objects';

export class IdbByteStoreCorruptError extends Error {
  constructor(sha256: string, actual: string) {
    super(
      `object ${sha256.slice(0, 12)}… reads back hashing ${actual.slice(0, 12)}… — the copy in ` +
        'this browser is damaged. Nothing was returned.',
    );
    this.name = 'IdbByteStoreCorruptError';
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export class IdbByteStore implements ByteStore {
  constructor(private readonly dbName = DB_NAME) {}

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('could not open IndexedDB'));
    });
  }

  async put(bytes: Uint8Array): Promise<string> {
    const key = await sha256Hex(bytes);
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      // `.slice()` so a view over a larger buffer persists its own bytes only.
      tx.objectStore(STORE_NAME).put(bytes.slice(), key);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('object write failed'));
        tx.onabort = () => reject(tx.error ?? new Error('object write aborted'));
      });
    } finally {
      db.close();
    }
    return key;
  }

  async get(sha256: string): Promise<Uint8Array | undefined> {
    const key = sha256.toLowerCase();
    const db = await this.openDb();
    try {
      const value = await requestToPromise<unknown>(
        db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key),
      );
      if (value === undefined) return undefined;
      const bytes = new Uint8Array(value as Uint8Array);
      const actual = await sha256Hex(bytes);
      if (actual !== key) throw new IdbByteStoreCorruptError(key, actual);
      return bytes;
    } finally {
      db.close();
    }
  }

  async has(sha256: string): Promise<boolean> {
    const db = await this.openDb();
    try {
      const count = await requestToPromise<number>(
        db
          .transaction(STORE_NAME, 'readonly')
          .objectStore(STORE_NAME)
          .count(sha256.toLowerCase()),
      );
      return count > 0;
    } finally {
      db.close();
    }
  }
}
