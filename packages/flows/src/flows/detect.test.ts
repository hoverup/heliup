// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { detectAircraftSession } from './detect.js';
import type { AircraftSession } from '../state/aircraftSession.js';
import type { DeviceReadingsStore, StoredDeviceReadings } from '../registry/deviceReadings.js';
import type { BatteryState } from '@heliup/core';

const healthy: BatteryState = {
  cellCount: 3,
  capacity: 2200,
  voltage: 12.3,
  drawn: 0,
  amps: 0,
};

const manifest = loadManifest(manifestJson);

/** A readings store that answers from memory, and can be made to fail. */
function store(
  rows: Record<string, StoredDeviceReadings> = {},
  fail = false,
): DeviceReadingsStore {
  return {
    get: vi.fn(async (aircraftId: string) => {
      if (fail) throw new Error('IndexedDB unavailable');
      return rows[aircraftId];
    }),
    merge: vi.fn(async () => undefined),
    forget: vi.fn(async () => undefined),
  } as unknown as DeviceReadingsStore;
}

/**
 * A registry that PERSISTS across detections, as the real one does. An
 * aircraft's id is minted on first sight and keyed to its STM32 uid, so a
 * fresh registry per call would mint a new id every time and the readings
 * cache — which is keyed by that id — could never hit.
 */
async function openRegistry(): Promise<Registry> {
  return Registry.open(new MemoryRegistryStore(), { manifest });
}

async function detect(
  readings: DeviceReadingsStore,
  registry: Registry,
  onLog?: (message: string) => void,
  options: { previous?: AircraftSession; uid?: string } = {},
) {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, {
    fcVersion: '4.5.1',
    uid: options.uid ?? 'cafe0123beef4567deadd00d',
  });
  return detectAircraftSession({
    transport: host,
    registry,
    readings,
    ...(options.previous !== undefined ? { previous: options.previous } : {}),
    ...(onLog !== undefined ? { onLog } : {}),
  });
}

