// SPDX-License-Identifier: GPL-3.0-only

/**
 * Everything the flight controller will say about how it senses the aircraft.
 *
 * The detect flow reads what heliup needs to make a decision. This reads what
 * the FC *knows*, whether or not heliup currently has a use for it, and hands
 * the lot back as data for a caller to filter. Two reasons for that split:
 *
 *  - Facts explain each other. `MSP_BATTERY_STATE` reporting no battery is a
 *    dead end on its own; put it next to `MSP_BATTERY_CONFIG`'s
 *    `voltageMeterSource` and `MSP_VOLTAGE_METERS`' per-meter readings and it
 *    becomes "this aircraft measures its pack through ESC telemetry, which is
 *    not flowing while it sits on the bench". That is the difference between an
 *    operator chasing a fault and an operator understanding their helicopter.
 *  - What heliup can do about a device depends on what it can observe about it,
 *    and every one of those observations has so far turned out to matter later.
 *
 * Every field is transcribed from rotorflight-firmware `src/main/msp/msp.c`
 * with its writer cited, and every enum from the header that declares it.
 * Nothing here is inferred from a configurator's display.
 *
 * READ-ONLY: nothing in this file sends anything but a bare MSP request.
 */

import type { BatteryState } from './client.js';
import type { MspClient } from './client.js';
import { MSP, parseBatteryState } from './client.js';

/** `pg/battery.h: voltageMeterSource_e`. */
export const VOLTAGE_METER_SOURCE = ['NONE', 'ADC', 'ESC', 'FBUS'] as const;
/** `pg/battery.h: currentMeterSource_e`. */
export const CURRENT_METER_SOURCE = ['NONE', 'ADC', 'ESC', 'FBUS'] as const;

/**
 * `sensors/voltage_ids.h`. Ranges, not single values: 10-19 are battery
 * meters, 101+ are per-ESC. Named here so a reading can say "ESC 1" rather
 * than "meter 101".
 */
export function voltageMeterName(id: number): string {
  if (id === 0) return 'none';
  if (id >= 200) return `cell ${id - 200 + 1}`;
  if (id === 100) return 'ESC combined';
  if (id > 100) return `ESC ${id - 100}`;
  if (id >= 50) return 'MCU / 3.3V';
  if (id >= 40) return 'external';
  if (id >= 30) return 'bus / 5V';
  if (id >= 20) return 'BEC / servo';
  if (id >= 10) return 'battery';
  return `meter ${id}`;
}

/** `sensors/current_ids.h` — same shape as the voltage ids. */
export function currentMeterName(id: number): string {
  if (id === 0) return 'none';
  if (id === 100) return 'ESC combined';
  if (id > 100) return `ESC ${id - 100}`;
  if (id >= 10) return 'battery';
  return `meter ${id}`;
}

export interface VoltageMeterReading {
  readonly id: number;
  readonly name: string;
  /** Volts. The wire carries millivolts. */
  readonly volts: number;
}

export interface CurrentMeterReading {
  readonly id: number;
  readonly name: string;
  /** Amps. The wire carries 10mA steps. */
  readonly amps: number;
  /** mAh consumed. */
  readonly drawn: number;
}

export interface BatteryConfig {
  readonly capacity: number;
  /** 0 means "work it out from the voltage", which is the usual setting. */
  readonly cellCount: number;
  readonly voltageMeterSource: number;
  readonly currentMeterSource: number;
  /** Per-cell thresholds, in volts. */
  readonly minCellVoltage: number;
  readonly maxCellVoltage: number;
  readonly fullCellVoltage: number;
  readonly warningCellVoltage: number;
}

export interface MotorTelemetry {
  readonly index: number;
  readonly rpm: number;
  /** Percentage of DShot telemetry frames that did not decode. */
  readonly errorRatio: number;
  readonly volts: number;
  readonly amps: number;
  /** mAh consumed. */
  readonly drawn: number;
  readonly celsius: number;
  readonly celsius2: number;
}

