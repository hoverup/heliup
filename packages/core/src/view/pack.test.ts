// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { BatteryState, FcDiagnostics } from '../index.js';
import { describePack, packGauge } from './pack.js';

const describeAge = (at: string): string => `at ${at}`;

/**
 * The row's label. Named here rather than repeated because it says what the
 * row IS: the last reading taken at the pre-passthrough moment. It used to
 * read "Held for an ESC write", which described a gate that no longer works
 * that way — see `heldDetail`.
 */
const HELD_LABEL = 'Last measured before passthrough';

const battery = (over: Partial<BatteryState> = {}): BatteryState => ({
  cellCount: 6,
  capacity: 0,
  voltage: 24.6,
  drawn: 0,
  amps: 0,
  ...over,
});

const diagnostics = (over: Partial<FcDiagnostics> = {}): FcDiagnostics => ({
  motors: [],
  voltageMeters: [],
  currentMeters: [],
  unsupported: [],
  ...over,
});

describe('describePack', () => {
  it('says nothing is connected rather than nothing is known', () => {
    const pack = describePack({ connected: false, describeAge });
    expect(pack.kind).toBe('no-link');
    expect(pack.summary).toContain('no flight controller');
  });

  it('reports a healthy measured pack in volts, cells and per-cell', () => {
    const pack = describePack({ connected: true, sample: { battery: battery() }, describeAge });
    expect(pack.kind).toBe('measured');
    expect(pack.severity).toBe('ok');
    expect(pack.summary).toBe('24.60 V · 6S · 4.10 V/cell');
  });

  it('calls a flat pack what it is, and says the write will refuse', () => {
    // Not amber, and not "update available": heliup READ this one and it is
    // below the floor, and there is no override past that in the flash path.
    const pack = describePack({
      connected: true,
      sample: { battery: battery({ voltage: 19.8 }) },
      describeAge,
    });
    expect(pack.kind).toBe('flat');
    expect(pack.severity).toBe('bad');
    expect(pack.note).toContain('refuse to start');
  });

  it('distinguishes a pack the FC cannot see from a pack that is not there', () => {
    // A zero cell count is `BATTERY_NOT_PRESENT` — the firmware's statement
    // about its own sensing. On the reference S2 Ultra it says that with a
    // full pack plugged in, because vbat comes from ESC telemetry.
    const pack = describePack({
      connected: true,
      sample: { battery: battery({ cellCount: 0, voltage: 0.1 }) },
      describeAge,
    });
    expect(pack.kind).toBe('not-sensed');
    // A WORD ON THE ROW. `summary` is what the rail prints where a version
    // belongs, and it read `not measurable here — the FC reads 0.00 V and
    // reports no pack`: a sentence, ellipsised, on an always-visible row. The
    // reading is a field and the explanation is the note, both of which the
    // selected device's detail draws.
    expect(pack.summary).toBe('no pack sensed');
    expect(pack.details.some((detail) => detail.label === 'FC reading')).toBe(true);
    expect(pack.note).toContain('vouch for the pack');
  });

  it('shows the last pre-passthrough reading separately from what it reads now', () => {
    // Two facts, stated as two facts: what the FC says right now, and what the
    // last ESC scan measured at the instant before MSP went away. Agreeing is
    // how an operator knows the pack heliup measures is the one on the bench.
    const withHeld = describePack({
      connected: true,
      sample: { battery: battery() },
      held: { battery: battery({ voltage: 24.4 }), at: '2026-08-05T10:00:00Z' },
      describeAge,
    });
    const row = withHeld.details.find((d) => d.label === HELD_LABEL);
    expect(row?.value).toContain('24.40 V');
    expect(row?.value).toContain('at 2026-08-05T10:00:00Z');
  });

  it('never tells the operator to take a reading before an ESC write', () => {
    // THE USER-FACING HALF OF THE GATE BUG. This row read "nothing — ... so
    // scan the ESCs before a write", which was true only while the gate
    // consulted a cache somebody had to fill. A write now takes its own
    // reading as it enters passthrough, so that instruction sends an operator
    // round a loop that cannot help — and it was on screen at the same moment
    // a real S2 Ultra was refusing writes for want of a reading it had.
    const region = describePack({ connected: true, sample: { battery: battery() }, describeAge });

    // The row is ABSENT, not reworded. It used to explain in two sentences
    // that no reading had been taken and that none was needed — a paragraph
    // about a non-event, on a card, forever. The absence had a consequence
    // once; now it has none, so it gets no words.
    expect(region.details.find((d) => d.label === HELD_LABEL)).toBeUndefined();
    const said = [region.note ?? '', ...region.details.map((d) => d.value)].join('\n');
    expect(said).not.toMatch(/scan the ESCs before/i);
    expect(said).not.toMatch(/before a write/i);
  });

  it('never lets an attestation read as a measurement', () => {
    const pack = describePack({
      connected: true,
      sample: { battery: battery({ cellCount: 0, voltage: 0 }) },
      attestedAt: '2026-08-05T10:00:00Z',
      describeAge,
    });
    const attested = pack.details.find((d) => d.label === 'Attested by you');
    expect(attested?.value).toContain('has NOT measured it');
    // Still not an "ok" pack: the operator's word is not a reading.
    expect(pack.severity).toBe('unknown');
  });

  it('says when nothing has asked yet, which is not the same as no pack', () => {
    const pack = describePack({ connected: true, describeAge });
    expect(pack.kind).toBe('unsampled');
    expect(pack.summary).toBe('not read yet');
  });

  it('carries the firmware’s own explanation of a sensing gap', () => {
    const pack = describePack({
      connected: true,
      diagnostics: diagnostics({
        battery: battery({ cellCount: 0, voltage: 0 }),
        batteryConfig: {
          capacity: 0,
          cellCount: 0,
          voltageMeterSource: 2,
          currentMeterSource: 2,
          minCellVoltage: 3.3,
          maxCellVoltage: 4.3,
          fullCellVoltage: 4.1,
          warningCellVoltage: 3.5,
        },
      }),
      describeAge,
    });
    expect(pack.details[0]).toEqual({ label: 'Measured via', value: 'ESC' });
    expect(pack.note).toContain('ESC telemetry');
  });
});

