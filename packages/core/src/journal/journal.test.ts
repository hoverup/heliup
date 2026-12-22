// SPDX-License-Identifier: GPL-3.0-only

/**
 * The journal store itself: append-only, content-addressed, and the shims that
 * make it invisible to every surface that predates it.
 */

import { describe, expect, it } from 'vitest';
import { Registry } from '../registry/registry.js';
import { MemoryRegistryStore } from '../registry/store.js';
import { loadManifest } from '../manifest/resolve.js';
import { FIXTURE_MANIFEST } from '../testing/fixtures.js';
import type { RegistryDoc, SettingsSnapshot } from '../registry/types.js';
import { fingerprintVersionReading, sha256HexOfText } from '../fingerprint/index.js';
import { MemoryByteStore } from './byteStore.js';
import { journalStatesFor } from './journal.js';

const manifest = loadManifest(FIXTURE_MANIFEST);

function fixedClock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
}

function counterIds(): (kind: string) => string {
  const counters = new Map<string, number>();
  return (kind) => {
    const next = (counters.get(kind) ?? 0) + 1;
    counters.set(kind, next);
    return `${kind}-${next}`;
  };
}

async function openRegistry(store = new MemoryRegistryStore()) {
  return {
    store,
    registry: await Registry.open(store, { now: fixedClock(), newId: counterIds(), manifest }),
  };
}

const DUMP = ['# Rotorflight 4.5.1', 'defaults nosave', 'set gov_headspeed = 2000', 'save'].join(
  '\n',
);

describe('journal append and query', () => {
  it('appends entries and lists them newest first, filtered by device and facet', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.appendJournal(aircraft.id, {
      device: 'esc-0',
      facet: 'firmware',
      cause: 'capture',
      provenance: 'read off the ESC',
      fingerprint: await fingerprintVersionReading('esc-0', '2.19'),
      content: { kind: 'none' },
      version: '2.19',
    });
    await registry.appendJournal(aircraft.id, {
      device: 'esc-0',
      facet: 'firmware',
      cause: 'write',
      provenance: 'heliup wrote it',
      fingerprint: await fingerprintVersionReading('esc-0', '2.20'),
      content: { kind: 'none' },
      version: '2.20',
    });
    await registry.appendJournal(aircraft.id, {
      device: 'esc-0',
      facet: 'settings',
      cause: 'capture',
      provenance: 'settings page',
      fingerprint: await fingerprintVersionReading('esc-0', 'settings'),
      content: { kind: 'none' },
    });

    const firmware = registry.journalEntries(aircraft.id, { device: 'esc-0', facet: 'firmware' });
    expect(firmware.map((entry) => entry.cause)).toEqual(['write', 'capture']);
    expect(registry.journalEntries(aircraft.id)).toHaveLength(3);
    expect(registry.journalEntries(aircraft.id, { facet: 'settings' })).toHaveLength(1);
  });

  it('refuses an append for a machine it has never met', async () => {
    const { registry } = await openRegistry();
    await expect(
      registry.appendJournal('nobody', {
        device: 'fc',
        facet: 'firmware',
        cause: 'write',
        provenance: 'x',
        fingerprint: await fingerprintVersionReading('fc', '4.6.0'),
        content: { kind: 'none' },
      }),
    ).rejects.toThrow('unknown machine');
  });

  it('pools text content by hash — one copy however many entries carry it', async () => {
    const { registry, store } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.addSnapshot(aircraft.id, { versions: {}, settingsDump: DUMP });
    await registry.addSnapshot(aircraft.id, { versions: {}, settingsDump: DUMP });
    const doc = (await store.load()) as RegistryDoc;
    const hash = await sha256HexOfText(DUMP);
    expect(Object.keys(doc.journal?.texts ?? {})).toEqual([hash]);
    expect(doc.journal?.texts[hash]).toBe(DUMP);
    // Both observations are recorded — one state observed twice is two
    // entries, one payload.
    expect(doc.journal?.entries.filter((e) => e.facet === 'settings')).toHaveLength(2);
  });

  it('groups same-state observations so the API says "same state", not duplicates', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const stateA = await fingerprintVersionReading('fc', 'A');
    const stateB = await fingerprintVersionReading('fc', 'B');
    for (const fingerprint of [stateA, stateA, stateB, stateA]) {
      await registry.appendJournal(aircraft.id, {
        device: 'fc',
        facet: 'settings',
        cause: 'capture',
        provenance: 'test',
        fingerprint,
        content: { kind: 'none' },
      });
    }
    const states = registry.journalStates(aircraft.id, 'fc', 'settings');
    // A, A, B, A is THREE states, newest first — the excursion through B is
    // history the journal must never collapse.
    expect(states.map((s) => s.observations.length)).toEqual([1, 1, 2]);
    expect(states[0]?.fingerprint.hex).toBe(stateA.hex);
    expect(states[1]?.fingerprint.hex).toBe(stateB.hex);
  });

  it('is append-only: entries survive a reopen verbatim and nothing rewrites them', async () => {
    const { registry, store } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const entry = await registry.appendJournal(aircraft.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'write',
      provenance: 'heliup wrote it',
      fingerprint: await fingerprintVersionReading('fc', '4.6.0'),
      content: { kind: 'none' },
      version: '4.6.0',
    });
    // Later, unrelated mutations…
    await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    await registry.addSnapshot(aircraft.id, { versions: {} });
    const { registry: reopened } = await openRegistry(store);
    const found = reopened
      .journalEntries(aircraft.id, { device: 'fc', facet: 'firmware' })
      .find((e) => e.id === entry.id);
    expect(found).toEqual(entry);
  });
});

