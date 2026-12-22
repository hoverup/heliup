// SPDX-License-Identifier: GPL-3.0-only

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { Registry, emptyRegistryDoc } from '@heliup/core';
import { IdbRegistryStore } from './idbStore.js';

let dbCounter = 0;
const freshDbName = (): string => `heliup-test-${++dbCounter}`;

describe('IdbRegistryStore', () => {
  it('returns null before anything is saved', async () => {
    const store = new IdbRegistryStore(freshDbName());
    expect(await store.load()).toBeNull();
  });

  it('round-trips a registry document and decouples it from the source', async () => {
    const dbName = freshDbName();
    const doc = emptyRegistryDoc();
    await new IdbRegistryStore(dbName).save(doc);
    doc.aircraft.push({
      id: 'aircraft-mutated-later',
      name: 'should not appear',
      devices: {},
      snapshots: [],
      createdAt: 'x',
      updatedAt: 'x',
    });
    const loaded = await new IdbRegistryStore(dbName).load();
    expect(loaded).toEqual(emptyRegistryDoc());
  });

  it('persists registry mutations across reopen', async () => {
    const dbName = freshDbName();
    const registry = await Registry.open(new IdbRegistryStore(dbName));
    const aircraft = await registry.upsertAircraft({
      stm32Uid: 'CAFE0123BEEF4567DEADD00D',
      name: 'Goosky S2',
    });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '2.2.1', source: 'msp' },
    ]);

    const reopened = await Registry.open(new IdbRegistryStore(dbName));
    const found = reopened.findAircraftByUid('cafe0123beef4567deadd00d');
    expect(found?.name).toBe('Goosky S2');
    expect(found?.devices.fc?.version).toBe('2.2.1');
  });
});
