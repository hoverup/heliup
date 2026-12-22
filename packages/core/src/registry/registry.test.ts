// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { fingerprintLuaSuite } from '../fingerprint/index.js';
import { Registry, UnknownEntityError } from './registry.js';
import { MemoryRegistryStore } from './store.js';
import { loadManifest } from '../manifest/resolve.js';
import { FIXTURE_MANIFEST } from '../testing/fixtures.js';
import type { RegistryDoc } from './types.js';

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

describe('Registry aircraft', () => {
  it('anchors identity to the STM32 uid across upserts', async () => {
    const { registry } = await openRegistry();
    const first = await registry.upsertAircraft({ stm32Uid: 'ABCDEF0123456789ABCDEF01', name: 'S2' });
    const second = await registry.upsertAircraft({
      stm32Uid: 'abcdef0123456789abcdef01',
      hardwareTarget: 'GOOSKY_S2',
    });
    expect(second.id).toBe(first.id);
    expect(second.stm32Uid).toBe('abcdef0123456789abcdef01');
    expect(second.name).toBe('S2');
    expect(second.hardwareTarget).toBe('GOOSKY_S2');
    expect(registry.listAircraft()).toHaveLength(1);
  });

  it('remembers the board identity, for the moment the board cannot say it', async () => {
    // `MSP_BOARD_INFO`'s two halves are persisted so a DFU recovery — a board
    // with no firmware, answering no MSP — can still name its board config.
    const { registry } = await openRegistry();
    const first = await registry.upsertAircraft({
      stm32Uid: 'a'.repeat(24),
      boardName: 'GOOSKY_F4MINI',
      manufacturerId: 'GSKY',
    });
    expect(first.boardName).toBe('GOOSKY_F4MINI');
    expect(first.manufacturerId).toBe('GSKY');
    // A later upsert that carries neither must not erase what is remembered.
    const second = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    expect(second.boardName).toBe('GOOSKY_F4MINI');
    expect(second.manufacturerId).toBe('GSKY');
  });

  it('creates separate aircraft for separate uids', async () => {
    const { registry } = await openRegistry();
    await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    expect(registry.listAircraft()).toHaveLength(2);
  });

  it('renames aircraft and radios and rejects blank names', async () => {
    const { registry } = await openRegistry();
    const ac = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24), name: 'Old AC' });
    const renamedAc = await registry.renameAircraft(ac.id, '  New AC  ');
    expect(renamedAc.name).toBe('New AC');
    expect(registry.getAircraft(ac.id).name).toBe('New AC');
    await expect(registry.renameAircraft(ac.id, '   ')).rejects.toThrow(/empty/);

    const radio = await registry.upsertRadio({ edgetxSerial: 'TX-1', name: 'Old TX' });
    const renamedRadio = await registry.renameRadio(radio.id, '  New TX  ');
    expect(renamedRadio.name).toBe('New TX');
    expect(registry.getRadio(radio.id).name).toBe('New TX');
    await expect(registry.renameRadio(radio.id, '')).rejects.toThrow(/empty/);
  });

  it('preserves library pins when applying a template', async () => {
    const { registry } = await openRegistry();
    const ac = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24), name: 'Lib Heli' });
    const { entry } = await registry.addLibraryEntry({
      deviceClass: { component: 'am32', targetKey: 'GOOSKY_3S_F421' },
      sha256: 'c'.repeat(64),
      bytes: 1024,
      label: 'custom.hex',
      version: '2.20',
      provenance: { kind: 'operator-file', fileName: 'custom.hex' },
    });
    await registry.pinAircraftDeviceToLibrary(ac.id, 'esc-0', entry);
    await registry.applyAircraftTemplate(ac.id, manifest.baselines[0]);
    const intent = registry.getAircraft(ac.id).intents?.['esc-0'];
    expect(intent?.kind).toBe('library');
    if (intent?.kind === 'library') {
      expect(intent.sha256).toBe('c'.repeat(64));
    }
  });

  it('records detections and reports changes (component swap signal)', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const initial = await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '2.1.0', source: 'msp' },
      { device: 'esc', version: '4.4.0', source: 'msp' },
    ]);
    expect(initial).toEqual([
      { device: 'fc', component: 'rotorflight', version: '2.1.0' },
      { device: 'esc', component: 'am32', version: '4.4.0' },
    ]);

    const rescan = await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '2.1.0', source: 'msp' },
      { device: 'esc', version: '4.2.0', source: 'msp' },
    ]);
    expect(rescan).toEqual([
      { device: 'esc', component: 'am32', previousVersion: '4.4.0', version: '4.2.0' },
    ]);
    expect(registry.getAircraft(aircraft.id).devices.esc?.version).toBe('4.2.0');
  });

  it('keeps the firmware name an ESC reports, so a factory build can be told apart', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc', version: '2.16', source: 'msp', firmwareName: 'GSK_3S_F421' },
    ]);
    expect(registry.getAircraft(aircraft.id).devices.esc).toMatchObject({
      version: '2.16',
      firmwareName: 'GSK_3S_F421',
    });
    // A reading that names nothing does not carry an old name forward: the name
    // describes THIS reading, and a re-flash may have changed it.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc', version: '2.20', source: 'msp' },
    ]);
    expect(registry.getAircraft(aircraft.id).devices.esc?.firmwareName).toBeUndefined();
  });

  it('reconciles collective esc with per-ESC detections and clears it when they disagree', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });

    // Agreeing per-ESC readings populate collective `esc`.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc-0', version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
      { device: 'esc-1', version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    expect(registry.getAircraft(aircraft.id).devices.esc).toMatchObject({
      version: '2.20',
      source: 'msp',
      firmwareName: 'GOOSKY_3S_F421',
    });

    // Diverging per-ESC readings clear stale collective `esc`.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc-0', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
      { device: 'esc-1', version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    const mixed = registry.getAircraft(aircraft.id).devices;
    expect(mixed['esc-0']?.version).toBe('2.22');
    expect(mixed['esc-1']?.version).toBe('2.20');
    expect(mixed.esc).toBeUndefined();
  });

  it('does not log observed firmware drift when sd detection matches a newer packages journal entry', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    await registry.recordRadioDetection(radio.id, [{ device: 'sd', version: '2.2.1', source: 'sd' }]);
    await registry.appendJournal(radio.id, {
      device: 'sd',
      facet: 'packages',
      cause: 'write',
      provenance: 'installed Lua suite 2.3.0',
      fingerprint: await fingerprintLuaSuite([]),
      content: { kind: 'none' },
      version: '2.3.0',
    });
    await registry.recordRadioDetection(radio.id, [{ device: 'sd', version: '2.3.0', source: 'sd' }]);
    expect(registry.getRadio(radio.id).devices.sd?.version).toBe('2.3.0');
    expect(
      registry.journalEntries(radio.id, { device: 'sd', facet: 'firmware' }).filter((e) => e.cause === 'observed'),
    ).toHaveLength(0);
  });

  it('stores snapshots and lists them newest-first', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const first = await registry.addSnapshot(aircraft.id, {
      baselineId: 'rf-2.1-stable',
      versions: { rotorflight: '2.1.0' },
      settingsDump: 'diff all\nset rate = 1',
    });
    const second = await registry.addSnapshot(aircraft.id, {
      baselineId: 'rf-2.2-stable',
      versions: { rotorflight: '2.2.1' },
    });
    expect(registry.listSnapshots(aircraft.id).map((s) => s.id)).toEqual([second.id, first.id]);
    expect(registry.getSnapshot(aircraft.id, first.id).settingsDump).toContain('diff all');
    expect(() => registry.getSnapshot(aircraft.id, 'missing')).toThrow(UnknownEntityError);
  });

  it('records where an imported dump came from and whether its identity checked out', async () => {
    const { registry, store } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    const captured = await registry.addSnapshot(aircraft.id, { versions: {} });
    const imported = await registry.addSnapshot(aircraft.id, {
      versions: { rotorflight: '4.5.1' },
      settingsDump: 'mcu_id bbbb',
      note: 'imported from s2-backup.txt',
      origin: 'import',
      identityVerified: true,
    });
    // Absent origin means capture: every snapshot predating imports was one.
    expect(captured.origin).toBeUndefined();
    expect(imported.origin).toBe('import');
    expect(imported.identityVerified).toBe(true);
    // Provenance has to survive a reload — it is what warns before a restore.
    const { registry: reopened } = await openRegistry(store);
    expect(reopened.getSnapshot(aircraft.id, imported.id).origin).toBe('import');
  });
});

