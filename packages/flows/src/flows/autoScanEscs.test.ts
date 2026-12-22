// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  type MockFcConfig,
} from '@heliup/core';
import { MockFourWayDevice } from '@heliup/upstream';
import { detectAircraft } from '../detect.js';
import { AircraftSession } from '../state/aircraftSession.js';
import { autoScanEscsIfPowered } from './autoScanEscs.js';

async function setupRig(
  config: MockFcConfig & { readonly escVersion?: string; readonly escsPresent?: number },
) {
  const { escVersion, escsPresent, ...fc } = config;
  let fourWayEntered = false;
  const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
  const fcDevice = new MockFcDevice(device, {
    ...fc,
    fourWayDevice: (transport, onExit) => {
      fourWayEntered = true;
      return new MockFourWayDevice(transport, {
        escCount: escsPresent ?? fc.escCount ?? 0,
        ...(escVersion !== undefined ? { version: escVersion } : {}),
        onExit,
      });
    },
  });
  const registry = await Registry.open(new MemoryRegistryStore());
  const detect = await detectAircraft({ transport: host, registry });
  const session = AircraftSession.begin(detect);
  return {
    host,
    fcDevice,
    registry,
    session,
    aircraftId: session.aircraftId,
    didEnterFourWay: () => fourWayEntered,
  };
}

describe('autoScanEscsIfPowered', () => {
  it('skips 4-way passthrough on USB-only (no battery / zero voltage)', async () => {
    const rig = await setupRig({
      escCount: 2,
      escVersion: '2.20',
      battery: { cellCount: 0, voltage: 0, state: 3 },
    });
    const onStart = vi.fn();

    const outcome = await autoScanEscsIfPowered({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      isArmed: () => false,
      onStart,
    });

    expect(outcome).toEqual({ status: 'needs-battery' });
    expect(onStart).not.toHaveBeenCalled();
    expect(rig.didEnterFourWay()).toBe(false);
  });

  it('skips 4-way passthrough when the FC has no battery telemetry at all', async () => {
    const rig = await setupRig({
      escCount: 2,
      escVersion: '2.20',
    });
    const onStart = vi.fn();

    const outcome = await autoScanEscsIfPowered({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      isArmed: () => false,
      onStart,
    });

    expect(outcome).toEqual({ status: 'needs-battery' });
    expect(onStart).not.toHaveBeenCalled();
    expect(rig.didEnterFourWay()).toBe(false);
  });

  it('skips 4-way passthrough when the aircraft is armed', async () => {
    const rig = await setupRig({
      escCount: 2,
      escVersion: '2.20',
      battery: { cellCount: 6, voltage: 25.2, state: 0 },
    });
    const onStart = vi.fn();

    const outcome = await autoScanEscsIfPowered({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      isArmed: () => true,
      onStart,
    });

    expect(outcome).toEqual({ status: 'armed', reason: 'Aircraft is armed.' });
    expect(onStart).not.toHaveBeenCalled();
    expect(rig.didEnterFourWay()).toBe(false);
  });

  it('scans ESCs when disarmed and a live flight pack is sensed', async () => {
    const rig = await setupRig({
      escCount: 2,
      escVersion: '2.20',
      battery: { cellCount: 6, voltage: 24.8, state: 0 },
    });
    const onStart = vi.fn();
    const logs: string[] = [];

    const outcome = await autoScanEscsIfPowered({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      isArmed: () => false,
      onStart,
      onLog: (m) => logs.push(m),
    });

    expect(outcome).toEqual({ status: 'scanned', escCount: 2 });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(rig.didEnterFourWay()).toBe(true);
    expect(rig.registry.getAircraft(rig.aircraftId).devices.esc?.version).toBe('2.20');
  });

  it('catches scan failures cleanly without throwing', async () => {
    const rig = await setupRig({
      escCount: 2,
      escVersion: '2.20',
      battery: { cellCount: 6, voltage: 24.8, state: 0 },
    });
    const logs: string[] = [];
    const onStart = vi.fn();

    const outcome = await autoScanEscsIfPowered({
      transport: rig.host,
      registry: rig.registry,
      session: rig.session,
      isArmed: () => false,
      onStart,
      onLog: (m) => logs.push(m),
      scan: async () => {
        throw new Error('4-way handshake timed out');
      },
    });

    expect(outcome).toEqual({ status: 'failed', reason: '4-way handshake timed out' });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(logs.some((m) => m.includes('4-way handshake timed out'))).toBe(true);
  });
});
