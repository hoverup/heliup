// SPDX-License-Identifier: GPL-3.0-only

/**
 * The fingerprints as the flows actually produce them, over a real MSP round
 * trip and a real CLI session.
 *
 * `core`'s tests pin what each hash covers and how it is rendered. These pin
 * the part that can only be wrong in the wiring: that the values are taken
 * where the reading already happens — on the detect path, inside
 * `addSnapshot`, off `Am32Info.raw` — and never at the cost of a device round
 * trip nobody asked for.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  compareFingerprints,
  fingerprintFcBuild,
  loadManifest,
  type MockFcConfig,
} from '@heliup/core';
import type { EscScanResult } from '@heliup/upstream';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { captureSettingsSnapshot, detectAircraft } from './detect.js';
import { escReadingsFrom, escReadingsWithFingerprints } from './esc.js';
import { aircraftTree } from './ui/aircraft.js';
import { aircraftFields } from './ui/fields.js';

const manifest = loadManifest(manifestJson);

async function connect(config: MockFcConfig = {}) {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, { fcVersion: '4.5.1', uid: 'aabbccddeeff00112233445566', ...config });
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const detect = await detectAircraft({
    transport: host,
    registry,
    msp: { timeoutMs: 500 },
  });
  return { host, registry, detect };
}

describe('the FC build fingerprint', () => {
  it('is taken on the detect path, from readings already in hand', async () => {
    const { detect } = await connect();
    expect(detect.buildFingerprint).toBeDefined();
    expect(detect.buildFingerprint!.subject).toBe('fc-build');
    // Metadata. heliup cannot read flight-controller flash over MSP or the
    // CLI, and nothing may render this as though it had.
    expect(detect.buildFingerprint!.evidence).toBe('derived');
    expect(detect.buildFingerprint!.hex).toBe(
      (
        await fingerprintFcBuild({
          variant: detect.identity.variant,
          version: detect.identity.fcVersion,
          apiVersion: detect.identity.apiVersion,
          boardName: detect.identity.boardName,
          targetName: detect.identity.targetName,
          buildDate: detect.identity.build?.date,
          buildTime: detect.identity.build?.time,
          gitRevision: detect.identity.build?.gitRevision,
        })
      ).hex,
    );
  });

  it('SEPARATES A LOCAL BUILD FROM THE RELEASE IT CLAIMS TO BE', async () => {
    // The scenario the whole thing exists for. Two boards, same version string
    // over MSP, different source trees — indistinguishable by version alone,
    // and `gitRevision` is the one field a version cannot fake.
    const release = await connect({ gitRevision: 'e69823a' });
    const fork = await connect({ gitRevision: '0badc0d' });
    expect(fork.detect.identity.fcVersion).toBe(release.detect.identity.fcVersion);
    expect(compareFingerprints(fork.detect.buildFingerprint, release.detect.buildFingerprint)).toBe(
      'differs',
    );
  });

  it('reaches both view models, and they agree', async () => {
    // Two surfaces describing one helicopter differently is this codebase's
    // most-repeated bug; a fingerprint that appeared on one and not the other
    // would be it again.
    const { detect } = await connect();
    const tree = aircraftTree(detect, undefined)!;
    const fc = tree.children.find((child) => child.kind === 'fc')!;
    expect(fc.fingerprints).toEqual([detect.buildFingerprint]);

    const page = aircraftFields({ detect });
    const row = page[0]!.rows.find((r) => r.label === 'Build fingerprint')!;
    expect(row.value).toBe(detect.buildFingerprint!.hex);
  });

  it('is the ONLY fingerprint on the FC row — a config hash needs a date beside it', async () => {
    // A config fingerprint belongs to a snapshot taken at a stated moment. Hung
    // off the flight controller with no date it reads as "this is how the
    // aircraft is configured now", which is exactly the failure the rules exist
    // to stop. It goes on the all-fields page, against its snapshot.
    const { host, registry, detect } = await connect();
    await captureSettingsSnapshot({ transport: host, registry, aircraftId: detect.aircraft.id });
    const refreshed = { ...detect, aircraft: registry.getAircraft(detect.aircraft.id) };
    const fc = aircraftTree(refreshed, undefined)!.children.find((c) => c.kind === 'fc')!;
    expect(fc.fingerprints).toHaveLength(1);
    expect(fc.fingerprints![0]!.subject).toBe('fc-build');
  });
});

describe('the FC config fingerprint', () => {
  it('is written by captureSettingsSnapshot without being asked', async () => {
    const { host, registry, detect } = await connect();
    const snapshot = await captureSettingsSnapshot({
      transport: host,
      registry,
      aircraftId: detect.aircraft.id,
    });
    expect(snapshot.settingsDump).toBeDefined();
    expect(snapshot.configFingerprint?.subject).toBe('fc-config');
    // Reported, never read back: this is text the firmware PRINTED about its
    // own settings.
    expect(snapshot.configFingerprint?.evidence).toBe('reported');
  });

  it('appears on the all-fields page against the moment it was taken', async () => {
    const { host, registry, detect } = await connect();
    const snapshot = await captureSettingsSnapshot({
      transport: host,
      registry,
      aircraftId: detect.aircraft.id,
    });
    const page = aircraftFields({
      detect: { ...detect, aircraft: registry.getAircraft(detect.aircraft.id) },
    });
    const group = page.find((g) => g.title === 'Configuration snapshots')!;
    expect(group.rows[0]!.label).toContain(snapshot.id);
    expect(group.rows[0]!.value).toBe(snapshot.configFingerprint!.hex);
  });
});

describe('the ESC settings fingerprint', () => {
  const scan = (raw: Uint8Array): EscScanResult =>
    ({
      escs: [
        {
          index: 0,
          info: {
            version: '2.20',
            name: 'GOOSKY_3S_F421',
            signature: 0x1f06,
            eepromLayout: 3,
            bootloaderRevision: 1,
            bootloaderMarker: true,
            settings: {},
            raw,
          },
        },
      ],
    }) as unknown as EscScanResult;

  it('comes off the settings page the scan already read', async () => {
    const page = Uint8Array.from({ length: 48 }, (_, index) => index);
    const [reading] = await escReadingsWithFingerprints(scan(page));
    expect(reading!.settingsFingerprint?.subject).toBe('esc-settings');
    // The one device heliup can genuinely read back: the AM32 bootloader
    // serves `DeviceRead`.
    expect(reading!.settingsFingerprint?.evidence).toBe('read-back');
    expect(reading!.settingsFingerprint?.inputBytes).toBe(48);
  });

  it('changes when a single settings byte changes — a reversed motor is a crash', async () => {
    const page = new Uint8Array(48);
    const reversed = page.slice();
    reversed[0x0d] = 1;
    const [before] = await escReadingsWithFingerprints(scan(page));
    const [after] = await escReadingsWithFingerprints(scan(reversed));
    expect(compareFingerprints(before!.settingsFingerprint, after!.settingsFingerprint)).toBe(
      'differs',
    );
  });

  it('leaves the synchronous mapping alone, so a repaint never awaits a digest', async () => {
    // `escReadingsFrom` is called from synchronous host code on every repaint.
    // It must stay synchronous and produce the same rows.
    const page = new Uint8Array(48);
    const sync = escReadingsFrom(scan(page));
    const hashed = await escReadingsWithFingerprints(scan(page));
    expect(sync[0]!.settingsFingerprint).toBeUndefined();
    expect(hashed[0]!.details).toEqual(sync[0]!.details);
  });
});
