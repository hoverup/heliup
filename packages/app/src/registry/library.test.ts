// SPDX-License-Identifier: GPL-3.0-only

/**
 * The library on the BROWSER host: index in the IndexedDB registry document,
 * bytes in the `IdbByteStore` — the same two stores the journal uses. The
 * property under test is persistence across a "reload": new store instances
 * over the same databases still hold the entry and its bytes.
 */

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { Registry } from '@heliup/core';
import { importFirmwareFile } from '@heliup/flows';
import { IdbByteStore } from './byteStore.js';
import { IdbRegistryStore } from './idbStore.js';

let dbCounter = 0;
const freshNames = (): { registry: string; objects: string } => {
  dbCounter += 1;
  return { registry: `heliup-library-test-${dbCounter}`, objects: `heliup-library-objects-${dbCounter}` };
};

const BIN = new Uint8Array([0xe9, 9, 8, 7, 6, 5]);

describe('the library persists in the browser', () => {
  it('entry and bytes both survive new instances over the same databases', async () => {
    const names = freshNames();
    const registry = await Registry.open(new IdbRegistryStore(names.registry));
    const imported = await importFirmwareFile({
      fileName: 'BFPV Nano 2G4RX 4.1.0.bin',
      bytes: BIN,
      registry,
      store: new IdbByteStore(names.objects),
      askClass: async () => ({ component: 'elrs', targetKey: 'BFPV Nano 2G4RX' }),
    });
    expect(imported.existed).toBe(false);

    // A "reload": fresh instances, same databases.
    const reopened = await Registry.open(new IdbRegistryStore(names.registry));
    const entries = reopened.libraryEntries({ component: 'elrs' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.sha256).toBe(imported.entry.sha256);
    expect(await new IdbByteStore(names.objects).get(imported.entry.sha256)).toEqual(BIN);

    // Re-import after the reload: the same entry observed twice.
    const again = await importFirmwareFile({
      fileName: 'renamed.bin',
      bytes: BIN,
      registry: reopened,
      store: new IdbByteStore(names.objects),
      askClass: async () => ({ component: 'elrs', targetKey: 'BFPV Nano 2G4RX' }),
    });
    expect(again.existed).toBe(true);
    expect(reopened.libraryEntries()).toHaveLength(1);
  });
});
