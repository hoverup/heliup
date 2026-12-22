// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MSP,
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { captureSettingsSnapshot, detectAircraft, firmwareProvenanceNote } from './detect.js';

const UID = 'cafe0123beef4567deadd00d';
const FAST_MSP = { timeoutMs: 500 };
const FAST_CLI = { timeoutMs: 500, settleMs: 10 };
const manifest = loadManifest(manifestJson);

describe('detect flow', () => {
  it('detects, registers by uid, and snapshots via CLI', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 6 });
    new MockFcDevice(deviceEnd, { fcVersion: '4.5.1', uid: UID });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });

    const result = await detectAircraft({ transport: hostEnd, registry, msp: FAST_MSP });
    expect(result.identity.variant).toBe('RTFL');
    expect(result.aircraft.stm32Uid).toBe(UID);
    // The MCU target, because `hardwareTarget`'s ONLY consumer is
    // `baseline.artifactFor(component, hardwareTarget)` and Rotorflight publishes
    // per-MCU unified images. This asserted the BOARD name until 2026-08-05,
    // which is why every plan built from a real detection resolved no artifact.
    expect(result.aircraft.hardwareTarget).toBe('STM32F405');
    // The board name is still identity, and still read.
    expect(result.identity.boardName).toBe('GOOSKY_F4MINI');
    expect(result.changes).toEqual([{ device: 'fc', component: 'rotorflight', version: '4.5.1' }]);

    // NO BASELINE AND NO EVALUATION ON THE RESULT: verdicts come from the
    // per-device intents on the aircraft record, read live — there is nothing
    // baseline-shaped frozen here for a later surface to disagree with.
    expect('targetBaseline' in result).toBe(false);
    expect('evaluation' in result).toBe(false);

    // Raw byte-level readouts are kept for hardware validation.
    const rawUid = result.raw.find((r) => r.command === MSP.UID);
    expect(rawUid?.byteLength).toBe(12);
    expect(rawUid?.hex).toBe('23 01 fe ca 67 45 ef be 0d d0 ad de');
    const rawBuild = result.raw.find((r) => r.command === MSP.BUILD_INFO);
    expect(rawBuild?.error).toBeUndefined();
    expect(rawBuild?.byteLength).toBe(32);

    // Re-detecting the same FC dedupes on the STM32 uid.
    const again = await detectAircraft({ transport: hostEnd, registry, msp: FAST_MSP });
    expect(again.aircraft.id).toBe(result.aircraft.id);
    expect(again.changes).toEqual([]);

    // Snapshot over the same still-open link, then the FC reboots.
    const snapshot = await captureSettingsSnapshot({
      transport: hostEnd,
      registry,
      aircraftId: result.aircraft.id,
      cli: FAST_CLI,
    });
    expect(snapshot.settingsDump).toContain('set gov_headspeed = 4400');
    expect(snapshot.versions.rotorflight).toBe('4.5.1');
    expect(registry.listSnapshots(result.aircraft.id)).toHaveLength(1);
  });

  /**
   * THE INTENTS RIDE ON THE RESULT'S AIRCRAFT — a template applied before (or
   * after) a detect is what every verdict downstream reads, with no frozen
   * evaluation for it to disagree with.
   */
  it('carries the aircraft record with its intents, applied at any time', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 6 });
    new MockFcDevice(deviceEnd, { fcVersion: '4.5.1', uid: UID });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });

    const before = await detectAircraft({ transport: hostEnd, registry, msp: FAST_MSP });
    expect(before.aircraft.intents ?? {}).toEqual({});

    await registry.applyAircraftTemplate(before.aircraft.id, manifest.baseline('rf-2.3'));
    const after = await detectAircraft({ transport: hostEnd, registry, msp: FAST_MSP });
    expect(after.aircraft.appliedTemplate?.templateId).toBe('rf-2.3');
    expect(after.aircraft.intents?.fc).toMatchObject({ kind: 'desired', version: '4.6.0' });
  });
});

describe('firmwareProvenanceNote', () => {
  it('explains a cross-line number (e.g. a Configurator-generation version) against a 4.x intent', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair();
    new MockFcDevice(deviceEnd, { fcVersion: '2.2.1', uid: UID });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const result = await detectAircraft({ transport: hostEnd, registry, msp: FAST_MSP });
    const note = firmwareProvenanceNote(result.identity, '4.5.1');
    expect(note).toContain('not numerically comparable');
    expect(note).toContain('2.2.1');
    expect(note).toContain('built Jul 25 2025, e69823a');
  });

  it('stays quiet for an ordinary within-line upgrade gap', () => {
    const identity = {
      variant: 'RTFL',
      fcVersion: '4.4.0',
      apiVersion: '12.8',
      uid: UID,
    };
    expect(firmwareProvenanceNote(identity, '4.5.1')).toBeUndefined();
  });

  it('stays quiet with no intended version to compare against', () => {
    const identity = {
      variant: 'RTFL',
      fcVersion: '2.2.1',
      apiVersion: '12.8',
      uid: UID,
    };
    expect(firmwareProvenanceNote(identity, undefined)).toBeUndefined();
  });
});
