// SPDX-License-Identifier: GPL-3.0-only

/**
 * Pack-gated automatic ESC discovery on connect.
 *
 * Entering the FC's 4-way passthrough interface stops motor signals and adds
 * a multi-second settle window, so heliup must NEVER do it blindly on a
 * USB-only connect or on a live, armed helicopter:
 *
 *   1. Safety gate: if the FC reports itself armed (`MSP_STATUS` BOXARM bit),
 *      skip immediately and return `{ status: 'armed', reason }`.
 *   2. Pack gate: if no flight battery is sensed (`voltage <= 0` or
 *      `cellCount === 0` or unavailable), skip immediately with ~0 ms overhead
 *      and return `{ status: 'needs-battery' }`.
 *   3. Otherwise (disarmed AND pack sensed): notify `onStart`, run the
 *      read-only `scanAircraftEscs` flow (which records ESC versions, exits
 *      4-way cleanly via `InterfaceExit`), and return
 *      `{ status: 'scanned', escCount }`.
 *
 * Any failure is isolated: this function never throws and never tears down
 * the FC connection.
 */

import {
  MspClient,
  type BatteryState,
  type Registry,
  type SerialTransport,
} from '@heliup/core';
import { hasFlightBattery, probeBatteryState } from '../battery.js';
import { escReadingsFrom, scanAircraftEscs, type EscScanOutcome } from '../esc.js';
import type { DeviceReadingsStore } from '../registry/deviceReadings.js';
import type { AircraftSession } from '../state/aircraftSession.js';

export type EscDiscoveryStatus = 'scanned' | 'needs-battery' | 'armed' | 'failed';

export interface AutoScanEscsOutcome {
  readonly status: EscDiscoveryStatus;
  readonly escCount?: number;
  readonly reason?: string;
}

/**
 * `MSP_STATUS` (Betaflight/Rotorflight shared command id 101).
 * Payload layout:
 * - u16 cycleTime (0)
 * - u16 i2cError (2)
 * - u16 activeSensors (4)
 * - u32 flightModeFlags (6) — bit 0 (BOXARM) is set while armed.
 */
const MSP_STATUS = 101;
const BOXARM_BIT = 0x01;

function parseArmedFromMspStatus(payload: Uint8Array): boolean {
  if (payload.length < 10) return false;
  const flightModeFlags =
    ((payload[6] ?? 0) |
      ((payload[7] ?? 0) << 8) |
      ((payload[8] ?? 0) << 16) |
      ((payload[9] ?? 0) << 24)) >>>
    0;
  return (flightModeFlags & BOXARM_BIT) !== 0;
}

/**
 * Read the FC's armed state over MSP (`MSP_STATUS` BOXARM bit).
 *
 * An unsupported command or a read error answers `false`: the probe exists to
 * refuse passthrough on an aircraft that SAYS it is armed, and a board that
 * cannot say is the bench case, not the flying one.
 */
export async function readArmedState(
  transport: SerialTransport,
  options?: { readonly timeoutMs?: number; readonly onLog?: (message: string) => void },
): Promise<boolean> {
  const msp = new MspClient(transport, { timeoutMs: options?.timeoutMs ?? 800 });
  await msp.open();
  try {
    return parseArmedFromMspStatus(await msp.request(MSP_STATUS));
  } catch (error) {
    options?.onLog?.(
      `MSP_STATUS probe failed (treating as disarmed): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  } finally {
    msp.detach();
  }
}

export interface AutoScanEscsInput {
  readonly transport: SerialTransport;
  readonly registry: Registry;
  readonly session: AircraftSession;
  readonly readings?: DeviceReadingsStore;
  /**
   * Optional explicit battery reading from the live FC. When omitted, falls
   * back to `session.live.battery`, or probes `MSP_BATTERY_STATE` directly.
   */
  readonly battery?: BatteryState;
  /**
   * Optional arming-state check. When omitted, probes `MSP_STATUS` (cmd 101)
   * directly; an unsupported command or read error is treated as disarmed.
   */
  readonly isArmed?: () => Promise<boolean> | boolean;
  /** Fired only when both gates pass, right before entering 4-way passthrough. */
  readonly onStart?: () => void;
  /** Optional override for `scanAircraftEscs` (used by unit tests). */
  readonly scan?: typeof scanAircraftEscs;
  /** Called after a successful scan with the full outcome. */
  readonly onScanned?: (outcome: EscScanOutcome) => void | Promise<void>;
  readonly onLog?: (message: string) => void;
  /** Timeout for the pre-flight MSP probes (default 800 ms). */
  readonly mspTimeoutMs?: number;
}

/**
 * Probe arming state and flight battery presence, and run a read-only ESC scan
 * only when the aircraft is disarmed and powered by a flight pack.
 *
 * Never throws: failures are logged via `onLog` and returned as
 * `{ status: 'failed', reason }`.
 */
export async function autoScanEscsIfPowered(
  input: AutoScanEscsInput,
): Promise<AutoScanEscsOutcome> {
  const log = input.onLog ?? ((): void => undefined);
  const timeoutMs = input.mspTimeoutMs ?? 800;

  try {
    let battery = input.battery ?? input.session.live.battery;
    let armed = false;

    // Probe on the wire whenever no settled flight pack is known yet — a
    // transient 0V or 0S reading cached on session.live must not short-circuit
    // the settle-wait loop.
    const needBatteryProbe = input.battery === undefined && !hasFlightBattery(battery);
    const needArmedProbe = input.isArmed === undefined;

    if (input.isArmed !== undefined) {
      armed = await input.isArmed();
    } else if (needArmedProbe) {
      armed = await readArmedState(input.transport, { timeoutMs, onLog: log });
    }

    if (!armed && needBatteryProbe) {
      const msp = new MspClient(input.transport, { timeoutMs });
      await msp.open();
      try {
        // ESC telemetry takes a moment after power-up, and Rotorflight only
        // latches the cell count once the voltage is stable, so poll briefly
        // before giving up.
        battery = await probeBatteryState(msp, {
          waitOnZeroVoltageAttempts: 2,
          onLog: log,
        });
        if (battery !== undefined) {
          input.session.observeBattery(battery);
          input.session.observeTelemetry({ battery });
        }
      } finally {
        msp.detach();
      }
    }

    // Gate 1 (safety): never enter 4-way passthrough while armed.
    if (armed) {
      log('auto esc scan skipped: aircraft is armed');
      return { status: 'armed', reason: 'Aircraft is armed.' };
    }

    // Gate 2 (pack presence): skip 4-way completely on USB-only connections.
    if (!hasFlightBattery(battery)) {
      log('auto esc scan skipped: no flight battery sensed');
      return { status: 'needs-battery' };
    }

    // Disarmed AND pack is sensed — run the read-only scan.
    input.onStart?.();
    const scanFn = input.scan ?? scanAircraftEscs;
    const outcome = await scanFn({
      transport: input.transport,
      registry: input.registry,
      aircraftId: input.session.aircraftId,
      onLog: (m) => log(`esc scan: ${m}`),
    });

    if (outcome.result.battery !== undefined) {
      input.session.observeBattery(outcome.result.battery, outcome.result.escCount);
      input.session.observeTelemetry({ battery: outcome.result.battery });
    }
    if (input.readings !== undefined) {
      await input.readings.merge(input.session.aircraftId, {
        escs: escReadingsFrom(outcome.result),
      });
    }
    await input.onScanned?.(outcome);

    return { status: 'scanned', escCount: outcome.result.escCount };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`auto esc scan failed: ${reason}`);
    return { status: 'failed', reason };
  }
}
