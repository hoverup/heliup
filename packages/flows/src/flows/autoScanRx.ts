// SPDX-License-Identifier: GPL-3.0-only

/**
 * Automatic receiver discovery on connect — ONLY on a compatible FC.
 *
 * Reading the receiver goes through `serialpassthrough`, which ENDS the MSP
 * link: the firmware's byte pump has no exit command, so the FC must reboot
 * before it speaks MSP again. On a build without the DTR fix (Rotorflight
 * PR #639) that reboot is a physical replug of USB and the pack, so an
 * automatic scan would strand the operator on every connect. On a build WITH
 * it, closing the port drops DTR, the FC reboots on its own and heliup
 * reconnects in a few seconds — which is what makes an automatic scan
 * affordable at all. "Compatible" is `supportsPassthroughDtrReboot`: RTFL
 * >= 4.7.0, or this exact build already observed to come back by itself.
 *
 * Gates, in order:
 *   1. Compatible FC, or `{ status: 'incompatible' }` and nothing is touched.
 *   2. Disarmed, or `{ status: 'armed' }` — bridging the receiver UART cuts
 *      the RC link, which is never acceptable on a live helicopter.
 *   3. Scan. A receiver that answered is recorded; a SILENT one is not stored
 *      over the last good reading, because an automatic scan on a USB-only
 *      bench (receiver in WiFi mode, or unpowered) is no news about it.
 *
 * Never throws. `linkConsumed` says whether the caller must release the port
 * and wait for the FC to come back — true the moment the scan was entered,
 * whatever it found, because passthrough may already be running.
 */

import type { Registry, SerialTransport } from '@heliup/core';
import type { DeviceReadingsStore } from '../registry/deviceReadings.js';
import type { AircraftSession } from '../state/aircraftSession.js';
import {
  rxReadingFrom,
  scanAircraftRx,
  supportsPassthroughDtrReboot,
  type RxScanOutcome,
} from '../rx.js';
import { readArmedState } from './autoScanEscs.js';

export type RxDiscoveryStatus = 'scanned' | 'silent' | 'incompatible' | 'armed' | 'failed';

export interface AutoScanRxOutcome {
  readonly status: RxDiscoveryStatus;
  /** True when passthrough was entered: release the port and await the FC's reboot. */
  readonly linkConsumed: boolean;
  readonly outcome?: RxScanOutcome;
  readonly reason?: string;
}

export interface AutoScanRxInput {
  readonly transport: SerialTransport;
  readonly registry: Registry;
  readonly session: AircraftSession;
  readonly readings: DeviceReadingsStore;
  /** Optional arming-state check; defaults to an `MSP_STATUS` probe. */
  readonly isArmed?: () => Promise<boolean> | boolean;
  /** Fired only when every gate passes, right before entering passthrough. */
  readonly onStart?: () => void;
  /** Optional override for `scanAircraftRx` (used by unit tests). */
  readonly scan?: typeof scanAircraftRx;
  readonly onLog?: (message: string) => void;
  readonly mspTimeoutMs?: number;
}

export async function autoScanRxIfCompatible(input: AutoScanRxInput): Promise<AutoScanRxOutcome> {
  const log = input.onLog ?? ((): void => undefined);
  const aircraftId = input.session.aircraftId;
  let entered = false;
  try {
    const stored = await input.readings.get(aircraftId);
    if (
      !supportsPassthroughDtrReboot(input.session.detect.identity, stored?.passthroughSelfRebootBuild)
    ) {
      log('auto rx scan skipped: this FC build needs a replug to leave passthrough');
      return { status: 'incompatible', linkConsumed: false };
    }

    const armed =
      input.isArmed !== undefined
        ? await input.isArmed()
        : await readArmedState(input.transport, {
            ...(input.mspTimeoutMs !== undefined ? { timeoutMs: input.mspTimeoutMs } : {}),
            onLog: log,
          });
    if (armed) {
      log('auto rx scan skipped: aircraft is armed');
      return { status: 'armed', linkConsumed: false, reason: 'Aircraft is armed.' };
    }

    input.onStart?.();
    entered = true;
    const outcome = await (input.scan ?? scanAircraftRx)({
      transport: input.transport,
      registry: input.registry,
      aircraftId,
      onLog: (m) => log(`rx scan: ${m}`),
    });
    if (outcome.result.info === undefined) {
      log('auto rx scan: the receiver did not answer; keeping the last reading');
      return { status: 'silent', linkConsumed: true, outcome };
    }
    await input.readings.merge(aircraftId, { rx: rxReadingFrom(outcome.result) });
    return { status: 'scanned', linkConsumed: true, outcome };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`auto rx scan failed: ${reason}`);
    return { status: 'failed', linkConsumed: entered, reason };
  }
}
