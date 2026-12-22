// SPDX-License-Identifier: GPL-3.0-only

/** The console, kept across reloads in IndexedDB, newest `limit` lines only. */

import type { LogEntry } from '../app/log.js';

const DB_NAME = 'heliup-log';
const DB_VERSION = 1;
const STORE_NAME = 'lines';
export const LOG_LIMIT = 5000;

export class IdbLogStore {
  private db: Promise<IDBDatabase> | undefined;

  constructor(
    private readonly dbName = DB_NAME,
    private readonly limit = LOG_LIMIT,
  ) {}

  private open(): Promise<IDBDatabase> {
    // One connection, so reads and writes run in the order they were asked for.
    this.db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE_NAME, { autoIncrement: true });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
    return this.db;
  }

  private async run<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const request = work(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB request failed'));
    });
  }

  async load(): Promise<LogEntry[]> {
    return this.run('readonly', (store) => store.getAll() as IDBRequest<LogEntry[]>);
  }

  async append(entry: LogEntry): Promise<void> {
    await this.run('readwrite', (store) => {
      const added = store.add(entry);
      added.onsuccess = () => {
        // Keys only ever rise, so everything `limit` behind the newest goes.
        const oldest = (added.result as number) - this.limit;
        if (oldest > 0) store.delete(IDBKeyRange.upperBound(oldest));
      };
      return added;
    });
  }

  async clear(): Promise<void> {
    await this.run('readwrite', (store) => store.clear());
  }
}
