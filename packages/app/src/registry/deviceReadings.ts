// SPDX-License-Identifier: GPL-3.0-only

/**
 * The browser's {@link DeviceReadingsStore}: the last thing heliup saw on each
 * aircraft, kept across reloads in IndexedDB.
 *
 * The SHAPE — `StoredDeviceReadings`, what a store must do, and `describeAge` —
 * lives in `@heliup/flows` beside the flows that read and write it. What is
 * here is the half that cannot leave the browser.
 *
 * Its own object store rather than a field on the registry document: the
 * registry is the fleet's identity and is loaded on every page view, while this
 * is a per-aircraft cache that can be dropped without losing anything that
 * cannot be re-read from hardware.
 */

import type { DeviceReadingsStore, StoredDeviceReadings } from '@heliup/flows';

export type { ReadingProvenance, StoredDeviceReadings } from '@heliup/flows';
export { describeAge } from '@heliup/flows';

const DB_NAME = 'heliup-device-readings';
const DB_VERSION = 1;
const STORE_NAME = 'readings';

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export class IdbDeviceReadingsStore implements DeviceReadingsStore {
  constructor(private readonly dbName = DB_NAME) {}

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'aircraftId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
  }

  async get(aircraftId: string): Promise<StoredDeviceReadings | undefined> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const found = await requestToPromise<StoredDeviceReadings | undefined>(
        tx.objectStore(STORE_NAME).get(aircraftId) as IDBRequest<StoredDeviceReadings | undefined>,
      );
      return found;
    } finally {
      db.close();
    }
  }

  /**
   * Merge into whatever is stored, rather than replacing it.
   *
   * An ESC scan must not erase a receiver reading that is still the newest
   * thing heliup knows — especially since re-reading the receiver costs a
   * replug. Absent fields mean "no news", not "gone".
   */
  async merge(
    aircraftId: string,
    patch: Omit<StoredDeviceReadings, 'aircraftId' | 'capturedAt'>,
    capturedAt = new Date().toISOString(),
  ): Promise<void> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const existing = await requestToPromise<StoredDeviceReadings | undefined>(
        store.get(aircraftId) as IDBRequest<StoredDeviceReadings | undefined>,
      );
      const merged: StoredDeviceReadings = {
        aircraftId,
        capturedAt,
        ...(existing?.escs !== undefined ? { escs: existing.escs } : {}),
        ...(existing?.rx !== undefined ? { rx: existing.rx } : {}),
        ...(existing?.diagnostics !== undefined ? { diagnostics: existing.diagnostics } : {}),
        ...(existing?.passthroughSelfRebootBuild !== undefined
          ? { passthroughSelfRebootBuild: existing.passthroughSelfRebootBuild }
          : {}),
        ...(patch.escs !== undefined ? { escs: patch.escs } : {}),
        ...(patch.rx !== undefined ? { rx: patch.rx } : {}),
        ...(patch.diagnostics !== undefined ? { diagnostics: patch.diagnostics } : {}),
        ...(patch.passthroughSelfRebootBuild !== undefined
          ? { passthroughSelfRebootBuild: patch.passthroughSelfRebootBuild }
          : {}),
      };
      await requestToPromise(store.put(merged));
    } finally {
      db.close();
    }
  }

  async forget(aircraftId: string): Promise<void> {
    const db = await this.openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      await requestToPromise(tx.objectStore(STORE_NAME).delete(aircraftId));
    } finally {
      db.close();
    }
  }
}