describe('Registry radios and links', () => {
  it('matches radios by EdgeTX serial, then by SD id file', async () => {
    const { registry } = await openRegistry();
    const bySerial = await registry.upsertRadio({ edgetxSerial: 'TX15S-001', name: 'TX15S' });
    const again = await registry.upsertRadio({ edgetxSerial: 'TX15S-001', sdId: 'sd-42' });
    expect(again.id).toBe(bySerial.id);
    const bySd = await registry.upsertRadio({ sdId: 'sd-42' });
    expect(bySd.id).toBe(bySerial.id);
    expect(registry.listRadios()).toHaveLength(1);
  });

  it('links radios and aircraft many-to-many, idempotently', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    const a = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24), name: 'A' });
    const b = await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24), name: 'B' });
    await registry.link(radio.id, a.id);
    await registry.link(radio.id, a.id);
    await registry.link(radio.id, b.id);
    expect(registry.aircraftLinkedTo(radio.id).map((x) => x.name)).toEqual(['A', 'B']);
    expect(registry.radiosLinkedTo(a.id)).toHaveLength(1);
    await registry.unlink(radio.id, a.id);
    expect(registry.aircraftLinkedTo(radio.id).map((x) => x.name)).toEqual(['B']);
  });

  /**
   * A RADIO TAKES A TEMPLATE IN ITS OWN RIGHT, exactly as an aircraft does.
   *
   * This replaced `pinnedBaselineIdsLinkedTo`, which derived a radio's baseline
   * from the helicopters linked to it. That modelled a coupling that does not
   * exist — a transmitter is set up on its own and bound in the field, to a new
   * airframe or to somebody else's — and because nothing ever created a link it
   * answered for no radio at all.
   */
  it('applies a template to a radio, independently of any aircraft', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));
    await registry.link(radio.id, aircraft.id);

    // Linked to a helicopter on rf-2.2-stable, and still untouched: the link
    // says nothing about which template this handset takes.
    expect(registry.getRadio(radio.id).appliedTemplate).toBeUndefined();
    expect(registry.getRadio(radio.id).intents ?? {}).toEqual({});

    await registry.applyRadioTemplate(radio.id, manifest.baseline('rf-2.3-preview'));
    expect(registry.getRadio(radio.id).appliedTemplate?.templateId).toBe('rf-2.3-preview');
    // The handset's class slots carry COPIES of what the template installs —
    // and only where it installs something concrete: `edgetx: >=2.10` is a
    // range, so no intent is materialised for the handset firmware.
    expect(registry.getRadio(radio.id).intents?.sd).toMatchObject({
      kind: 'desired',
      version: '2.3.0-RC2',
      templateId: 'rf-2.3-preview',
    });
    expect(registry.getRadio(radio.id).intents?.fw).toBeUndefined();
    // ...and the aircraft's intents are untouched by the radio's.
    expect(registry.getAircraft(aircraft.id).appliedTemplate?.templateId).toBe('rf-2.2-stable');
  });

  it('pins ONE DEVICE, and releasing leaves no trace of it', async () => {
    // *"pin tail if the new firmware has issue"*. Per DEVICE, never per
    // component: a helicopter has two ESCs and one `am32`, so a component-keyed
    // pin would hold both motors and the request could not be expressed.
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.pinAircraftDevice(aircraft.id, 'esc-1', '2.19', 'tail wags on 2.20');

    const intents = registry.getAircraft(aircraft.id).intents!;
    expect(intents['esc-1']).toMatchObject({
      kind: 'pinned',
      version: '2.19',
      note: 'tail wags on 2.20',
    });
    // The main ESC shares the component and is untouched.
    expect(intents['esc-0']).toBeUndefined();

    // RELEASING DELETES. An absent intent and a released pin over nothing are
    // the same state, and two spellings of one state is how a surface comes to
    // draw a pin nobody holds.
    await registry.pinAircraftDevice(aircraft.id, 'esc-1', undefined);
    expect(registry.getAircraft(aircraft.id).intents).toEqual({});
  });

  it('a pin displaces a desired intent and releasing restores it', async () => {
    // Releasing a pin has to land the device back on its template's intention
    // — that is what deleting a `DevicePin` meant when the baseline was a
    // standing per-machine state, and the bench ladder depends on it.
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));
    expect(registry.getAircraft(aircraft.id).intents?.fc).toMatchObject({
      kind: 'desired',
      version: '2.2.1',
    });

    await registry.pinAircraftDevice(aircraft.id, 'fc', '2.1.2', 'held back');
    expect(registry.getAircraft(aircraft.id).intents?.fc).toMatchObject({
      kind: 'pinned',
      version: '2.1.2',
      displaced: { kind: 'desired', version: '2.2.1', templateId: 'rf-2.2-stable' },
    });

    await registry.pinAircraftDevice(aircraft.id, 'fc', undefined);
    expect(registry.getAircraft(aircraft.id).intents?.fc).toMatchObject({
      kind: 'desired',
      version: '2.2.1',
      templateId: 'rf-2.2-stable',
    });
  });

  it('pins a device to a LIBRARY artifact and releasing restores displaced desire', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));

    const entry = {
      sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
      version: '4.6.0',
      label: 'patched.hex',
    };
    await registry.pinAircraftDeviceToLibrary(aircraft.id, 'fc', entry, 'patched build');

    expect(registry.getAircraft(aircraft.id).intents?.fc).toMatchObject({
      kind: 'library',
      sha256: entry.sha256,
      version: '4.6.0',
      label: 'patched.hex',
      note: 'patched build',
      displaced: { kind: 'desired', version: '2.2.1', templateId: 'rf-2.2-stable' },
    });

    // Releasing the library pin restores the displaced desired intent
    await registry.pinAircraftDevice(aircraft.id, 'fc', undefined);
    expect(registry.getAircraft(aircraft.id).intents?.fc).toMatchObject({
      kind: 'desired',
      version: '2.2.1',
      templateId: 'rf-2.2-stable',
    });
  });


  it('re-applying a template refreshes desires and never overwrites a pin', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.pinAircraftDevice(aircraft.id, 'fc', '2.1.2', 'held back');
    await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));

    const fc = registry.getAircraft(aircraft.id).intents?.fc;
    // The pin survives — it is the operator's — and the template's desire is
    // remembered behind it, so a release lands on THIS template.
    expect(fc).toMatchObject({ kind: 'pinned', version: '2.1.2' });
    expect(fc?.kind === 'pinned' ? fc.displaced : undefined).toMatchObject({
      version: '2.2.1',
      templateId: 'rf-2.2-stable',
    });
  });

  it('clears intents when applying no template, keeping pins', async () => {
    const { registry } = await openRegistry();
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));
    await registry.pinAircraftDevice(aircraft.id, 'esc-1', '2.19');
    await registry.applyAircraftTemplate(aircraft.id, undefined);

    const updated = registry.getAircraft(aircraft.id);
    expect(updated.appliedTemplate).toBeUndefined();
    expect(updated.intents?.fc).toBeUndefined();
    expect(updated.intents?.esc).toBeUndefined();
    // The per-ESC pin is the operator's and survives the clear.
    expect(updated.intents?.['esc-1']).toMatchObject({ kind: 'pinned', version: '2.19' });
  });

  it('gives a handset the same per-device pin, meaning the same thing', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    await registry.pinRadioDevice(radio.id, 'sd', '2.2.1');
    const intent = registry.getRadio(radio.id).intents?.sd;
    expect(intent).toMatchObject({ kind: 'pinned', version: '2.2.1' });
  });

  it('clears a radio template when given undefined, like an aircraft', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    await registry.applyRadioTemplate(radio.id, manifest.baseline('rf-2.3-preview'));
    await registry.applyRadioTemplate(radio.id, undefined);
    expect(registry.getRadio(radio.id).appliedTemplate).toBeUndefined();
    expect(registry.getRadio(radio.id).intents).toEqual({});
  });

  it('rejects links to unknown entities', async () => {
    const { registry } = await openRegistry();
    const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
    await expect(registry.link(radio.id, 'aircraft-99')).rejects.toThrow(UnknownEntityError);
  });
});