/**
 * Read one command and return undefined rather than throwing.
 *
 * An FC that does not implement a command must not cost the caller every
 * other reading — the whole point of a broad sweep is that it degrades to
 * whatever the aircraft supports.
 */
async function tryRead(
  msp: MspClient,
  command: number,
): Promise<Uint8Array | undefined> {
  try {
    return await msp.request(command);
  } catch {
    return undefined;
  }
}

const u8 = (b: Uint8Array, at: number): number => b[at] ?? 0;
const u16 = (b: Uint8Array, at: number): number => u8(b, at) | (u8(b, at + 1) << 8);
const u32 = (b: Uint8Array, at: number): number =>
  (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;

/**
 * `MSP_VOLTAGE_METERS` — id + millivolts per meter, repeated.
 *
 * The FC writes only the meters that answered `voltageMeterRead`, so the
 * count is whatever fits: a meter missing from this list is a meter the FC
 * could not read, which is itself worth knowing.
 */
export function parseVoltageMeters(payload: Uint8Array): VoltageMeterReading[] {
  const out: VoltageMeterReading[] = [];
  for (let at = 0; at + 3 <= payload.length; at += 3) {
    const id = u8(payload, at);
    out.push({ id, name: voltageMeterName(id), volts: u16(payload, at + 1) / 1000 });
  }
  return out;
}

/** `MSP_CURRENT_METERS` — id, 10mA steps, mAh consumed, repeated. */
export function parseCurrentMeters(payload: Uint8Array): CurrentMeterReading[] {
  const out: CurrentMeterReading[] = [];
  for (let at = 0; at + 5 <= payload.length; at += 5) {
    const id = u8(payload, at);
    out.push({
      id,
      name: currentMeterName(id),
      amps: u16(payload, at + 1) / 100,
      drawn: u16(payload, at + 3),
    });
  }
  return out;
}

/** `MSP_BATTERY_CONFIG`. Cell voltages are written in centivolts. */
export function parseBatteryConfig(payload: Uint8Array): BatteryConfig | undefined {
  if (payload.length < 14) return undefined;
  return {
    capacity: u16(payload, 0),
    cellCount: u8(payload, 2),
    voltageMeterSource: u8(payload, 3),
    currentMeterSource: u8(payload, 4),
    minCellVoltage: u16(payload, 5) / 100,
    maxCellVoltage: u16(payload, 7) / 100,
    fullCellVoltage: u16(payload, 9) / 100,
    warningCellVoltage: u16(payload, 11) / 100,
  };
}

/**
 * `MSP_MOTOR_TELEMETRY` — a count, then 16 bytes per motor.
 *
 * Every value is zero unless something is actually feeding it: ESC sensor
 * telemetry, DShot telemetry or a frequency sensor. Zeros here with a healthy
 * aircraft mean "no telemetry source is running", not "the motor is stopped".
 */
export function parseMotorTelemetry(payload: Uint8Array): MotorTelemetry[] {
  const count = u8(payload, 0);
  const out: MotorTelemetry[] = [];
  for (let i = 0; i < count; i++) {
    const at = 1 + i * 16;
    if (at + 16 > payload.length) break;
    out.push({
      index: i,
      rpm: u32(payload, at),
      errorRatio: u16(payload, at + 4),
      volts: u16(payload, at + 6) / 1000,
      amps: u16(payload, at + 8) / 1000,
      drawn: u16(payload, at + 10),
      celsius: u16(payload, at + 12) / 10,
      celsius2: u16(payload, at + 14) / 10,
    });
  }
  return out;
}

export interface FcDiagnostics {
  /**
   * What the FC currently believes about the pack. Read here rather than left
   * to the caller because it only means anything NEXT TO the meters: on its
   * own, "no battery present" is a dead end, and a meter reading 12.34V is
   * just a number. Together they say which of the two is confused.
   */
  readonly battery?: BatteryState;
  readonly batteryConfig?: BatteryConfig;
  readonly voltageMeters: readonly VoltageMeterReading[];
  readonly currentMeters: readonly CurrentMeterReading[];
  readonly motors: readonly MotorTelemetry[];
  /** Commands this FC did not answer — a fact about the aircraft, not an error. */
  readonly unsupported: readonly number[];
  /**
   * The RAW PAYLOAD of every command that answered, keyed by command number.
   *
   * Kept because a decoded field can only ever be as right as the layout it was
   * decoded with, and a wrong layout is invisible from the decoded side: heliup
   * read Rotorflight's MSP_BATTERY_STATE with Betaflight's field order for
   * months and reported a 12.36 V pack as 0.04 V with every test passing. Bytes
   * beside the fields is what makes that a five-second diagnosis instead of a
   * bench session — so nothing here is dropped after parsing.
   */
  readonly raw?: Readonly<Record<number, Uint8Array>>;
}

/**
 * Ask the FC everything it will say about its own sensing, in one pass.
 *
 * MSP is strictly in-order with ONE consumer, so this must own the link for
 * its duration — never run it against a transport a CLI session or a
 * passthrough hand-over is using.
 */
export async function readFcDiagnostics(msp: MspClient): Promise<FcDiagnostics> {
  const unsupported: number[] = [];
  const raw: Record<number, Uint8Array> = {};
  const read = async (command: number): Promise<Uint8Array | undefined> => {
    const payload = await tryRead(msp, command);
    if (payload === undefined) unsupported.push(command);
    else raw[command] = payload;
    return payload;
  };

  const batteryBytes = await read(MSP.BATTERY_STATE);
  const configBytes = await read(MSP.BATTERY_CONFIG);
  const voltageBytes = await read(MSP.VOLTAGE_METERS);
  const currentBytes = await read(MSP.CURRENT_METERS);
  const motorBytes = await read(MSP.MOTOR_TELEMETRY);

  const batteryConfig =
    configBytes !== undefined ? parseBatteryConfig(configBytes) : undefined;
  const battery = batteryBytes !== undefined ? parseBatteryState(batteryBytes) : undefined;
  return {
    ...(battery !== undefined ? { battery } : {}),
    ...(batteryConfig !== undefined ? { batteryConfig } : {}),
    voltageMeters: voltageBytes !== undefined ? parseVoltageMeters(voltageBytes) : [],
    currentMeters: currentBytes !== undefined ? parseCurrentMeters(currentBytes) : [],
    motors: motorBytes !== undefined ? parseMotorTelemetry(motorBytes) : [],
    unsupported,
    raw,
  };
}

/**
 * Say why the pack reads the way it does.
 *
 * The rule this exists to enforce: heliup must never say two things at once.
 * The first version of this looked only at motor telemetry, so on a real
 * aircraft it printed "pack voltage comes from ESC telemetry" — reading as
 * all-is-well — on the same screen as a status bar saying "no pack sensed",
 * while a voltage meter sat there reporting 12.34V. Three surfaces, three
 * different stories, none of them wrong on its own.
 *
 * So the FC's own verdict comes first. If it says there is no battery, that is
 * the thing to explain, and the meters are the evidence used to explain it.
 *
 * Returns undefined when there is nothing to explain, so a caller can show
 * this only when it earns its place.
 */
export function explainPackSensing(diagnostics: FcDiagnostics): string | undefined {
  const config = diagnostics.batteryConfig;
  if (config === undefined) return undefined;
  const source = VOLTAGE_METER_SOURCE[config.voltageMeterSource] ?? 'unknown';
  // Meters that are actually carrying a pack-sized voltage, whatever the FC
  // has decided about them.
  const live = diagnostics.voltageMeters.filter(
    (meter) => meter.volts >= 1 && !isHousekeepingMeter(meter.id),
  );
  const sensed = diagnostics.battery !== undefined && diagnostics.battery.cellCount > 0;

  if (source === 'NONE') {
    // NEVER assert this while something is measuring a pack. The check used to
    // return here before looking at the meters, so on a real aircraft heliup
    // said "no pack sensing, and never will" at 13:30 and "a meter is reading
    // 11.79V" at 13:28 — about the same helicopter, minutes apart, with the
    // second reading contradicting the first outright.
    //
    // "and never will" is a claim about the hardware forever, made from ONE
    // MSP read. When a meter is live, the read is the thing in doubt.
    if (live.length > 0) {
      const best = live.reduce((a, b) => (b.volts > a.volts ? b : a));
      return (
        `The flight controller reports no pack voltage sensing configured, yet ${best.name} ` +
        `is reading ${best.volts.toFixed(2)}V. Those disagree, so heliup will not tell you ` +
        'which is true. Treat the pack as UNMEASURED — no low-voltage warning can be relied ' +
        'on until this is resolved in the configurator.'
      );
    }
    return (
      'The flight controller reports no pack voltage sensing configured, so it cannot see a ' +
      'battery and there is no low-voltage warning in flight. heliup read this just now — if ' +
      'you expected sensing here, check the battery configuration rather than assuming the ' +
      'hardware lacks it.'
    );
  }

  // The FC is happy. Nothing to explain, whatever the source.
  if (sensed) return undefined;

  // The FC says no battery, but something is measuring one. This is the case
  // worth naming precisely — it is not a fault, and it is not nothing.
  if (live.length > 0) {
    const best = live.reduce((a, b) => (b.volts > a.volts ? b : a));
    // The FC's OWN vbat reading is the discriminator, and this branch used to
    // ignore it: it said "this usually settles on its own — rescan in a moment"
    // whatever the numbers were.
    //
    // On a Goosky S2 Ultra it never settles. `MSP_BATTERY_STATE` reports 0
    // cells at 0.04V while ESC telemetry reads 11.28V — for an hour, across a
    // dozen rescans and a full power cycle (bench, 2026-08-05). Nothing is
    // stabilising; the FC's vbat input simply is not fed. Telling an operator
    // to wait for a condition that will never arrive sent them round the same
    // loop four separate times.
    //
    // Near-zero on the FC's own reading is the tell: a pack that is merely
    // settling still reads pack-sized.
    const fcVolts = diagnostics.battery?.voltage;
    if (fcVolts !== undefined && fcVolts < 1) {
      return (
        `The flight controller's own battery reading is ${fcVolts.toFixed(2)}V while ` +
        `${best.name} reads ${best.volts.toFixed(2)}V. That is not a reading still ` +
        'settling — the pack is connected, but nothing is feeding the FC\'s voltage ' +
        'input, so it will keep reporting no battery however long you wait. heliup ' +
        'cannot use pack voltage as a safety check on this aircraft, and an ESC write ' +
        'will ask you to confirm the pack by hand instead.'
      );
    }
    return (
      `The flight controller reports no battery, but ${best.name} is reading ` +
      `${best.volts.toFixed(2)}V. It takes a few seconds of steady readings before the ` +
      'firmware accepts a pack, so this may settle on its own — rescan in a moment. ' +
      'If it persists, the pack is connected but heliup cannot use its voltage as a safety ' +
      'check.'
    );
  }

  if (source === 'ESC') {
    return 'Pack voltage comes from ESC telemetry on this aircraft, and no ESC is reporting ' +
      'any. Some setups only send it once the motors are live, so this can be normal on the ' +
      'bench — but it does mean the flight controller cannot see the pack right now.';
  }
  if (source === 'ADC') {
    const battery = diagnostics.voltageMeters.find((meter) => meter.id >= 10 && meter.id < 20);
    if (battery === undefined) {
      return 'Pack voltage is configured to come from the analogue input, but the flight ' +
        'controller is not reporting a battery meter at all.';
    }
    return `Pack voltage is configured to come from the analogue input, which is reading ` +
      `${battery.volts.toFixed(2)}V. Either nothing is connected to it or the divider is ` +
      'not set up for this board.';
  }
  return undefined;
}

/**
 * Meters that read a few volts whatever the pack is doing, and so must never
 * be mistaken for one. The MCU rail sits at 3.3V and the servo BEC at 5-8V on
 * a healthy aircraft with no battery attached at all.
 */
function isHousekeepingMeter(id: number): boolean {
  return id >= 20 && id < 60;
}
