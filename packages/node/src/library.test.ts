// SPDX-License-Identifier: GPL-3.0-only

/**
 * The library on THIS host: index in `<home>/registry.json`, bytes in
 * `<home>/objects/<sha256>` — the same two stores the journal uses, which is
 * the design. What is worth testing here is persistence across a reopen: a
 * process exits between an import and the flash that uses it, and the library
 * only earns its name if the entry and its bytes are both still there.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '@heliup/core';
import { importFirmwareFile } from '@heliup/flows';
import { FileByteStore, objectsPath } from './byteStore.js';
import { JsonFileRegistryStore } from './registryStore.js';

const homes: string[] = [];

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'heliup-library-'));
  homes.push(home);
  return home;
}

afterEach(async () => {
  while (homes.length > 0) await rm(homes.pop()!, { recursive: true, force: true });
});

/** A tiny raw binary the operator has to classify — the ask path. */
const BIN = new Uint8Array([0xe9, 1, 2, 3, 4, 5, 6, 7]);

describe('the library persists on a filesystem host', () => {
  it('entry and bytes both survive a reopen — a process exit is not a forgetting', async () => {
    const home = await tempHome();
    const registry = await Registry.open(new JsonFileRegistryStore(home));
    const imported = await importFirmwareFile({
      fileName: 'BFPV Nano 2G4RX 4.1.0.bin',
      bytes: BIN,
      registry,
      store: new FileByteStore(objectsPath(home)),
      askClass: async () => ({ component: 'elrs', targetKey: 'BFPV Nano 2G4RX' }),
    });
    expect(imported.existed).toBe(false);

    // A NEW process: new Registry over the same file, new store over the same
    // directory.
    const reopened = await Registry.open(new JsonFileRegistryStore(home));
    const entries = reopened.libraryEntries({ component: 'elrs' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.sha256).toBe(imported.entry.sha256);
    expect(entries[0]?.label).toBe('BFPV Nano 2G4RX 4.1.0.bin');
    const bytes = await new FileByteStore(objectsPath(home)).get(imported.entry.sha256);
    expect(bytes).toEqual(BIN);

    // And a re-import in the new process is the same entry observed twice.
    const again = await importFirmwareFile({
      fileName: 'renamed.bin',
      bytes: BIN,
      registry: reopened,
      store: new FileByteStore(objectsPath(home)),
      askClass: async () => ({ component: 'elrs', targetKey: 'BFPV Nano 2G4RX' }),
    });
    expect(again.existed).toBe(true);
    expect(reopened.libraryEntries()).toHaveLength(1);
  });
});
