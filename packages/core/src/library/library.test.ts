// SPDX-License-Identifier: GPL-3.0-only

/**
 * The library: one classed index of every image heliup can write.
 *
 * The properties worth pinning are the boundary ones. A manifest artifact is a
 * VIEW and never a stored entry (a persisted copy of the knowledge base is a
 * copy that goes stale); the index is content-addressed, so a hash imported
 * twice is ONE entry observed twice and the API says so; and a promotion is an
 * index entry over bytes the journal already holds, never a copy.
 */

import { describe, expect, it } from 'vitest';
import { MemoryRegistryStore } from '../registry/store.js';
import { Registry } from '../registry/registry.js';
import { loadManifest } from '../manifest/resolve.js';
import { escApplicationFingerprint, sha256Hex } from '../fingerprint/index.js';
import { FIXTURE_MANIFEST, FIXTURE_SHA } from '../testing/fixtures.js';
import { libraryView, manifestLibraryEntries } from './library.js';
import type { LibraryProvenance } from './types.js';

const manifest = loadManifest(FIXTURE_MANIFEST);

const OPERATOR: LibraryProvenance = { kind: 'operator-file', fileName: 'mine.hex' };

async function openRegistry(store = new MemoryRegistryStore()): Promise<Registry> {
  return Registry.open(store);
}

describe('the manifest view', () => {
  it('lists every pinned target artifact as a library entry, with its baseline version', () => {
    const view = manifestLibraryEntries(manifest);
    const goosky = view.filter(
      (entry) =>
        entry.deviceClass.component === 'rotorflight' && entry.deviceClass.targetKey === 'GOOSKY_S2',
    );
    // Two baselines pin two DIFFERENT hashes for the same target: two entries.
    expect(goosky).toHaveLength(2);
    expect(goosky[0]?.provenance.kind).toBe('manifest');
    expect(goosky.map((entry) => entry.version).sort()).toEqual(['2.1.2', '2.2.1']);
    // The label is the artifact's own filename — the thing an operator recognises.
    expect(goosky.map((entry) => entry.label)).toContain('rotorflight-2.2.1-goosky-s2.hex');
  });

  it('carries no addedAt — the manifest is knowledge, not a record of an import', () => {
    for (const entry of manifestLibraryEntries(manifest)) {
      expect(entry.addedAt).toBeUndefined();
    }
  });
});