describe('journal migration (adopt-on-open)', () => {
  /** A pre-journal document, as `JsonFileRegistryStore` would load one. */
  function legacyDoc(snapshots: SettingsSnapshot[]): RegistryDoc {
    return {
      schemaVersion: 1,
      aircraft: [
        {
          id: 'aircraft-legacy',
          name: 'Bench S2',
          stm32Uid: 'a'.repeat(24),
          devices: {},
          snapshots,
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
      ],
      radios: [],
      links: [],
    };
  }

  const CAPTURED: SettingsSnapshot = {
    id: 'snapshot-old-1',
    takenAt: '2026-08-01T10:00:00.000Z',
    baselineId: 'rf-2.2-stable',
    versions: { rotorflight: '4.5.1' },
    settingsDump: DUMP,
    note: 'known good',
  };
  // Dump-less, and predating fingerprints: nothing may be invented for it.
  const BARE: SettingsSnapshot = {
    id: 'snapshot-old-2',
    takenAt: '2026-08-02T10:00:00.000Z',
    versions: { rotorflight: '4.5.1' },
  };
  const IMPORTED: SettingsSnapshot = {
    id: 'snapshot-old-3',
    takenAt: '2026-08-03T10:00:00.000Z',
    versions: { rotorflight: '4.6.0' },
    settingsDump: 'mcu_id cccc',
    origin: 'import',
    identityVerified: false,
  };

  it('adopts every stored snapshot as a settings entry and rebuilds the view identically', async () => {
    const store = new MemoryRegistryStore();
    await store.save(legacyDoc([CAPTURED, BARE, IMPORTED]));
    const { registry } = await openRegistry(store);

    const entries = registry.journalEntries('aircraft-legacy', {
      device: 'fc',
      facet: 'settings',
    });
    expect(entries).toHaveLength(3);
    // Newest first; each keeps its own time, cause and record verbatim.
    expect(entries.map((e) => e.snapshot?.id)).toEqual([
      'snapshot-old-3',
      'snapshot-old-2',
      'snapshot-old-1',
    ]);
    expect(entries[0]?.cause).toBe('import');
    expect(entries[0]?.snapshot?.identityVerified).toBe(false);
    expect(entries[2]?.cause).toBe('capture');
    expect(entries[2]?.when).toBe('2026-08-01T10:00:00.000Z');
    expect(entries[2]?.snapshot?.baselineId).toBe('rf-2.2-stable');
    // The pre-fingerprint snapshot's OWN record stays without one — the
    // entry's identity is computed, the snapshot's fields are not invented.
    expect(entries[1]?.snapshot?.configFingerprint).toBeUndefined();
    expect(entries[1]?.fingerprint.hex).toMatch(/^[0-9a-f]{64}$/);

    // The read-through view is field-for-field what the old store held.
    expect(registry.getAircraft('aircraft-legacy').snapshots).toEqual([
      CAPTURED,
      BARE,
      IMPORTED,
    ]);
    expect(registry.getSnapshot('aircraft-legacy', 'snapshot-old-3').identityVerified).toBe(false);
  });

  it('is idempotent: reopening does not journal the same snapshot twice', async () => {
    const store = new MemoryRegistryStore();
    await store.save(legacyDoc([CAPTURED, IMPORTED]));
    const first = await openRegistry(store);
    // Persist the adoption, then open again.
    await first.registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    const second = await openRegistry(store);
    expect(
      second.registry.journalEntries('aircraft-legacy', { facet: 'settings' }),
    ).toHaveLength(2);
  });

  it('a document whose journal exists but whose view was lost gets it back from the journal', async () => {
    const store = new MemoryRegistryStore();
    await store.save(legacyDoc([CAPTURED]));
    const first = await openRegistry(store);
    await first.registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    const doc = (await store.load()) as RegistryDoc;
    // Simulate an older tool having stripped the view array.
    const legacy = doc.aircraft.find((a) => a.id === 'aircraft-legacy');
    if (legacy !== undefined) legacy.snapshots = [];
    await store.save(doc);
    const { registry } = await openRegistry(store);
    expect(registry.getAircraft('aircraft-legacy').snapshots).toEqual([CAPTURED]);
  });
});

describe('journal append points inside the registry', () => {
  it('addSnapshot appends a settings entry whose view snapshot reads through', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const snapshot = await registry.addSnapshot(aircraft.id, {
      baselineId: 'rf-2.2-stable',
      versions: { rotorflight: '4.5.1' },
      settingsDump: DUMP,
    });
    const [entry] = registry.journalEntries(aircraft.id, { device: 'fc', facet: 'settings' });
    expect(entry?.cause).toBe('capture');
    expect(entry?.snapshot?.id).toBe(snapshot.id);
    expect(entry?.fingerprint).toEqual(snapshot.configFingerprint);
    expect(entry?.content.kind).toBe('text');
    expect(registry.getSnapshot(aircraft.id, snapshot.id).settingsDump).toBe(DUMP);
  });

  it('an import is journalled as one, with its provenance metadata intact', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.addSnapshot(aircraft.id, {
      versions: {},
      settingsDump: 'mcu_id aaaa',
      origin: 'import',
      identityVerified: false,
    });
    const [entry] = registry.journalEntries(aircraft.id, { facet: 'settings' });
    expect(entry?.cause).toBe('import');
    expect(entry?.snapshot?.origin).toBe('import');
    expect(entry?.snapshot?.identityVerified).toBe(false);
  });

  it('a changed reading on re-detect appends an observed entry; a repeat appends nothing', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc-0', version: '2.20', source: 'msp' },
    ]);
    // First sight: nothing to differ from, nothing appended.
    expect(registry.journalEntries(aircraft.id, { device: 'esc-0' })).toHaveLength(0);

    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc-0', version: '2.19', source: 'msp' },
    ]);
    const entries = registry.journalEntries(aircraft.id, { device: 'esc-0', facet: 'firmware' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.cause).toBe('observed');
    expect(entries[0]?.version).toBe('2.19');
    expect(entries[0]?.provenance).toContain('2.20');

    // Same reading again: one state observed twice is not drift.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc-0', version: '2.19', source: 'msp' },
    ]);
    expect(registry.journalEntries(aircraft.id, { device: 'esc-0', facet: 'firmware' })).toHaveLength(
      1,
    );
  });

  it("heliup's own write is not drift: a re-detect matching the newest entry appends nothing", async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '4.5.1', source: 'msp' },
    ]);
    // heliup flashes 4.6.0 and records the write.
    await registry.appendJournal(aircraft.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'write',
      provenance: 'heliup wrote this artifact',
      fingerprint: await fingerprintVersionReading('fc', '4.6.0'),
      content: { kind: 'artifact', sha256: 'ab'.repeat(32) },
      version: '4.6.0',
    });
    // The post-flash re-detect confirms the version the write named.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
    ]);
    const causes = registry
      .journalEntries(aircraft.id, { device: 'fc', facet: 'firmware' })
      .map((entry) => entry.cause);
    expect(causes).toEqual(['write']);
  });

  it('pinning and releasing a device are journalled as pin entries', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.pinAircraftDevice(aircraft.id, 'esc-1', '2.19', 'tail misbehaves on 2.20');
    await registry.pinAircraftDevice(aircraft.id, 'esc-1', undefined);
    const entries = registry.journalEntries(aircraft.id, { device: 'esc-1' });
    expect(entries.map((e) => e.cause)).toEqual(['pin', 'pin']);
    expect(entries[1]?.version).toBe('2.19');
    expect(entries[1]?.note).toBe('tail misbehaves on 2.20');
    expect(entries[0]?.version).toBeUndefined();
  });

  it('applying a template journals one entry per slot it names a version for', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const template = manifest.latest('stable');
    expect(template).toBeDefined();
    if (template === undefined) return;
    await registry.applyAircraftTemplate(aircraft.id, template);
    const entries = registry
      .journalEntries(aircraft.id)
      .filter((entry) => entry.cause === 'template');
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.version).toBe(template.installTarget(deviceComponent(entry.device)));
      expect(entry.provenance).toContain(template.id);
    }
  });
});

