// SPDX-License-Identifier: GPL-3.0-only

/**
 * Shared `MSP_BATTERY_STATE` probe with Rotorflight cell-count settle polling.
 *
 * Rotorflight resets `batteryCellCount` to 0 whenever ESC telemetry drops
 * (e.g. after a passthrough exit or reboot) and only re-latches it once
 * `isVoltageStable()` passes (~1–2 s). Both the pre-passthrough write gate and
 * connect-time auto ESC discovery share this single probe so polling policy
 * and error logging stay in one place.
 */

import {
  MSP,
  errorMessage,
  parseBatteryState,
  sleep,
  type BatteryState,
  type MspClient,
} from '@heliup/core';

export interface ProbeBatteryStateOptions {
  /** Max settle polls when voltage > 0 and cellCount === 0 (default 5). */
  readonly maxAttempts?: number;
  /** Max settle polls allowed while voltage === 0 (default 0). */
  readonly waitOnZeroVoltageAttempts?: number;
  /** Delay between polls in ms (default 500). */
  readonly intervalMs?: number;
  /** Diagnostic logger; errors are reported here rather than swallowed. */
  readonly onLog?: (message: string) => void;
}

/** True when the FC reports both a non-zero pack voltage and a latched cell count. */
export function hasFlightBattery(battery: BatteryState | undefined): boolean {
  return battery !== undefined && battery.voltage > 0 && battery.cellCount > 0;
}

/**
 * Read `MSP_BATTERY_STATE` and poll briefly for Rotorflight to latch
 * `cellCount` once pack voltage stabilises. Returns `undefined` if the FC
 * does not answer (logging the error via `onLog`).
 */
export async function probeBatteryState(
  msp: MspClient,
  options: ProbeBatteryStateOptions = {},
): Promise<BatteryState | undefined> {
  const maxAttempts = options.maxAttempts ?? 5;
  const waitOnZeroVoltageAttempts = options.waitOnZeroVoltageAttempts ?? 0;
  const intervalMs = options.intervalMs ?? 500;
  const log = options.onLog ?? ((): void => undefined);

  try {
    let battery: BatteryState | undefined = parseBatteryState(
      await msp.request(MSP.BATTERY_STATE),
    );
    for (let attempt = 0; attempt < maxAttempts && !hasFlightBattery(battery); attempt++) {
      if (battery === undefined) break;
      if (battery.voltage === 0 && attempt >= waitOnZeroVoltageAttempts) break;
      await sleep(intervalMs);
      battery = parseBatteryState(await msp.request(MSP.BATTERY_STATE));
    }
    return battery;
  } catch (error) {
    log(`battery probe failed: ${errorMessage(error)}`);
    return undefined;
  }
}
