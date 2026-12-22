// SPDX-License-Identifier: GPL-3.0-only

/**
 * The two derivations every surface is a view of, and the one branch that had
 * no test at all: a pack reading that has AGED OUT.
 *
 * It is the branch that matters because the FC keeps running on USB with the
 * pack pulled — nothing re-enumerates, no event fires, and no re-detect need
 * happen — so age is the ONLY thing that can notice. A number left on screen as
 * though it were current is a claim about a battery that may not be connected,
 * and the screen has to say so in the same terms the session does: it asks
 * `batteryIfFresh()` rather than re-deriving the verdict from a timestamp and
 * hoping the two agree. Them disagreeing about exactly that is what made an
 * unpassable ESC-write gate invisible on a real S2 Ultra.
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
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
import { AircraftSession, LIVE_BATTERY_MAX_AGE_MS } from '../state/aircraftSession.js';
import { aircraftPack, aircraftTree, packHeldFor } from './aircraft.js';

const manifest = loadManifest(manifestJson);

/**
 * Detect an aircraft.
 *
 * `registry` matters: an aircraft's id is minted on first sight and keyed to
 * its STM32 uid, so a FRESH registry mints a new id every time — even for the
 * same uid. A test about carrying state across two detections of ONE aircraft
 * must share a registry, or it proves nothing.
 */
async function detect(
  uid = 'aabbccddeeff00112233445566',
  registry?: Registry,
): Promise<DetectResult> {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, { fcVersion: '4.5.1', uid });
  const into = registry ?? (await Registry.open(new MemoryRegistryStore(), { manifest }));
  return detectAircraft({ transport: host, registry: into, msp: { timeoutMs: 500 } });
}

const healthy: BatteryState = { cellCount: 6, capacity: 5000, voltage: 24.6, drawn: 0, amps: 0 };

afterEach(() => {
  vi.useRealTimers();
});

describe('aircraftPack', () => {
  it('shows a fresh reading as held, and does not call it expired', async () => {
    const detected = await detect();
    const session = AircraftSession.begin(detected);
    session.observeBattery(healthy);

    const region = aircraftPack({ detect: detected, session });
    expect(region.details.some((d) => d.value.includes('24.60'))).toBe(true);
    expect(region.summary).not.toMatch(/too old|expired/i);
  });

  it('marks a held reading EXPIRED once it stops standing for the pack', async () => {
    // The branch with no test. `packHeldFor` still hands the number over —
    // deliberately: an operator has to be able to see what heliup measured and
    // when — while `heldExpired` is what stops it being read as current.
    vi.useFakeTimers();
    const detected = await detect();
    const session = AircraftSession.begin(detected);
    session.observeBattery(healthy);

    const fresh = aircraftPack({ detect: detected, session });
    vi.advanceTimersByTime(LIVE_BATTERY_MAX_AGE_MS + 1);
    const stale = aircraftPack({ detect: detected, session });

    expect(session.batteryIfFresh()).toBeUndefined();
    expect(packHeldFor(session, detected.aircraft.id)?.battery).toEqual(healthy);
    // The verdict comes from the session, so the screen and the gate cannot
    // disagree about the age of one reading.
    expect(JSON.stringify(fresh)).not.toMatch(/stale/i);
    expect(JSON.stringify(stale)).toMatch(/stale/i);
  });

  it('never lends one helicopter’s attestation to another', async () => {
    // There is no longer a parameter to get this wrong through: the
    // attestation is recorded ON the session, so it can only ever be the
    // session's own aircraft that made it. What is left to check is that a
    // session belonging to a DIFFERENT board contributes nothing at all.
    const detected = await detect();
    const other = await detect('112233445566778899aabbcc');
    const session = AircraftSession.begin(detected);
    session.attestPack();

    const mine = aircraftPack({ detect: detected, session });
    const theirs = aircraftPack({ detect: other, session });

    expect(JSON.stringify(mine)).toMatch(/vouch|attest|confirmed|you/i);
    expect(JSON.stringify(theirs)).not.toEqual(JSON.stringify(mine));
  });

  it('shows what the FC last said, and clears it for a different helicopter', async () => {
    // `telemetry` was a module-level variable that no detect ever cleared, so
    // helicopter A's pack voltage stayed on the card while B was on the cable.
    const detected = await detect();
    const session = AircraftSession.begin(detected);
    session.observeTelemetry({ battery: healthy });
    expect(JSON.stringify(aircraftPack({ detect: detected, session }))).toContain('24.60');

    // A different board: `begin` carries nothing, so there is nothing to show.
    const other = await detect('112233445566778899aabbcc');
    const next = AircraftSession.begin(other, session);
    expect(JSON.stringify(aircraftPack({ detect: other, session: next }))).not.toContain('24.60');
  });

  it('carries the pack card across a re-detect of the SAME helicopter', async () => {
    // The scan-then-re-detect sequence: the card must not blank itself every
    // time heliup proves the FC took the MSP link back.
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const detected = await detect(undefined, registry);
    const session = AircraftSession.begin(detected);
    session.observeTelemetry({ battery: healthy });
    const again = AircraftSession.begin(await detect(undefined, registry), session);
    expect(again.display.telemetry?.battery).toEqual(healthy);
  });

  it('says nothing is connected when nothing is', () => {
    expect(aircraftPack({}).kind).toBe('no-link');
  });
});

describe('packHeldFor', () => {
  it('holds nothing without an aircraft to hold it for', async () => {
    const detected = await detect();
    const session = AircraftSession.begin(detected);
    session.observeBattery(healthy);
    expect(packHeldFor(session, undefined)).toBeUndefined();
    expect(packHeldFor(undefined, detected.aircraft.id)).toBeUndefined();
  });

  it('stamps the reading from the SESSION, never from a copy', async () => {
    // One clock. A second timestamp kept beside this one is a second source of
    // truth for the fact the screen and the gate must never disagree about.
    const detected = await detect();
    const session = AircraftSession.begin(detected);
    session.observeBattery(healthy);
    const held = packHeldFor(session, detected.aircraft.id);
    expect(held?.at).toBe(new Date(session.live.batteryAt as number).toISOString());
  });
});

describe('aircraftTree', () => {
  it('has nothing to describe before anything has been detected', () => {
    expect(aircraftTree(undefined, undefined)).toBeUndefined();
  });

  it('describes the flight controller from the detection alone', async () => {
    const detected = await detect();
    const tree = aircraftTree(detected, undefined);
    expect(tree?.name).toBe(detected.aircraft.name);
    const fc = tree?.children?.find((child) => child.kind === 'fc');
    expect(fc?.version).toBe('4.5.1');
  });
});