describe('a past reading that has aged out', () => {
  // Nothing is gated on this any more, but a stale voltage displayed as though
  // it were current is its own lie — the FC keeps running on USB with the pack
  // pulled, so age is the only thing that can catch it. "Never measured" and
  // "measured, but long ago" still look identical from outside and still mean
  // different things, so the region tells them apart.
  const held = { battery: battery(), at: '2026-08-05T12:00:00.000Z' };

  it('marks the reading as no longer current rather than just showing its age', () => {
    const region = describePack({
      connected: true,
      held,
      heldExpired: true,
      describeAge: () => '9 minutes ago',
    });
    const line = region.details.find((d) => d.label === HELD_LABEL);
    // One word, not a sentence: it reports staleness and asks for nothing,
    // because nothing is blocked on it.
    expect(line?.value).toMatch(/stale/);
    expect(line?.value).not.toMatch(/[Rr]escan/);
  });

  it('does not say that about a reading still recent enough to show', () => {
    const region = describePack({
      connected: true,
      held,
      describeAge: () => '20 seconds ago',
    });
    const line = region.details.find((d) => d.label === HELD_LABEL);
    expect(line?.value).not.toMatch(/too old/i);
    expect(line?.value).toMatch(/20 seconds ago/);
  });

  it('says nothing at all when nothing was ever measured', () => {
    const region = describePack({ connected: true, describeAge: () => 'never' });
    expect(region.details.find((d) => d.label === HELD_LABEL)).toBeUndefined();
  });
});

describe('packGauge — the pack as a MACHINE gauge', () => {
  it('carries the reading, the tooltip and the severity for a measured pack', () => {
    const gauge = packGauge(
      describePack({ connected: true, sample: { battery: battery() }, describeAge }),
    );
    expect(gauge).toEqual({
      severity: 'ok',
      statusText: 'measured, above the write floor',
      text: '24.60 V · 6S · 4.10 V/cell',
    });
  });

  it('goes red for a pack below the write floor', () => {
    const gauge = packGauge(
      describePack({
        connected: true,
        sample: { battery: battery({ voltage: 19.2 }) },
        describeAge,
      }),
    );
    expect(gauge?.severity).toBe('error');
    expect(gauge?.statusText).toContain('floor');
  });

  it('says "no pack sensed" when the FC answered and cannot see one', () => {
    const gauge = packGauge(
      describePack({
        connected: true,
        sample: { battery: battery({ cellCount: 0, voltage: 0 }) },
        describeAge,
      }),
    );
    expect(gauge?.text).toBe('no pack sensed');
    expect(gauge?.severity).toBe('unknown');
  });

  it('is ABSENT — not a dead row — while there is nothing to say', () => {
    // `no-link` is the precondition the screen is already asking for, and
    // `unsampled` stopped mattering the day the ESC write gate started taking
    // its own reading at passthrough entry. Absent, never disabled.
    expect(packGauge(describePack({ connected: false, describeAge }))).toBeUndefined();
    expect(packGauge(describePack({ connected: true, describeAge }))).toBeUndefined();
  });
});
