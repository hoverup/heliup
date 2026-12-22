// SPDX-License-Identifier: GPL-3.0-only

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { IdbEscBackupStore, type StoredEscBackup } from './escBackups.js';

let counter = 0;
const freshDb = (): string => `heliup-esc-test-${++counter}`;

const backup = (over: Partial<StoredEscBackup> = {}): StoredEscBackup => ({
  id: 'esc-backup-1',
  aircraftId: 'aircraft-1',
  escIndex: 0,
  takenAt: '2026-08-04T18:00:00.000Z',
  startAddress: 0x1000,
  signature: 0x1f06,
  mcu: 'STM32F051',
  escName: 'GOOSKY_3S_F421',
  version: '2.20',
  sha256: 'b4a7457b',
  application: Uint8Array.from({ length: 512 }, (_, i) => i & 0xff),
  settings: Uint8Array.from({ length: 0xb8 }, (_, i) => (i * 3) & 0xff),
  nameBlock: new Uint8Array(32),
  ...over,
});

describe('IdbEscBackupStore', () => {
  it('round-trips a backup byte for byte', async () => {
    const store = new IdbEscBackupStore(freshDb());
    const original = backup();
    await store.put(original);
    const read = await store.get('esc-backup-1');
    expect(read).toBeDefined();
    // The whole point of the store: what comes back must be able to be
    // written back to an ESC unchanged.
    expect([...read!.application]).toEqual([...original.application]);
    expect([...read!.settings]).toEqual([...original.settings]);
    expect(read!.sha256).toBe('b4a7457b');
    expect(read!.mcu).toBe('STM32F051');
  });

  it('does not persist the whole buffer behind a subarray', async () => {
    const store = new IdbEscBackupStore(freshDb());
    const big = Uint8Array.from({ length: 4096 }, (_, i) => i & 0xff);
    await store.put(backup({ application: big.subarray(0, 16) }));
    const read = await store.get('esc-backup-1');
    expect(read!.application).toHaveLength(16);
  });

  it('lists an aircraft s backups newest first', async () => {
    const store = new IdbEscBackupStore(freshDb());
    await store.put(backup({ id: 'a', takenAt: '2026-08-01T00:00:00.000Z' }));
    await store.put(backup({ id: 'b', takenAt: '2026-08-03T00:00:00.000Z' }));
    await store.put(backup({ id: 'c', takenAt: '2026-08-02T00:00:00.000Z' }));
    const list = await store.list('aircraft-1');
    expect(list.map((entry) => entry.id)).toEqual(['b', 'c', 'a']);
  });

  it('keeps aircraft apart', async () => {
    const store = new IdbEscBackupStore(freshDb());
    await store.put(backup({ id: 'mine' }));
    await store.put(backup({ id: 'theirs', aircraftId: 'aircraft-2' }));
    expect((await store.list('aircraft-1')).map((e) => e.id)).toEqual(['mine']);
    expect((await store.list('aircraft-2')).map((e) => e.id)).toEqual(['theirs']);
  });

  it('keeps both ESCs of one aircraft', async () => {
    // A heli has a main and a motorised tail; a store that overwrote one with
    // the other would leave half the aircraft unrecoverable.
    const store = new IdbEscBackupStore(freshDb());
    await store.put(backup({ id: 'esc0', escIndex: 0 }));
    await store.put(backup({ id: 'esc1', escIndex: 1 }));
    const list = await store.list('aircraft-1');
    expect(list.map((entry) => entry.escIndex).sort()).toEqual([0, 1]);
  });

  it('returns undefined for a backup that is not there', async () => {
    const store = new IdbEscBackupStore(freshDb());
    expect(await store.get('missing')).toBeUndefined();
    expect(await store.list('nobody')).toEqual([]);
  });
});