describe('MemoryByteStore', () => {
  it('content-addresses: the same bytes are stored once, under their sha256', async () => {
    const store = new MemoryByteStore();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const first = await store.put(bytes);
    const second = await store.put(new Uint8Array([1, 2, 3, 4]));
    expect(second).toBe(first);
    expect(store.size).toBe(1);
    expect(await store.get(first)).toEqual(bytes);
    expect(await store.has(first)).toBe(true);
    expect(await store.get('0'.repeat(64))).toBeUndefined();
  });

  it('hands back copies, so a caller cannot mutate the stored object', async () => {
    const store = new MemoryByteStore();
    const hash = await store.put(new Uint8Array([9, 9]));
    const copy = await store.get(hash);
    copy![0] = 0;
    expect(await store.get(hash)).toEqual(new Uint8Array([9, 9]));
  });
});

describe('journalStatesFor over a raw doc', () => {
  it('tolerates an absent journal', () => {
    expect(journalStatesFor(undefined, 'm', 'fc', 'settings')).toEqual([]);
  });
});

/** The component a template pins for a device id — mirrors `deviceComponentOf`. */
function deviceComponent(device: string): 'rotorflight' | 'am32' | 'elrs' | 'edgetx' | 'lua-suite' {
  if (device === 'fc') return 'rotorflight';
  if (device === 'rx') return 'elrs';
  if (device === 'fw') return 'edgetx';
  if (device === 'sd') return 'lua-suite';
  if (device === 'rf') return 'elrs';
  return 'am32';
}