describe('Registry persistence', () => {
  it('round-trips through the store', async () => {
    const store = new MemoryRegistryStore();
    {
      const registry = await Registry.open(store, {
        now: fixedClock(),
        newId: counterIds(),
        manifest,
      });
      const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24), name: 'Kept' });
      await registry.applyAircraftTemplate(aircraft.id, manifest.baseline('rf-2.2-stable'));
      const radio = await registry.upsertRadio({ edgetxSerial: 's1' });
      await registry.link(radio.id, aircraft.id);
    }
    const reopened = await Registry.open(store);
    expect(reopened.listAircraft()).toHaveLength(1);
    expect(reopened.listAircraft()[0]?.name).toBe('Kept');
    expect(reopened.listAircraft()[0]?.appliedTemplate?.templateId).toBe('rf-2.2-stable');
    expect(reopened.listAircraft()[0]?.intents?.fc).toMatchObject({
      kind: 'desired',
      version: '2.2.1',
    });
    expect(reopened.aircraftLinkedTo(reopened.listRadios()[0]!.id)).toHaveLength(1);
  });
});

describe('Registry read-compatibility with pre-baseline documents', () => {
  /**
   * A document written before the "set" → "baseline" rename, exactly as it
   * would still be sitting in somebody's IndexedDB.
   */
  function legacyDoc(): RegistryDoc {
    return {
      schemaVersion: 1,
      aircraft: [
        {
          id: 'aircraft-1',
          name: 'S2 Ultra',
          stm32Uid: 'a'.repeat(24),
          pinnedSetId: 'rf-2.2-stable',
          detected: {},
          snapshots: [
            {
              id: 'snapshot-1',
              takenAt: '2026-01-01T00:00:00.000Z',
              setId: 'rf-2.2-stable',
              versions: { rotorflight: '4.5.1' },
              settingsDump: 'diff all',
            },
          ],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      radios: [],
      links: [],
    } as unknown as RegistryDoc;
  }

  it('carries a legacy pinnedSetId through to materialised intents, and the snapshot setId onto its new name', async () => {
    // Without the shims BOTH are dropped in silence: the aircraft stops being
    // managed against anything, and `planRollback` — which resolves the flash
    // artifact from the snapshot's baseline and nothing else — can never put
    // this helicopter back.
    const store = new MemoryRegistryStore();
    await store.save(legacyDoc());
    const registry = await Registry.open(store, { manifest });

    const aircraft = registry.listAircraft()[0]!;
    expect(aircraft.appliedTemplate?.templateId).toBe('rf-2.2-stable');
    expect(aircraft.intents?.fc).toMatchObject({ kind: 'desired', version: '2.2.1' });
    expect(registry.listSnapshots(aircraft.id)[0]?.baselineId).toBe('rf-2.2-stable');
  });

  it('writes only the new names back, so the old spellings retire', async () => {
    const store = new MemoryRegistryStore();
    await store.save(legacyDoc());
    const registry = await Registry.open(store, { manifest });
    // Any mutation persists the whole document.
    await registry.applyAircraftTemplate('aircraft-1', manifest.baseline('rf-2.1-stable'));

    const saved = (await store.load()) as unknown as Record<string, unknown>;
    const text = JSON.stringify(saved);
    expect(text).not.toContain('pinnedSetId');
    expect(text).not.toContain('"setId"');
    expect(text).not.toContain('pinnedBaselineId');
    expect(text).toContain('baselineId');
    expect(text).toContain('"intents"');
  });

  it('REFUSES to materialise a pin naming a baseline this build does not ship', async () => {
    // The pin is the operator's data. Inventing versions for it would be worse
    // than keeping the old spelling until a build that knows it — so the
    // legacy field stays, un-adopted, and nothing else is touched.
    const store = new MemoryRegistryStore();
    const doc = legacyDoc() as unknown as {
      aircraft: { pinnedBaselineId?: string; pinnedSetId?: string }[];
    };
    delete doc.aircraft[0]!.pinnedSetId;
    doc.aircraft[0]!.pinnedBaselineId = 'rf-9.9-unshipped';
    await store.save(doc as unknown as RegistryDoc);
    const registry = await Registry.open(store, { manifest });
    const aircraft = registry.listAircraft()[0]!;
    expect(aircraft.appliedTemplate).toBeUndefined();
    expect(aircraft.intents).toEqual({});
    expect((aircraft as { pinnedBaselineId?: string }).pinnedBaselineId).toBe('rf-9.9-unshipped');
  });
});

describe('Registry read-compatibility with component-keyed documents', () => {
  /**
   * A REAL pre-device-vocabulary document, exactly as `JsonFileRegistryStore`
   * or IndexedDB would still hold it: `detected` keyed by COMPONENT, one `am32`
   * for however many ESCs are fitted, plus every other field the owner's bench
   * registry carries — snapshots, pins (baseline and per-device), a local
   * build, a radio with `sd`/`manual` readings, and a link.
   */
  function componentKeyedDoc(): RegistryDoc {
    return {
      schemaVersion: 1,
      aircraft: [
        {
          id: 'aircraft-1',
          name: 'S2 Ultra',
          stm32Uid: 'a'.repeat(24),
          hardwareTarget: 'STM32F405',
          boardName: 'GOOSKY_F4MINI',
          manufacturerId: 'GSKY',
          pinnedBaselineId: 'rf-2.2-stable',
          localBuild: {
            flashedAt: '2026-08-01T00:00:00.000Z',
            fileName: 'my-fork.hex',
            sha256: 'c'.repeat(64),
            sizeBytes: 500000,
            reportedVersion: '4.6.0',
            gitRevision: 'deadbee',
          },
          devicePins: {
            'esc-1': { version: '2.19', pinnedAt: '2026-08-06T00:00:00.000Z', note: 'tail' },
          },
          detected: {
            rotorflight: { version: '4.5.1', source: 'msp', detectedAt: '2026-08-05T00:00:00.000Z' },
            am32: { version: '2.20', source: 'msp', detectedAt: '2026-08-05T00:00:01.000Z' },
            elrs: { version: '4.1.0', source: 'msp', detectedAt: '2026-08-05T00:00:02.000Z' },
          },
          snapshots: [
            {
              id: 'snapshot-1',
              takenAt: '2026-08-05T00:00:00.000Z',
              baselineId: 'rf-2.2-stable',
              versions: { rotorflight: '4.5.1', am32: '2.20', elrs: '4.1.0' },
              settingsDump: 'diff all\nset gov_headspeed = 4400',
            },
          ],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-05T00:00:00.000Z',
        },
      ],
      radios: [
        {
          id: 'radio-1',
          name: 'TX16S',
          edgetxSerial: 'tx16s-1',
          pinnedBaselineId: 'rf-2.3',
          detected: {
            edgetx: { version: '2.10.1', source: 'manual', detectedAt: '2026-08-02T00:00:00.000Z' },
            'lua-suite': { version: '2.2.1', source: 'sd', detectedAt: '2026-08-02T00:00:01.000Z' },
          },
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-02T00:00:00.000Z',
        },
      ],
      links: [{ radioId: 'radio-1', aircraftId: 'aircraft-1' }],
    } as unknown as RegistryDoc;
  }

  it('seeds per-device records and DROPS NOTHING ELSE from the document', async () => {
    const store = new MemoryRegistryStore();
    await store.save(componentKeyedDoc());
    const registry = await Registry.open(store, { manifest });

    const aircraft = registry.listAircraft()[0]!;
    // The FC's and receiver's readings really were those devices' own, so they
    // keep their versions AND their sources.
    expect(aircraft.devices.fc).toEqual({
      version: '4.5.1',
      source: 'msp',
      detectedAt: '2026-08-05T00:00:00.000Z',
    });
    expect(aircraft.devices.rx).toEqual({
      version: '4.1.0',
      source: 'msp',
      detectedAt: '2026-08-05T00:00:02.000Z',
    });
    // The single stored `am32` number stood for however many ESCs are fitted,
    // so it lands on the COLLECTIVE `esc` record marked `remembered` — seeding
    // `esc-0`/`esc-1` would invent 4-way addresses the document never held.
    expect(aircraft.devices.esc).toEqual({
      version: '2.20',
      source: 'remembered',
      detectedAt: '2026-08-05T00:00:01.000Z',
    });
    expect(aircraft.devices['esc-0']).toBeUndefined();

    // NOTHING ELSE DROPPED: the registry is data on real machines. The machine
    // pin becomes history plus MATERIALISED per-device intents — exactly the
    // intended column `managedBaseline()` used to produce from the pin: the
    // template's installTarget per class slot, and nothing for a component it
    // only ranges over.
    expect(aircraft.appliedTemplate?.templateId).toBe('rf-2.2-stable');
    expect(aircraft.intents?.fc).toMatchObject({
      kind: 'desired',
      version: '2.2.1',
      templateId: 'rf-2.2-stable',
    });
    expect(aircraft.intents?.esc).toMatchObject({ kind: 'desired', version: '4.5.1' });
    expect(aircraft.intents?.rx).toMatchObject({ kind: 'desired', version: '3.5.5' });
    // The per-device pin becomes a pinned intent, verbatim.
    expect(aircraft.intents?.['esc-1']).toMatchObject({
      kind: 'pinned',
      version: '2.19',
      note: 'tail',
    });
    expect(aircraft.localBuild?.gitRevision).toBe('deadbee');
    expect(aircraft.hardwareTarget).toBe('STM32F405');
    expect(aircraft.boardName).toBe('GOOSKY_F4MINI');
    expect(aircraft.snapshots).toHaveLength(1);
    expect(aircraft.snapshots[0]?.versions).toEqual({
      rotorflight: '4.5.1',
      am32: '2.20',
      elrs: '4.1.0',
    });
    expect(aircraft.snapshots[0]?.settingsDump).toContain('gov_headspeed');

    const radio = registry.listRadios()[0]!;
    expect(radio.devices.fw).toEqual({
      version: '2.10.1',
      source: 'manual',
      detectedAt: '2026-08-02T00:00:00.000Z',
    });
    expect(radio.devices.sd).toEqual({
      version: '2.2.1',
      source: 'sd',
      detectedAt: '2026-08-02T00:00:01.000Z',
    });
    // The radio's pin names a baseline the fixture manifest does NOT ship, so
    // the shim REFUSES to materialise it and keeps the legacy spelling for a
    // build that knows it — the operator's choice is never dropped.
    expect(radio.appliedTemplate).toBeUndefined();
    expect((radio as { pinnedBaselineId?: string }).pinnedBaselineId).toBe('rf-2.3');
    expect(registry.aircraftLinkedTo(radio.id)).toHaveLength(1);
  });

  it('writes only the device-keyed shape back, so `detected` retires', async () => {
    const store = new MemoryRegistryStore();
    await store.save(componentKeyedDoc());
    const registry = await Registry.open(store, { manifest });
    await registry.applyAircraftTemplate('aircraft-1', manifest.baseline('rf-2.1-stable'));

    const text = JSON.stringify(await store.load());
    expect(text).not.toContain('"detected"');
    expect(text).toContain('"devices"');
    // The adopted readings survive the rewrite.
    expect(text).toContain('"remembered"');
  });

  it('lets an already-migrated `devices` map win over a stale `detected`', async () => {
    const store = new MemoryRegistryStore();
    const doc = componentKeyedDoc() as unknown as {
      aircraft: { devices?: Record<string, unknown> }[];
    };
    doc.aircraft[0]!.devices = {
      fc: { version: '4.6.0', source: 'msp', detectedAt: '2026-08-06T00:00:00.000Z' },
    };
    await store.save(doc as unknown as RegistryDoc);
    const registry = await Registry.open(store, { manifest });
    expect(registry.listAircraft()[0]?.devices.fc?.version).toBe('4.6.0');
    expect(registry.listAircraft()[0]?.devices.esc).toBeUndefined();
  });

  it('lets an already-migrated `intents` map win over the legacy pin fields', async () => {
    const store = new MemoryRegistryStore();
    const doc = componentKeyedDoc() as unknown as {
      aircraft: { intents?: Record<string, unknown>; devicePins?: unknown }[];
    };
    doc.aircraft[0]!.intents = {
      fc: { kind: 'pinned', version: '4.5.1', pinnedAt: '2026-08-06T00:00:00.000Z' },
    };
    await store.save(doc as unknown as RegistryDoc);
    const registry = await Registry.open(store, { manifest });
    const aircraft = registry.listAircraft()[0]!;
    // The new shape wins: devicePins is dropped, not merged over it.
    expect(aircraft.intents?.fc).toMatchObject({ kind: 'pinned', version: '4.5.1' });
    expect(aircraft.intents?.['esc-1']).toBeUndefined();
    expect(JSON.stringify(aircraft)).not.toContain('devicePins');
  });

  it('re-keys legacy radio-fw/radio-sd/radio-tx device ids to fw/sd/rf on load', async () => {
    const store = new MemoryRegistryStore();
    const legacy = {
      schemaVersion: 1,
      aircraft: [],
      radios: [
        {
          id: 'radio-1',
          name: 'TX16S',
          edgetxSerial: 's1',
          devices: {
            'radio-fw': { version: '2.11.5', source: 'sd', detectedAt: '2026-08-02T00:00:00.000Z' },
            'radio-sd': { version: '2.2.1', source: 'sd', detectedAt: '2026-08-02T00:00:01.000Z' },
            'radio-tx': { version: '3.5.3', source: 'crsf', detectedAt: '2026-08-02T00:00:02.000Z' },
          },
          intents: {
            'radio-sd': { kind: 'pinned', version: '2.3.0', pinnedAt: '2026-08-02T00:00:03.000Z' },
            'radio-tx': {
              kind: 'desired',
              version: '4.1.0',
              templateId: 'rf-2.3',
              appliedAt: '2026-08-02T00:00:03.000Z',
            },
          },
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-02T00:00:03.000Z',
        },
      ],
      links: [],
      journal: {
        schemaVersion: 1,
        entries: [
          {
            machineId: 'radio-1',
            id: 'j-1',
            when: '2026-08-02T00:00:01.000Z',
            device: 'radio-sd',
            facet: 'firmware',
            cause: 'install',
            provenance: 'test',
            fingerprint: 'fp-1',
            content: { kind: 'none' },
          },
          {
            machineId: 'radio-1',
            id: 'j-2',
            when: '2026-08-02T00:00:02.000Z',
            device: 'radio-tx',
            facet: 'firmware',
            cause: 'install',
            provenance: 'test',
            fingerprint: 'fp-2',
            content: { kind: 'none' },
          },
          {
            machineId: 'radio-1',
            id: 'j-3',
            when: '2026-08-02T00:00:00.000Z',
            device: 'radio-fw',
            facet: 'firmware',
            cause: 'capture',
            provenance: 'test',
            fingerprint: 'fp-3',
            content: { kind: 'none' },
          },
        ],
        texts: {},
      },
    };
    await store.save(legacy as unknown as RegistryDoc);
    const registry = await Registry.open(store, { manifest });
    const radio = registry.getRadio('radio-1');
    expect(radio.devices.fw?.version).toBe('2.11.5');
    expect(radio.devices.sd?.version).toBe('2.2.1');
    expect(radio.devices.rf?.version).toBe('3.5.3');
    expect((radio.devices as Record<string, unknown>)['radio-fw']).toBeUndefined();
    expect((radio.devices as Record<string, unknown>)['radio-sd']).toBeUndefined();
    expect((radio.devices as Record<string, unknown>)['radio-tx']).toBeUndefined();
    expect(radio.intents?.sd).toMatchObject({ kind: 'pinned', version: '2.3.0' });
    expect(radio.intents?.rf).toMatchObject({ kind: 'desired', version: '4.1.0' });
    expect((radio.intents as Record<string, unknown>)['radio-sd']).toBeUndefined();
    expect((radio.intents as Record<string, unknown>)['radio-tx']).toBeUndefined();
    expect(registry.journalEntries('radio-1', { device: 'fw' })).toHaveLength(1);
    expect(registry.journalEntries('radio-1', { device: 'sd' })).toHaveLength(1);
    expect(registry.journalEntries('radio-1', { device: 'rf' })).toHaveLength(1);
  });

  it('sets and clears journal notes and keeps Aircraft.snapshots in sync', async () => {
    const { store, registry } = await openRegistry();
    const ac = await registry.upsertAircraft({ stm32Uid: 'c'.repeat(24), name: 'Note Heli' });
    const snapshot = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.6.0' },
      settingsDump: '# diff all\nset gyro_lpf1_static_hz = 250\n',
      note: 'initial',
    });
    const [entry] = registry.journalEntries(ac.id, { device: 'fc', facet: 'settings' });
    expect(entry).toBeDefined();

    const named = await registry.setJournalNote(ac.id, entry!.id, '  Maiden tune  ');
    expect(named.note).toBe('Maiden tune');
    expect(named.snapshot?.note).toBe('Maiden tune');
    expect(registry.getSnapshot(ac.id, snapshot.id).note).toBe('Maiden tune');

    // Persisted across reopen
    const reopened = await Registry.open(store, { manifest });
    expect(reopened.journalEntries(ac.id)[0]?.note).toBe('Maiden tune');
    expect(reopened.getSnapshot(ac.id, snapshot.id).note).toBe('Maiden tune');

    // Clearing with whitespace removes both entry.note and snapshot.note
    const cleared = await reopened.setJournalNote(ac.id, entry!.id, '   ');
    expect(cleared.note).toBeUndefined();
    expect(cleared.snapshot?.note).toBeUndefined();
    expect(reopened.getSnapshot(ac.id, snapshot.id).note).toBeUndefined();

    // Non-snapshot entry works too
    const radio = await reopened.upsertRadio({ edgetxSerial: 'TX-NOTE', name: 'TX' });
    await reopened.pinRadioDevice(radio.id, 'sd', '2.3.1');
    const [radioEntry] = reopened.journalEntries(radio.id);
    const annotated = await reopened.setJournalNote(radio.id, radioEntry!.id, 'Field pin');
    expect(annotated.note).toBe('Field pin');
    expect(reopened.journalEntries(radio.id)[0]?.note).toBe('Field pin');

    // Unknown entry / machine errors
    await expect(reopened.setJournalNote(ac.id, 'journal-missing', 'x')).rejects.toThrow(
      UnknownEntityError,
    );
    await expect(reopened.setJournalNote('unknown-machine', entry!.id, 'x')).rejects.toThrow(
      UnknownEntityError,
    );
  });
});

