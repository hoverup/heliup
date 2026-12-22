// SPDX-License-Identifier: GPL-3.0-only

/**
 * The browser's {@link EscBackupStore}: persisted ESC firmware backups in
 * IndexedDB.
 *
 * The SHAPE — `StoredEscBackup` and the three things a store must do — lives in
 * `@heliup/flows`, because every flow that takes a backup is host-free and a
 * CLI would write files instead. What is here is the half that cannot leave the
 * browser.
 *
 * Deliberately its own object store rather than a field on the registry
 * document. A settings snapshot is text an operator might read; an ESC backup
 * is 27 KB of binary per ESC that exists for exactly one purpose — putting an
 * ESC back the way it was. Keeping them apart means the registry stays small
 * enough to load on every page view, and a backup can be deleted without
 * touching fleet state.
 *
 * The store is what stands between "the flash went wrong" and "the flash went
 * wrong and I have no way back", so a write that fails must be loud:
 * `updateEscFirmware` treats a failed save as a reason not to flash at all.
 */

import type { EscBackupStore, StoredEscBackup } from '@heliup/flows';

export type { StoredEscBackup } from '@heliup/flows';

const DB_NAME = 'heliup-esc-backups';
const DB_VERSION = 1;
const STORE_NAME = 'backups';

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export class IdbEscBackupStore implements EscBackupStore {
  constructor(private readonly dbName = DB_NAME) {}

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('aircraftId', 'aircraftId', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('could not open IndexedDB'));
    });
  }

  async put(backup: StoredEscBackup): Promise<void> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      // Copy the buffers: a Uint8Array that is a view over a larger buffer
      // would otherwise persist the whole thing.
      await requestToPromise(
        tx.objectStore(STORE_NAME).put({
          ...backup,
          application: backup.application.slice(),
          settings: backup.settings.slice(),
          nameBlock: backup.nameBlock.slice(),
        }),
      );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('backup write failed'));
        tx.onabort = () => reject(tx.error ?? new Error('backup write aborted'));
      });
    } finally {
      db.close();
    }
  }

  /** Every backup for one aircraft, newest first. */
  async list(aircraftId: string): Promise<StoredEscBackup[]> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const index = tx.objectStore(STORE_NAME).index('aircraftId');
      const all = await requestToPromise<StoredEscBackup[]>(
        index.getAll(aircraftId) as IDBRequest<StoredEscBackup[]>,
      );
      return all.sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1));
    } finally {
      db.close();
    }
  }

  async get(id: string): Promise<StoredEscBackup | undefined> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const value = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(id));
      return value === undefined ? undefined : (value as StoredEscBackup);
    } finally {
      db.close();
    }
  }
}
