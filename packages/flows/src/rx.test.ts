// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  firmwareImageFingerprint,
  type FcIdentity,
} from '@heliup/core';
import { fcBuildFingerprint, resolveCrsfVersion, supportsPassthroughDtrReboot, isSelfReboot } from './rx.js';

function makeIdentity(overrides: Partial<FcIdentity> = {}): FcIdentity {
  return {
    uid: '001000dd1111222233330d04',
    variant: 'RTFL',
    fcVersion: '4.6.0',
    apiVersion: '12.9',
    boardName: 'GOOSKY_F4MINI',
    targetName: 'STM32F405',
    build: { date: 'Dec 21 2026', time: '12:00:00', gitRevision: '89e6476a' },
    ...overrides,
  };
}

describe('resolveCrsfVersion', () => {
  it('preserves prerelease suffix from current device version when CRSF reports 3-byte major.minor.patch', async () => {
    const registry = await Registry.open(new MemoryRegistryStore());
    const ac = await registry.upsertAircraft({
      name: 'S2 Ultra',
      stm32Uid: 'uid-1',
      hardwareTarget: 'STM32F405',
    });
    await registry.recordAircraftDetection(ac.id, [
      { device: 'rx', version: '4.2.0-RC1', source: 'msp' },
    ]);

    expect(resolveCrsfVersion('4.2.0', registry, ac.id, 'rx')).toBe('4.2.0-RC1');
    // Different major.minor.patch must not be overridden.
    expect(resolveCrsfVersion('4.1.0', registry, ac.id, 'rx')).toBe('4.1.0');
  });

  it('recovers prerelease suffix from firmware write journal even after a prior scan recorded 4.2.0', async () => {
    const registry = await Registry.open(new MemoryRegistryStore());
    const ac = await registry.upsertAircraft({
      name: 'S2 Ultra',
      stm32Uid: 'uid-2',
      hardwareTarget: 'STM32F405',
    });
    await registry.appendJournal(ac.id, {
      device: 'rx',
      facet: 'firmware',
      cause: 'write',
      provenance: 'flashed 4.2.0-RC1',
      fingerprint: firmwareImageFingerprint({ sha256: 'a'.repeat(64), bytes: 1024 }),
      content: { kind: 'artifact', sha256: 'a'.repeat(64) },
      version: '4.2.0-RC1',
    });
    await registry.recordAircraftDetection(ac.id, [
      { device: 'rx', version: '4.2.0', source: 'msp' },
    ]);

    expect(resolveCrsfVersion('4.2.0', registry, ac.id, 'rx')).toBe('4.2.0-RC1');
  });
});

describe('supportsPassthroughDtrReboot', () => {
  it('returns true for RTFL >= 4.7.0 automatically and for exact observed 4.6.0 build fingerprint', () => {
    const rtfl470 = makeIdentity({ fcVersion: '4.7.0' });
    const rtfl460 = makeIdentity({ fcVersion: '4.6.0' });
    const other460 = makeIdentity({
      fcVersion: '4.6.0',
      build: { date: 'Dec 22 2026', time: '12:00:00', gitRevision: 'deadbeef' },
    });

    expect(supportsPassthroughDtrReboot(rtfl470)).toBe(true);
    expect(supportsPassthroughDtrReboot(rtfl460)).toBe(false);
    expect(supportsPassthroughDtrReboot(rtfl460, fcBuildFingerprint(rtfl460))).toBe(true);
    expect(supportsPassthroughDtrReboot(other460, fcBuildFingerprint(rtfl460))).toBe(false);
  });
});

describe('isSelfReboot', () => {
  it('accepts a board that drops off the bus at once and is back in seconds', () => {
    expect(isSelfReboot({ disconnectedAfterMs: 150, reconnectedAfterMs: 2200 })).toBe(true);
  });

  it('rejects anything a person replugging could produce', () => {
    // Pulled after noticing the port closed, however quickly it went back in.
    expect(isSelfReboot({ disconnectedAfterMs: 1400, reconnectedAfterMs: 2500 })).toBe(false);
    // Dropped at once but came back too slowly to be a reboot.
    expect(isSelfReboot({ disconnectedAfterMs: 150, reconnectedAfterMs: 4500 })).toBe(false);
  });

  it('learns nothing from events it did not see', () => {
    expect(isSelfReboot({})).toBe(false);
    expect(isSelfReboot({ disconnectedAfterMs: 150 })).toBe(false);
    expect(isSelfReboot({ reconnectedAfterMs: 2000 })).toBe(false);
  });
});
