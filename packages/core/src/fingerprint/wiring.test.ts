// SPDX-License-Identifier: GPL-3.0-only

/**
 * The fingerprints as they reach a screen.
 *
 * `subjects.test.ts` pins what each hash covers. These pin the two rules that
 * only fail once a value is being RENDERED — a hash never appears without its
 * claim, and the two view models cannot describe one device differently —
 * because both are properties of the wiring rather than of the hashing.
 */

import { describe, expect, it } from 'vitest';
import { MemoryRegistryStore } from '../registry/store.js';
import { Registry } from '../registry/registry.js';
import { allFields } from '../view/allFields.js';
import { buildDeviceTree, type DeviceTreeInput } from '../view/devices.js';
import {
  escApplicationFingerprint,
  fingerprintEscSettings,
  fingerprintFcBuild,
  fingerprintSettingsDump,
  normaliseSettingsDump,
} from './subjects.js';

const DUMP = [
  '# version',
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8',
  'batch start',
  'board_name GOOSKY_F4MINI',
  'mcu_id 001000aa1111222200040a01',
  'set gov_headspeed = 4400',
  'save',
].join('\r\n');

const escInfo = {
  version: '2.20',
  name: 'GOOSKY_3S_F421',
  signature: 0x1f06,
  eepromLayout: 3,
  bootloaderRevision: 1,
  bootloaderMarker: true,
};

describe('the device tree', () => {
  it('carries the FC build fingerprint on the node AND in its details', async () => {
    // One fact, both places — the array is for a caller that wants to compare
    // two readings, the detail is for a caller that wants to draw one.
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1', fingerprints: [build] },
    });
    const fc = tree.children.find((child) => child.kind === 'fc')!;
    expect(fc.fingerprints).toEqual([build]);
    const detail = fc.details.find((row) => row.label === 'Build fingerprint')!;
    expect(detail.value).toContain(build.hex);
  });

  it('never prints a hash without saying what it covers', async () => {
    // The rule the whole type exists for: sixty-four hex characters beside a
    // device name read as "this is what is on it", and for the FC that is a
    // claim heliup cannot make — it cannot read flight-controller flash.
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1', fingerprints: [build] },
    });
    const detail = tree.children[0]!.details.find((row) => row.label === 'Build fingerprint')!;
    expect(detail.value).toContain('covers what this firmware says it is');
    expect(detail.value).toContain('contains nothing that was read out of it');
  });

  it('distinguishes the ESC read-back from the FC metadata IN THE VALUES', async () => {
    // Not merely in a comment. A caller must not be able to render them
    // identically by accident, so the sentence that comes with each is
    // different and comes from the type.
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const settings = await fingerprintEscSettings(new Uint8Array(48), 0x7c00);
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1', fingerprints: [build] },
      escs: [{ index: 0, info: escInfo, settingsFingerprint: settings }],
    });
    const fcDetail = tree.children[0]!.details.find((r) => r.label === 'Build fingerprint')!;
    const escDetail = tree.children[1]!.details.find((r) => r.label === 'Settings fingerprint')!;
    expect(escDetail.value).toContain('read back off the device');
    expect(fcDetail.value).not.toContain('read back off the device');
  });

  it('gives the application read-back the same shape as the others', () => {
    const tree = buildDeviceTree({
      aircraftName: 'S2 Ultra',
      escs: [
        {
          index: 0,
          info: escInfo,
          firmware: { sha256: 'aa'.repeat(32), bytes: 27392, startAddress: 0x1000 },
        },
      ],
    });
    const esc = tree.children[0]!;
    expect(esc.fingerprints).toEqual([
      escApplicationFingerprint({ sha256: 'aa'.repeat(32), bytes: 27392, startAddress: 0x1000 }),
    ]);
    expect(esc.details.some((row) => row.label === 'Firmware fingerprint')).toBe(true);
  });

  it('says nothing at all when nothing has been fingerprinted', () => {
    const input: DeviceTreeInput = {
      aircraftName: 'S2 Ultra',
      fc: { variant: 'RTFL', version: '4.5.1' },
    };
    const fc = buildDeviceTree(input).children[0]!;
    expect(fc.fingerprints).toBeUndefined();
    expect(fc.details.some((row) => row.label.includes('fingerprint'))).toBe(false);
  });
});

