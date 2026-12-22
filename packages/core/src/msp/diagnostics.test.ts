// SPDX-License-Identifier: GPL-3.0-only

/**
 * Payloads here are built the way rotorflight-firmware writes them, field by
 * field, from `src/main/msp/msp.c`. A parser tested against bytes its own
 * author invented proves nothing, so each fixture below is a transcription of
 * the `sbufWrite*` sequence in the case it belongs to.
 */

import { describe, expect, it } from 'vitest';
import {
  explainPackSensing,
  parseBatteryConfig,
  parseCurrentMeters,
  parseMotorTelemetry,
  parseVoltageMeters,
  voltageMeterName,
  type FcDiagnostics,
} from './diagnostics.js';
import type { BatteryState } from './client.js';

const u16 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff];
const u32 = (value: number): number[] => [...u16(value & 0xffff), ...u16(value >>> 16)];

describe('parseVoltageMeters', () => {
  // case MSP_VOLTAGE_METERS: sbufWriteU8(id); sbufWriteU16(mV) — per meter.
  it('reads id and millivolts per meter', () => {
    const payload = Uint8Array.from([10, ...u16(24600), 20, ...u16(8100), 101, ...u16(24580)]);
    expect(parseVoltageMeters(payload)).toEqual([
      { id: 10, name: 'battery', volts: 24.6 },
      { id: 20, name: 'BEC / servo', volts: 8.1 },
      { id: 101, name: 'ESC 1', volts: 24.58 },
    ]);
  });

  it('is empty when the FC reports no readable meter', () => {
    expect(parseVoltageMeters(new Uint8Array(0))).toEqual([]);
  });
});

describe('voltageMeterName', () => {
  // sensors/voltage_ids.h assigns RANGES, not single values.
  it('names each range from the ids header', () => {
    expect(voltageMeterName(0)).toBe('none');
    expect(voltageMeterName(10)).toBe('battery');
    expect(voltageMeterName(20)).toBe('BEC / servo');
    expect(voltageMeterName(30)).toBe('bus / 5V');
    expect(voltageMeterName(40)).toBe('external');
    expect(voltageMeterName(50)).toBe('MCU / 3.3V');
    expect(voltageMeterName(100)).toBe('ESC combined');
    expect(voltageMeterName(102)).toBe('ESC 2');
    expect(voltageMeterName(200)).toBe('cell 1');
  });
});

describe('parseCurrentMeters', () => {
  // sbufWriteU8(id); sbufWriteU16(current/10); sbufWriteU16(capacity)
  it('reads 10mA steps as amps, and mAh as-is', () => {
    const payload = Uint8Array.from([10, ...u16(1234), ...u16(850)]);
    expect(parseCurrentMeters(payload)).toEqual([
      { id: 10, name: 'battery', amps: 12.34, drawn: 850 },
    ]);
  });
});

describe('parseBatteryConfig', () => {
  // capacity, cellCount, voltageMeterSource, currentMeterSource, then four
  // U16 per-cell thresholds in centivolts.
  const payload = Uint8Array.from([
    ...u16(5000),
    0, // cellCount 0 = auto-detect, the usual setting
    2, // VOLTAGE_METER_ESC
    2, // CURRENT_METER_ESC
    ...u16(330),
    ...u16(430),
    ...u16(415),
    ...u16(350),
    0,
    0,
  ]);

  it('reads the sources and the thresholds', () => {
    expect(parseBatteryConfig(payload)).toEqual({
      capacity: 5000,
      cellCount: 0,
      voltageMeterSource: 2,
      currentMeterSource: 2,
      minCellVoltage: 3.3,
      maxCellVoltage: 4.3,
      fullCellVoltage: 4.15,
      warningCellVoltage: 3.5,
    });
  });

  it('returns undefined rather than guessing at a short payload', () => {
    expect(parseBatteryConfig(payload.subarray(0, 10))).toBeUndefined();
  });
});

