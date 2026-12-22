// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
  type BatteryState,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { detectAircraft, type DetectResult } from '../detect.js';
import { AircraftSession, LIVE_BATTERY_MAX_AGE_MS } from './aircraftSession.js';

const manifest = loadManifest(manifestJson);

/**
 * Detect an aircraft.
 *
 * `registry` matters more than it looks. An aircraft's id is minted on first
 * sight and keyed to its STM32 uid, so a FRESH registry per call mints a new
 * id every time — even for the same uid. Any test about carrying state between
 * two detections of the same aircraft must therefore share one, or it proves
 * nothing: the carry would be refused for a uid mismatch that only the fixture
 * invented, and the test that checks the refusal would pass vacuously.
 */
async function detect(uid: string, registry?: Registry): Promise<DetectResult> {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, { fcVersion: '4.5.1', uid });
  const into = registry ?? (await Registry.open(new MemoryRegistryStore(), { manifest }));
  return detectAircraft({ transport: host, registry: into, msp: { timeoutMs: 500 } });
}

const openRegistry = (): Promise<Registry> => Registry.open(new MemoryRegistryStore(), { manifest });

const healthy: BatteryState = { cellCount: 6, capacity: 5000, voltage: 24.6, drawn: 0, amps: 0 };

describe('a pack reading cannot outlive its aircraft', () => {
  it('does not carry a battery from one helicopter to the next', async () => {
    // The bug this type exists to make unwritable. `preFlashBattery` was a
    // module-level `let` set by an ESC scan and never cleared, while cached
    // readings restored on detect re-enabled the "Update firmware" button. So
    // aircraft B's ESC write was gated by aircraft A's healthy pack — a
    // measurement standing in for a helicopter nobody had measured.
    const first = AircraftSession.begin(await detect('aaaa0123beef4567deadd00d'));
    first.observeBattery(healthy);
    expect(first.live.battery).toBe(healthy);

    const second = AircraftSession.begin(await detect('bbbb0123beef4567deadd00d'));
    expect(second.live.battery).toBeUndefined();
    expect(second.aircraftId).not.toBe(first.aircraftId);
  });

  it('restores remembered readings without restoring a pack', async () => {
    // Versions survive a session and say "read 4 days ago". A pack does not
    // survive anything: it is a claim about a battery that may not even be
    // connected. `recall` takes no parameter through which one could arrive.
    const session = AircraftSession.begin(await detect('cccc0123beef4567deadd00d'));
    session.recall({ escs: [{ index: 0 }], capturedAt: '2026-08-01T00:00:00.000Z' });
    expect(session.remembered.escs).toHaveLength(1);
    expect(session.remembered.live).toBe(false);
    expect(session.live.battery).toBeUndefined();
  });

  it('lets a measurement beat a memory, never the other way round', async () => {
    const session = AircraftSession.begin(await detect('dddd0123beef4567deadd00d'));
    session.observe({ escs: [{ index: 0 }, { index: 1 }] }, '2026-08-05T02:00:00.000Z');
    expect(session.isLive).toBe(true);
    // A cache load arriving late must not overwrite what was just read.
    session.recall({ escs: [{ index: 0 }], capturedAt: '2026-08-01T00:00:00.000Z' });
    expect(session.remembered.escs).toHaveLength(2);
    expect(session.remembered.live).toBe(true);
  });
});

describe('carrying a pack reading across a re-detect', () => {
  it('carries it when the STM32 uid matches', async () => {
    // Without this the ESC battery gate is UNPASSABLE, not strict: the scan
    // that samples the pack ends by re-detecting to prove the FC took the MSP
    // link back, and that re-detect destroyed the reading. A real S2 Ultra
    // refused every ESC write for want of a pack it had measured ten seconds
    // earlier (bench, 2026-08-05).
    const registry = await openRegistry();
    const uid = 'eeee0123beef4567deadd00d';
    const first = AircraftSession.begin(await detect(uid, registry));
    first.observeBattery(healthy, 2);
    const second = AircraftSession.begin(await detect(uid, registry), first);
    expect(second.aircraftId).toBe(first.aircraftId);
    expect(second.batteryIfFresh()).toBe(healthy);
    expect(second.live.escCount).toBe(2);
  });

  it('drops it when the uid differs, which is the bug this class exists for', async () => {
    // Shares a registry with the second detection on purpose: with a fresh one
    // per call every uid looks different and this passes without testing
    // anything.
    const registry = await openRegistry();
    const first = AircraftSession.begin(await detect('eeee0123beef4567deadd00d', registry));
    first.observeBattery(healthy, 2);
    const second = AircraftSession.begin(
      await detect('ffff0123beef4567deadd00d', registry),
      first,
    );
    expect(second.aircraftId).not.toBe(first.aircraftId);
    expect(second.live.battery).toBeUndefined();
    expect(second.live.escCount).toBeUndefined();
  });

  it('carries no REMEMBERED reading, which still comes from the store', async () => {
    // Only live facts ride along. Versions are reloaded and re-dated by the
    // recall path, so carrying them here would produce two sources of truth
    // for the same fact and let a stale one win.
    const registry = await openRegistry();
    const uid = 'eeee0123beef4567deadd00d';
    const first = AircraftSession.begin(await detect(uid, registry));
    first.observe({ escs: [{ index: 0 }] }, '2026-08-05T02:00:00.000Z');
    const second = AircraftSession.begin(await detect(uid, registry), first);
    expect(second.remembered.escs).toBeUndefined();
    expect(second.isLive).toBe(false);
  });
});