describe('detecting an aircraft opens a session for it', () => {
  it('starts with no live readings at all', async () => {
    // The session is the fix for a pack reading outliving its aircraft, and it
    // only works because a fresh detection starts empty. If anything survived
    // here, the next helicopter's ESC write could be gated by the last one's
    // battery — which is exactly what happened before this existed.
    const session = await detect(store(), await openRegistry());
    expect(session.live.battery).toBeUndefined();
    expect(session.isLive).toBe(false);
  });

  it('brings back remembered readings, marked as memories', async () => {
    const registry = await openRegistry();
    const rows: Record<string, StoredDeviceReadings> = {};
    const first = await detect(store(), registry);
    rows[first.aircraftId] = {
      aircraftId: first.aircraftId,
      capturedAt: '2026-08-01T00:00:00.000Z',
      escs: [{ index: 0 }, { index: 1 }],
    };
    const session = await detect(store(rows), registry);
    expect(session.remembered.escs).toHaveLength(2);
    // NOT live: nothing has re-read the hardware, and the tree renders this
    // as "4 days ago — not re-read this session" rather than as a measurement.
    expect(session.remembered.live).toBe(false);
  });

  it('never restores a pack reading, because there is no way to', async () => {
    // A firmware version read four days ago is evidence. A pack voltage read
    // four days ago is a claim about a battery that may not even be connected,
    // and it gates every ESC write. `recall` takes no parameter for one.
    const registry = await openRegistry();
    const rows: Record<string, StoredDeviceReadings> = {};
    const first = await detect(store(), registry);
    rows[first.aircraftId] = {
      aircraftId: first.aircraftId,
      capturedAt: '2026-08-01T00:00:00.000Z',
      escs: [{ index: 0 }],
    };
    const session = await detect(store(rows), registry);
    expect(session.live.battery).toBeUndefined();
  });

  it('carries a live pack reading across a re-detect of the SAME aircraft', async () => {
    // The bug this closes, found on a real S2 Ultra 2026-08-05. `onScanEscs`
    // samples the pack at the last instant MSP answers, stores it — and then
    // re-detects, to prove the FC took the link back. That re-detect began a
    // fresh session, so the reading was destroyed by the very call that proved
    // it had been safely taken, and every ESC write was refused with "no
    // battery reading was taken before passthrough" seconds after a scan that
    // took one. The gate was not strict; it was unreachable.
    const registry = await openRegistry();
    const first = await detect(store(), registry);
    first.observeBattery(healthy, 2);

    const second = await detect(store(), registry, undefined, { previous: first });
    expect(second.aircraftId).toBe(first.aircraftId);
    expect(second.batteryIfFresh()).toBe(healthy);
    expect(second.live.escCount).toBe(2);
  });

  it('still refuses to carry one to a DIFFERENT aircraft', async () => {
    // The original bug, which must stay unwritable. The carry is keyed on the
    // aircraft id — the lowercased STM32 96-bit uid — so it is the board
    // itself that has to match, not a name or a guess.
    const registry = await openRegistry();
    const first = await detect(store(), registry);
    first.observeBattery(healthy, 2);

    const other = await detect(store(), registry, undefined, {
      previous: first,
      uid: 'beef0123cafe4567d00ddead',
    });
    expect(other.aircraftId).not.toBe(first.aircraftId);
    expect(other.live.battery).toBeUndefined();
    expect(other.batteryIfFresh()).toBeUndefined();
  });

  it('carries nothing when no previous session is passed', async () => {
    // The default has to be the safe one: a caller that has not thought about
    // this gets a fresh session, which is what a first detection wants.
    const registry = await openRegistry();
    const first = await detect(store(), registry);
    first.observeBattery(healthy, 2);
    const second = await detect(store(), registry);
    expect(second.live.battery).toBeUndefined();
  });

  it('detects fine when the readings store is broken', async () => {
    // The cache is a convenience. An operator whose browser storage is
    // unavailable must still be able to connect to their helicopter.
    const session = await detect(store({}, true), await openRegistry());
    expect(session.detect.identity.variant).toBe('RTFL');
    expect(session.remembered.escs).toBeUndefined();
  });

  it('logs what it recalled, and says how old it is', async () => {
    const registry = await openRegistry();
    const rows: Record<string, StoredDeviceReadings> = {};
    const first = await detect(store(), registry);
    rows[first.aircraftId] = {
      aircraftId: first.aircraftId,
      capturedAt: '2026-08-01T00:00:00.000Z',
      escs: [{ index: 0 }],
    };
    const lines: string[] = [];
    await detect(store(rows), registry, (line) => lines.push(line));
    expect(lines.join('\n')).toMatch(/recalled the last device readings/);
  });
});

describe('a receiver read on this connection survives a re-detect', () => {
  const rx = { version: '4.2.0-RC1', isElrs: true };

  async function readThen(uid?: string) {
    const registry = await openRegistry();
    const first = await detect(store(), registry);
    first.observe({ rx }, '2026-12-22T10:25:28Z');
    return detect(store(), registry, undefined, {
      previous: first,
      ...(uid !== undefined ? { uid } : {}),
    });
  }

  it('stays live, so the row does not fall back to "last seen" after the ESC scan', async () => {
    const again = await readThen();
    expect(again.isLive).toBe(true);
    expect(again.remembered.rx).toEqual(rx);
  });

  it('never follows onto another board', async () => {
    const other = await readThen('0123456789abcdef01234567');
    expect(other.isLive).toBe(false);
    expect(other.remembered.rx).toBeUndefined();
  });

  it('does not promote a merely recalled reading', async () => {
    const registry = await openRegistry();
    const first = await detect(store(), registry);
    first.recall({ rx, capturedAt: '2026-12-21T00:00:00Z' });
    const again = await detect(store(), registry, undefined, { previous: first });
    expect(again.isLive).toBe(false);
  });
});