describe('Registry ELRS fleet defaults', () => {
  it('saves and reloads domain and derived 6-byte UID and rejects invalid UIDs', async () => {
    const { store, registry } = await openRegistry();
    expect(registry.elrsDefaults()).toBeUndefined();

    const domainOnly = await registry.setElrsDefaults({ domain: 'lbt' });
    expect(domainOnly.domain).toBe('lbt');
    expect(domainOnly.uid).toBeUndefined();
    expect(domainOnly.updatedAt).toBeTruthy();

    const saved = await registry.setElrsDefaults({
      domain: 'fcc',
      uid: [142, 83, 19, 204, 7, 11],
    });
    expect(saved).toMatchObject({
      domain: 'fcc',
      uid: [142, 83, 19, 204, 7, 11],
    });

    const reopened = await Registry.open(store, { manifest });
    expect(reopened.elrsDefaults()).toEqual(saved);

    await expect(
      reopened.setElrsDefaults({ domain: 'fcc', uid: [1, 2, 3, 4, 5] }),
    ).rejects.toThrow(/6 integers/);
    await expect(
      reopened.setElrsDefaults({ domain: 'fcc', uid: [1, 2, 3, 4, 5, 256] }),
    ).rejects.toThrow(/6 integers/);
    await expect(
      reopened.setElrsDefaults({ domain: 'fcc', uid: [-1, 2, 3, 4, 5, 6] }),
    ).rejects.toThrow(/6 integers/);
    await expect(
      reopened.setElrsDefaults({ domain: 'fcc', uid: [1, 2, 3, 4, 5, 6.5] }),
    ).rejects.toThrow(/6 integers/);

    // Failed writes must not overwrite the previously persisted defaults.
    expect(reopened.elrsDefaults()).toEqual(saved);
  });
});