describe('a pack reading decays', () => {
  it('stands for the pack while it is recent', async () => {
    const session = AircraftSession.begin(await detect('eeee0123beef4567deadd00d'));
    session.observeBattery(healthy, 2, 1_000);
    expect(session.batteryIfFresh(1_000 + LIVE_BATTERY_MAX_AGE_MS)).toBe(healthy);
  });

  it('stops standing for it once it is too old', async () => {
    // The FC keeps running on USB power with the pack pulled, so no re-detect
    // need fire to make the reading a lie. Age is the only thing that catches
    // it, and `updateEscFirmware` treats the absence as a refusal.
    const session = AircraftSession.begin(await detect('eeee0123beef4567deadd00d'));
    session.observeBattery(healthy, 2, 1_000);
    expect(session.batteryIfFresh(1_001 + LIVE_BATTERY_MAX_AGE_MS)).toBeUndefined();
    // …but the raw reading is still there, so a refusal can say how old it is
    // rather than claiming nobody ever measured the pack.
    expect(session.live.battery).toBe(healthy);
    expect(session.batteryAgeMs(1_001 + LIVE_BATTERY_MAX_AGE_MS)).toBe(
      LIVE_BATTERY_MAX_AGE_MS + 1,
    );
  });

  it('is long enough for the real bench sequence', () => {
    // Scan, read the plan, pick a file, confirm two dialogs. Anything under a
    // couple of minutes would refuse an operator who simply read the screen.
    expect(LIVE_BATTERY_MAX_AGE_MS).toBeGreaterThanOrEqual(2 * 60_000);
  });
});

describe('one detection, one place', () => {
  it('carries an updated aircraft record without losing what was read', async () => {
    // `lastDetect` and the session were two names for one fact, and they could
    // already disagree: renaming rebuilt `lastDetect` around the updated
    // `Aircraft` and never touched the session, so afterwards the session still
    // reported the old name to anything that asked it.
    const registry = await openRegistry();
    const session = AircraftSession.begin(await detect('ffff0123beef4567deadd00d', registry));
    session.observe({ escs: [{ index: 0 }] }, '2026-08-05T02:00:00.000Z');
    session.observeBattery(healthy);
    session.attestPack('2026-08-05T02:01:00.000Z');

    const renamed = session.withAircraft({ ...session.detect.aircraft, name: 'Tail Heavy' });

    expect(renamed.detect.aircraft.name).toBe('Tail Heavy');
    expect(renamed.aircraftId).toBe(session.aircraftId);
    expect(renamed.remembered.escs).toEqual([{ index: 0 }]);
    expect(renamed.live.battery).toBe(healthy);
    expect(renamed.display.attestedAt).toBe('2026-08-05T02:01:00.000Z');
    // The original is untouched: a session is replaced whole, never edited.
    expect(session.detect.aircraft.name).not.toBe('Tail Heavy');
  });

  it('refuses to wear another helicopter’s record', async () => {
    // This must never become a way to launder a pack reading onto a different
    // board. `begin` may quietly ignore a mismatched `previous` because its
    // caller does not know; a caller here believes it holds this session's own
    // aircraft, and being wrong about that is worth hearing about.
    const session = AircraftSession.begin(await detect('aaaa9999beef4567deadd00d'));
    const other = AircraftSession.begin(await detect('bbbb9999beef4567deadd00d'));
    expect(() => session.withAircraft(other.detect.aircraft)).toThrow(/not the aircraft/i);
  });
});

describe('an attestation is a record, not a permission', () => {
  it('never becomes an answer the gate can consult', async () => {
    // The pack gate is `batteryIfFresh()`, and an attestation must not be able
    // to satisfy it: the operator vouching for a pack heliup could not read is
    // a reason to ASK them again, not a stored yes. This is why `attestedAt`
    // needs no expiry — there is nothing for a stale one to unlock — and if
    // this test ever has to change, an expiry has to arrive with it.
    const registry = await openRegistry();
    const session = AircraftSession.begin(await detect('ffff0123beef4567deadd00d', registry));
    session.attestPack('2026-08-05T02:01:00.000Z');

    expect(session.display.attestedAt).toBe('2026-08-05T02:01:00.000Z');
    // Attested, and still no reading: an ESC write reaching this session gets
    // `undefined` and must go and ask.
    expect(session.batteryIfFresh()).toBeUndefined();
    expect(session.live.battery).toBeUndefined();
  });

  it('follows the board across a re-detect, and never off it', async () => {
    // Same rule as a live reading, for the same reason: the operator vouched
    // for the pack on THIS helicopter, and an ESC scan re-detecting to prove
    // MSP came back does not make that a different pack. What must never
    // happen is the other direction — helicopter A's attestation showing on
    // B's card, which is what `AircraftSession` exists to make unwritable.
    const registry = await openRegistry();
    const first = AircraftSession.begin(await detect('ffff0123beef4567deadd00d', registry));
    first.attestPack('2026-08-05T02:01:00.000Z');

    const again = AircraftSession.begin(
      await detect('ffff0123beef4567deadd00d', registry),
      first,
    );
    expect(again.display.attestedAt).toBe('2026-08-05T02:01:00.000Z');

    const other = AircraftSession.begin(await detect('0011223344556677889900aa', registry), first);
    expect(other.display.attestedAt).toBeUndefined();
  });
});