describe('the all-fields page', () => {
  it('puts the fingerprint claim in the source column', async () => {
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    const groups = allFields({ fc: { variant: 'RTFL', version: '4.5.1', fingerprints: [build] } });
    const row = groups[0]!.rows.find((r) => r.label === 'Build fingerprint')!;
    expect(row.value).toBe(build.hex);
    expect(row.source).toContain('variant, version');
    expect(row.source).toContain('contains nothing that was read out of it');
  });

  it('shows an unfingerprinted FC as not read, rather than dropping the row', async () => {
    // The page's own rule: two readings of the same aircraft must be the same
    // length, or they cannot be diffed.
    const groups = allFields({ fc: { variant: 'RTFL', version: '4.5.1' } });
    const row = groups[0]!.rows.find((r) => r.label === 'Build fingerprint')!;
    expect(row.missing).toBe(true);
  });

  it('emits the snapshot group even with no snapshots', () => {
    const group = allFields({}).find((g) => g.title === 'Configuration snapshots')!;
    expect(group.rows[0]?.missing).toBe(true);
  });

  it('shows each snapshot against the moment it was taken', async () => {
    const fingerprint = await fingerprintSettingsDump(DUMP);
    const group = allFields({
      snapshots: [
        { id: 'snapshot-2', takenAt: '2026-08-06T09:00:00.000Z', configFingerprint: fingerprint },
        { id: 'snapshot-1', takenAt: '2026-08-01T09:00:00.000Z' },
      ],
    }).find((g) => g.title === 'Configuration snapshots')!;
    expect(group.rows[0]!.label).toBe('2026-08-06T09:00:00.000Z · snapshot-2');
    expect(group.rows[0]!.value).toBe(fingerprint.hex);
    // A snapshot taken before fingerprints existed says so; it is not dropped,
    // because a missing row reads as a snapshot with no configuration in it.
    expect(group.rows[1]!.missing).toBe(true);
    expect(group.rows[1]!.source).toContain('before heliup fingerprinted');
  });

  it('agrees with the device tree about the same ESC', async () => {
    // The recurring bug in this codebase is two surfaces describing one
    // helicopter differently. Both read the ONE `EscReading`.
    const settings = await fingerprintEscSettings(Uint8Array.of(1, 2, 3), 0x7c00);
    const escs = [{ index: 0, info: escInfo, settingsFingerprint: settings }];
    const fromPage = allFields({ escs })
      .find((g) => g.title === 'ESC 0')!
      .rows.find((r) => r.label === 'Settings fingerprint')!.value;
    const fromTree = buildDeviceTree({ aircraftName: 'S2', escs }).children[0]!.fingerprints![0]!;
    expect(fromPage).toBe(fromTree.hex);
  });
});

describe('a snapshot is fingerprinted by the registry itself', () => {
  const registry = async (): Promise<Registry> => Registry.open(new MemoryRegistryStore());

  it('fingerprints every snapshot that carries a dump', async () => {
    // ONE PLACE: three code paths create snapshots (capture, pre-flash,
    // import), and a fingerprint each of them had to remember is one two of
    // them would eventually stop carrying.
    const reg = await registry();
    const aircraft = await reg.upsertAircraft({ stm32Uid: 'abc', name: 'S2' });
    const snapshot = await reg.addSnapshot(aircraft.id, { versions: {}, settingsDump: DUMP });
    expect(snapshot.configFingerprint?.hex).toBe((await fingerprintSettingsDump(DUMP)).hex);
    expect(snapshot.configFingerprint?.evidence).toBe('reported');
  });

  it('leaves a dumpless snapshot without one, rather than hashing nothing', async () => {
    const reg = await registry();
    const aircraft = await reg.upsertAircraft({ stm32Uid: 'abc', name: 'S2' });
    const snapshot = await reg.addSnapshot(aircraft.id, { versions: { rotorflight: '4.5.1' } });
    expect(snapshot.configFingerprint).toBeUndefined();
  });

  it('gives two captures of an UNCHANGED aircraft the same fingerprint', async () => {
    // The question a version string cannot answer: a configuration has no
    // version, and the FC reports 4.5.1 whatever has been done to its settings.
    const reg = await registry();
    const aircraft = await reg.upsertAircraft({ stm32Uid: 'abc', name: 'S2' });
    const before = await reg.addSnapshot(aircraft.id, { versions: {}, settingsDump: DUMP });
    const after = await reg.addSnapshot(aircraft.id, {
      versions: {},
      // Same settings, captured through a tool that writes no batch envelope.
      settingsDump: normaliseSettingsDump(DUMP),
    });
    expect(after.configFingerprint?.hex).toBe(before.configFingerprint?.hex);

    const retuned = await reg.addSnapshot(aircraft.id, {
      versions: {},
      settingsDump: DUMP.replace('4400', '5100'),
    });
    expect(retuned.configFingerprint?.hex).not.toBe(before.configFingerprint?.hex);
  });
});