describe('parseMotorTelemetry', () => {
  // count, then per motor: U32 rpm, U16 errorRatio, U16 mV, U16 mA,
  // U16 mAh, U16 0.1C, U16 0.1C.
  const motor = (rpm: number, mv: number, ma: number, dC: number): number[] => [
    ...u32(rpm),
    ...u16(0),
    ...u16(mv),
    ...u16(ma),
    ...u16(0),
    ...u16(dC),
    ...u16(0),
  ];

  it('reads every motor in the frame', () => {
    const payload = Uint8Array.from([2, ...motor(2400, 24600, 15000, 412), ...motor(0, 0, 0, 0)]);
    const motors = parseMotorTelemetry(payload);
    expect(motors).toHaveLength(2);
    expect(motors[0]).toEqual({
      index: 0,
      rpm: 2400,
      errorRatio: 0,
      volts: 24.6,
      amps: 15,
      drawn: 0,
      celsius: 41.2,
      celsius2: 0,
    });
  });

  it('stops at the end of a truncated frame instead of reading past it', () => {
    const payload = Uint8Array.from([4, ...motor(1000, 100, 0, 0)]);
    expect(parseMotorTelemetry(payload)).toHaveLength(1);
  });
});

describe('explainPackSensing', () => {
  const base: FcDiagnostics = {
    voltageMeters: [],
    currentMeters: [],
    motors: [],
    unsupported: [],
    raw: {},
  };
  const sensed = (cellCount: number): BatteryState => ({
    cellCount,
    capacity: 0,
    voltage: cellCount * 4.11,
    drawn: 0,
    amps: 0,
  });
  const withConfig = (source: number, extra: Partial<FcDiagnostics> = {}): FcDiagnostics => ({
    ...base,
    battery: sensed(0), // the FC's default answer: no battery present
    batteryConfig: {
      capacity: 5000,
      cellCount: 0,
      voltageMeterSource: source,
      currentMeterSource: source,
      minCellVoltage: 3.3,
      maxCellVoltage: 4.3,
      fullCellVoltage: 4.15,
      warningCellVoltage: 3.5,
    },
    ...extra,
  });

  it('says plainly when an aircraft cannot sense its pack at all', () => {
    const said = explainPackSensing(withConfig(0));
    expect(said).toMatch(/no pack voltage sensing/);
    // The consequence matters more than the setting: no warning in flight.
    expect(said).toMatch(/low-voltage warning/);
  });

  it('does NOT promise a reading will settle when the FC reads nothing at all', () => {
    // The screen that produced this test showed "no pack sensed" in the status
    // bar and "pack voltage comes from ESC telemetry" on the aircraft, with a
    // meter reading 12.34V between them. Three surfaces, three stories.
    //
    // The FIRST version of this test asserted the message said "rescan" — and
    // it encoded a bug. On a real Goosky S2 Ultra `MSP_BATTERY_STATE` reads
    // 0.04V while ESC telemetry reads 11.28V, and it stays that way for an
    // hour, across a dozen rescans and a full power cycle (bench, 2026-08-05).
    // Nothing is settling: the FC's vbat input is not fed. "Rescan in a
    // moment" told the operator to wait for a condition that never arrives,
    // and they went round that loop four times.
    //
    // Note the fixture already described exactly that aircraft — `sensed(0)`
    // is 0V — so the test was asserting the wrong message about the right
    // hardware.
    const said = explainPackSensing(
      withConfig(2, {
        voltageMeters: [
          { id: 50, name: 'MCU / 3.3V', volts: 3.29 },
          { id: 100, name: 'ESC combined', volts: 12.34 },
          { id: 101, name: 'ESC 1', volts: 12.34 },
        ],
      }),
    );
    expect(said).toMatch(/ESC combined reads 12\.34V/);
    expect(said).toMatch(/not a reading still settling/);
    expect(said).toMatch(/however long you wait/);
    // Says what WILL work instead of what to wait for.
    expect(said).toMatch(/confirm the pack by hand/);
    expect(said).not.toMatch(/rescan in a moment/);
  });

  it('still offers a rescan when the FC IS reading a pack-sized voltage', () => {
    // The genuinely transient case, and the reason the branch above needs a
    // discriminator rather than replacing the message outright: the firmware
    // does want a few steady readings before it accepts a pack. The tell is
    // that the FC's own reading is pack-sized already.
    const said = explainPackSensing(
      withConfig(2, {
        battery: { cellCount: 0, capacity: 0, voltage: 12.3, drawn: 0, amps: 0 },
        voltageMeters: [
          { id: 50, name: 'MCU / 3.3V', volts: 3.29 },
          { id: 100, name: 'ESC combined', volts: 12.34 },
        ],
      }),
    );
    expect(said).toMatch(/reports no battery/);
    expect(said).toMatch(/ESC combined is reading 12\.34V/);
    expect(said).toMatch(/rescan/i);
  });

  it('never mistakes the MCU rail or the servo BEC for a pack', () => {
    // These read a few volts on a healthy aircraft with no battery at all, so
    // treating them as a measured pack would turn "no battery" into a
    // reassuring message about a battery that is not there.
    const said = explainPackSensing(
      withConfig(1, {
        voltageMeters: [
          { id: 50, name: 'MCU / 3.3V', volts: 3.29 },
          { id: 20, name: 'BEC / servo', volts: 8.1 },
          { id: 10, name: 'battery', volts: 0.04 },
        ],
      }),
    );
    expect(said).not.toMatch(/MCU/);
    expect(said).not.toMatch(/BEC/);
    expect(said).toMatch(/divider|nothing is connected/);
  });

  it('explains a silent ESC-sourced pack rather than leaving it a mystery', () => {
    expect(explainPackSensing(withConfig(2))).toMatch(/ESC telemetry.*no ESC is reporting/s);
  });

  it('stays quiet once the FC has accepted a pack', () => {
    // The FC is content; there is nothing to explain and saying anything would
    // be noise on every healthy aircraft.
    expect(
      explainPackSensing(
        withConfig(2, {
          battery: sensed(3),
          voltageMeters: [{ id: 100, name: 'ESC combined', volts: 12.34 }],
        }),
      ),
    ).toBeUndefined();
  });

  it('stays quiet when the FC did not answer the config request', () => {
    expect(explainPackSensing(base)).toBeUndefined();
  });
});