describe('importing into the index', () => {
  it('REFUSES manifest provenance: a manifest entry is a view, never a stored copy', async () => {
    const registry = await openRegistry();
    await expect(
      registry.addLibraryEntry({
        deviceClass: { component: 'rotorflight', targetKey: 'STM32F405' },
        sha256: 'c'.repeat(64),
        bytes: 100,
        label: 'nope.hex',
        provenance: { kind: 'manifest' },
      }),
    ).rejects.toThrow(/view of the manifest/);
    expect(registry.libraryEntries()).toHaveLength(0);
  });

  it('dedupes on the hash: the same bytes imported twice are ONE entry, observed twice', async () => {
    const registry = await openRegistry();
    const sha256 = await sha256Hex(new Uint8Array([1, 2, 3]));
    const first = await registry.addLibraryEntry({
      deviceClass: { component: 'am32', targetKey: 'GOOSKY_3S_F421' },
      sha256,
      bytes: 3,
      label: 'AM32_GOOSKY_3S_F421_2.20.hex',
      version: '2.20',
      provenance: OPERATOR,
    });
    const second = await registry.addLibraryEntry({
      deviceClass: { component: 'am32', targetKey: 'GOOSKY_3S_F421' },
      sha256,
      bytes: 3,
      label: 'renamed-copy.hex',
      provenance: { kind: 'operator-file', fileName: 'renamed-copy.hex' },
    });
    expect(first.existed).toBe(false);
    expect(second.existed).toBe(true);
    // The first observation named it; a second import is not a rename.
    expect(second.entry.label).toBe('AM32_GOOSKY_3S_F421_2.20.hex');
    expect(registry.libraryEntries()).toHaveLength(1);
  });

  it('persists: a reopened registry still holds the entry', async () => {
    const store = new MemoryRegistryStore();
    const registry = await openRegistry(store);
    await registry.addLibraryEntry({
      deviceClass: { component: 'rotorflight', targetKey: 'STM32F405' },
      sha256: 'd'.repeat(64),
      bytes: 512 * 1024,
      startAddress: 0x08000000,
      label: 'rotorflight_4.6.0_STM32F405.hex',
      provenance: OPERATOR,
    });
    const reopened = await openRegistry(store);
    const entries = reopened.libraryEntries({ component: 'rotorflight' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.startAddress).toBe(0x08000000);
  });
});

describe('the merged view', () => {
  it('shows manifest entries first, then stored ones, folding a stored copy of a pin away', async () => {
    const registry = await openRegistry();
    // A stored operator file whose hash equals a manifest pin: same bytes, one row.
    await registry.addLibraryEntry({
      deviceClass: { component: 'rotorflight', targetKey: 'GOOSKY_S2' },
      sha256: FIXTURE_SHA,
      bytes: 10,
      label: 'my-own-copy.hex',
      provenance: OPERATOR,
    });
    await registry.addLibraryEntry({
      deviceClass: { component: 'am32', targetKey: 'GOOSKY_3S_F421' },
      sha256: 'e'.repeat(64),
      bytes: 27648,
      label: 'AM32_GOOSKY_3S_F421_2.19.hex',
      provenance: OPERATOR,
    });
    const view = libraryView(manifest, { entries: [...registry.libraryEntries()].reverse() });
    const hashes = view.map((entry) => entry.sha256);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(view.some((entry) => entry.label === 'my-own-copy.hex')).toBe(false);
    expect(view.some((entry) => entry.label === 'AM32_GOOSKY_3S_F421_2.19.hex')).toBe(true);
  });
});

describe('promotion from the journal', () => {
  async function journalledBackup(registry: Registry, aircraftId: string, sha256: string) {
    return registry.appendJournal(aircraftId, {
      device: 'esc-1',
      facet: 'firmware',
      cause: 'capture',
      provenance: 'the application region read back off the ESC, before a write',
      fingerprint: escApplicationFingerprint({ sha256, bytes: 27648, startAddress: 0x1000 }),
      content: { kind: 'bytes', sha256, bytes: 27648 },
      version: '2.20',
      escBackup: {
        id: 'backup-1',
        escIndex: 1,
        startAddress: 0x1000,
        signature: 0x1f06,
        escName: 'GOOSKY_3S_F421',
        version: '2.20',
        sha256,
        settingsSha256: '1'.repeat(64),
        nameBlockSha256: '2'.repeat(64),
      },
    });
  }

  it('is an index entry over the journal’s bytes — class from the backup’s own name block', async () => {
    const registry = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const sha256 = await sha256Hex(new Uint8Array([9, 9, 9]));
    const entry = await journalledBackup(registry, aircraft.id, sha256);
    const promoted = await registry.promoteJournalEntryToLibrary(aircraft.id, entry.id);
    expect(promoted.existed).toBe(false);
    expect(promoted.entry.deviceClass).toEqual({ component: 'am32', targetKey: 'GOOSKY_3S_F421' });
    expect(promoted.entry.sha256).toBe(sha256);
    expect(promoted.entry.version).toBe('2.20');
    expect(promoted.entry.provenance).toEqual({
      kind: 'promoted-backup',
      machineId: aircraft.id,
      device: 'esc-1',
      journalEntryId: entry.id,
    });
    // Promoting again is the same entry observed twice.
    const again = await registry.promoteJournalEntryToLibrary(aircraft.id, entry.id);
    expect(again.existed).toBe(true);
    expect(registry.libraryEntries()).toHaveLength(1);
  });

  it('refuses a non-firmware entry, an entry with no stored bytes, and a class it cannot derive', async () => {
    const registry = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    const settings = await registry.appendJournal(aircraft.id, {
      device: 'esc-1',
      facet: 'settings',
      cause: 'capture',
      provenance: 'the settings page read back off the ESC',
      fingerprint: escApplicationFingerprint({ sha256: '3'.repeat(64), bytes: 1024, startAddress: 0x7c00 }),
      content: { kind: 'bytes', sha256: '3'.repeat(64), bytes: 1024 },
    });
    await expect(
      registry.promoteJournalEntryToLibrary(aircraft.id, settings.id),
    ).rejects.toThrow(/only firmware/);

    const event = await registry.appendJournal(aircraft.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'pin',
      provenance: 'the operator pinned this device',
      fingerprint: escApplicationFingerprint({ sha256: '4'.repeat(64), bytes: 0, startAddress: 0 }),
      content: { kind: 'none' },
    });
    await expect(registry.promoteJournalEntryToLibrary(aircraft.id, event.id)).rejects.toThrow(
      /nothing to promote/,
    );

    const anonymous = await registry.appendJournal(aircraft.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'write',
      provenance: 'a write with stored bytes but no self-naming target',
      fingerprint: escApplicationFingerprint({ sha256: '5'.repeat(64), bytes: 4, startAddress: 0 }),
      content: { kind: 'bytes', sha256: '5'.repeat(64), bytes: 4 },
    });
    await expect(
      registry.promoteJournalEntryToLibrary(aircraft.id, anonymous.id),
    ).rejects.toThrow(/refusing to guess/);
    // ...and the SAME entry promotes fine once the caller states the class.
    const stated = await registry.promoteJournalEntryToLibrary(aircraft.id, anonymous.id, {
      deviceClass: { component: 'rotorflight', targetKey: 'STM32F405' },
      label: 'the build that was on the bench FC',
    });
    expect(stated.entry.deviceClass.targetKey).toBe('STM32F405');
  });
});
