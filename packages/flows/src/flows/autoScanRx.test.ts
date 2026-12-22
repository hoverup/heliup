// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  type MockFcConfig,
} from '@heliup/core';
import type { ElrsScanResult } from '@heliup/upstream';
import { detectAircraft } from '../detect.js';
import type { DeviceReadingsStore, StoredDeviceReadings } from '../registry/deviceReadings.js';
import { fcBuildFingerprint, type RxScanOutcome } from '../rx.js';
import { AircraftSession } from '../state/aircraftSession.js';
import { autoScanRxIfCompatible } from './autoScanRx.js';

function memoryReadings(initial?: Partial<StoredDeviceReadings>): DeviceReadingsStore & {
  readonly merged: Array<Omit<StoredDeviceReadings, 'aircraftId' | 'capturedAt'>>;
} {
  let stored: StoredDeviceReadings | undefined =
    initial !== undefined
      ? { aircraftId: 'x', capturedAt: '2026-12-21T00:00:00Z', ...initial }
      : undefined;
  const merged: Array<Omit<StoredDeviceReadings, 'aircraftId' | 'capturedAt'>> = [];
  return {
    merged,
    get: async () => stored,
    merge: async (aircraftId, patch) => {
      merged.push(patch);
      stored = { ...(stored ?? {}), ...patch, aircraftId, capturedAt: '2026-12-21T00:00:01Z' };
    },
    forget: async () => {
      stored = undefined;
    },
  };
}

async function setupRig(config: MockFcConfig) {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
  new MockFcDevice(device, config);
  const registry = await Registry.open(new MemoryRegistryStore());
  const detect = await detectAircraft({ transport: host, registry });
  return { host, registry, session: AircraftSession.begin(detect) };
}

const ANSWERED: ElrsScanResult = {
  info: {
    displayName: 'BFPV Nano 2G4RX',
    serialNumber: 'ELRS',
    hardwareVersion: 0,
    softwareVersion: '4.1.0',
  } as unknown as NonNullable<ElrsScanResult['info']>,
  version: '4.1.0',
  isElrs: true,
  frameCount: 3,
  portCount: 1,
} as ElrsScanResult;

const SILENT: ElrsScanResult = { frameCount: 0, portCount: 1 } as ElrsScanResult;

function scanReturning(result: ElrsScanResult) {
  return vi.fn(
    async (): Promise<RxScanOutcome> => ({
      result,
      ...(result.version !== undefined ? { recordedVersion: result.version } : {}),
    }),
  );
}

describe('autoScanRxIfCompatible', () => {
  it('never enters passthrough on an FC build that needs a replug to leave it', async () => {
    const rig = await setupRig({ fcVersion: '4.6.0' });
    const scan = scanReturning(ANSWERED);
    const onStart = vi.fn();
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings: memoryReadings(),
      isArmed: () => false,
      onStart,
      scan,
    });
    expect(outcome).toEqual({ status: 'incompatible', linkConsumed: false });
    expect(scan).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
  });

  it('scans a 4.7.0 FC and records what the receiver said', async () => {
    const rig = await setupRig({ fcVersion: '4.7.0' });
    const readings = memoryReadings();
    const scan = scanReturning(ANSWERED);
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings,
      isArmed: () => false,
      scan,
    });
    expect(outcome.status).toBe('scanned');
    expect(outcome.linkConsumed).toBe(true);
    expect(scan).toHaveBeenCalledOnce();
    expect(readings.merged).toHaveLength(1);
    expect(readings.merged[0]?.rx?.version).toBe('4.1.0');
  });

  it('scans an older build already observed to come back on DTR drop', async () => {
    const rig = await setupRig({ fcVersion: '4.6.0' });
    const readings = memoryReadings({
      passthroughSelfRebootBuild: fcBuildFingerprint(rig.session.detect.identity),
    });
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings,
      isArmed: () => false,
      scan: scanReturning(ANSWERED),
    });
    expect(outcome.status).toBe('scanned');
  });

  it('refuses on an armed aircraft, because bridging the receiver cuts the RC link', async () => {
    const rig = await setupRig({ fcVersion: '4.7.0' });
    const scan = scanReturning(ANSWERED);
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings: memoryReadings(),
      isArmed: () => true,
      scan,
    });
    expect(outcome).toEqual({ status: 'armed', linkConsumed: false, reason: 'Aircraft is armed.' });
    expect(scan).not.toHaveBeenCalled();
  });

  it('keeps the last good reading when the receiver is silent, but still reports the link consumed', async () => {
    const rig = await setupRig({ fcVersion: '4.7.0' });
    const readings = memoryReadings();
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings,
      isArmed: () => false,
      scan: scanReturning(SILENT),
    });
    expect(outcome.status).toBe('silent');
    expect(outcome.linkConsumed).toBe(true);
    expect(readings.merged).toHaveLength(0);
  });

  it('never throws, and a failure inside the scan still says the link may be gone', async () => {
    const rig = await setupRig({ fcVersion: '4.7.0' });
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings: memoryReadings(),
      isArmed: () => false,
      scan: vi.fn(async () => {
        throw new Error('CRSF timeout');
      }),
    });
    expect(outcome).toEqual({ status: 'failed', linkConsumed: true, reason: 'CRSF timeout' });
  });

  it('probes MSP_STATUS itself when no arming check is supplied', async () => {
    const rig = await setupRig({ fcVersion: '4.7.0' });
    const outcome = await autoScanRxIfCompatible({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      readings: memoryReadings(),
      scan: scanReturning(ANSWERED),
      mspTimeoutMs: 300,
    });
    // The mock does not serve MSP_STATUS, which reads as disarmed (the bench case).
    expect(outcome.status).toBe('scanned');
  });
});