describe('explainPackSensing never contradicts itself about the same aircraft', () => {
  // Found on hardware 2026-08-05. The SAME helicopter, minutes apart:
  //   13:28  "the FC reports no battery, but ESC combined is reading 11.79V"
  //   13:30  "no pack voltage sensing configured … and never will"
  // The second is a claim about the hardware FOREVER, made from one MSP read,
  // and it flatly contradicted the first. The NONE branch returned before it
  // ever looked at the meters.
  const withNoneSourceAndLiveMeter = {
    batteryConfig: { voltageMeterSource: 0, currentMeterSource: 0 },
    voltageMeters: [{ id: 100, name: 'ESC combined', volts: 11.79 }],
    currentMeters: [],
    motors: [],
  } as unknown as Parameters<typeof explainPackSensing>[0];

  it('refuses to say "never" while a meter is reading a pack', () => {
    const said = explainPackSensing(withNoneSourceAndLiveMeter) ?? '';
    expect(said).toContain('11.79V');
    expect(said).toMatch(/disagree/);
    expect(said).not.toMatch(/never will/);
  });

  it('says UNMEASURED, which is what the operator has to act on', () => {
    // Not "there is no pack" and not "the pack is fine" — heliup does not know
    // which reading is true, and an ESC write gate depends on the answer.
    expect(explainPackSensing(withNoneSourceAndLiveMeter)).toMatch(/UNMEASURED/);
  });

  it('still reports plain absent sensing when nothing is measuring anything', () => {
    const quiet = {
      batteryConfig: { voltageMeterSource: 0, currentMeterSource: 0 },
      voltageMeters: [],
      currentMeters: [],
      motors: [],
    } as unknown as Parameters<typeof explainPackSensing>[0];
    const said = explainPackSensing(quiet) ?? '';
    expect(said).toMatch(/no low-voltage warning/);
    // Reported as what heliup read NOW, not as a permanent property.
    expect(said).toMatch(/read this just now/);
    expect(said).not.toMatch(/never will/);
  });
});
