// SPDX-License-Identifier: GPL-3.0-only

/**
 * Detecting an aircraft, and everything that follows from it.
 *
 * Extracted out of the original monolithic app shell, which had grown to 1400 lines doing
 * three unrelated jobs at once: element references, flow orchestration, and
 * application state. That mixture is why every attempt to work on two things
 * at a time collided in one file, and it is where the fourteen module-level
 * `let`s live whose invariants nothing enforced.
 *
 * One of those invariants failing was not cosmetic. `preFlashBattery` was set
 * by an ESC scan and never cleared, while cached readings restored on detect
 * re-enabled the "Update firmware" button — so aircraft B's ESC write could be
 * gated by aircraft A's healthy pack. A measurement standing in for a
 * helicopter nobody had measured.
 *
 * This module returns an `AircraftSession` instead: one object, created fresh
 * per detection, holding everything true of the aircraft on the cable. The
 * stale reading cannot be carried forward because there is nothing to carry it
 * in. It also keeps the distinction that produced the bug — remembered facts
 * (versions, diagnostics) may be restored from storage and are marked as
 * memories; live facts (the pack) can only be measured.
 *
 * No DOM. The caller supplies logging and gets state back.
 */

import type { Registry, SerialTransport } from '@heliup/core';
import { detectAircraft } from '../detect.js';
import { AircraftSession } from '../state/aircraftSession.js';
import { describeAge, type DeviceReadingsStore } from '../registry/deviceReadings.js';

export interface DetectFlowInput {
  readonly transport: SerialTransport;
  readonly registry: Registry;
  readonly readings: DeviceReadingsStore;
  /**
   * The session being replaced, when this detection is continuing work on the
   * aircraft already on the cable rather than meeting a new one.
   *
   * Only live readings can survive it, and only when the STM32 UID matches —
   * see `AircraftSession.begin`. Passing it is what makes the ESC battery gate
   * reachable at all: the scan samples the pack and then re-detects, so
   * without this the reading is destroyed by the very call that proves it was
   * safely taken.
   */
  readonly previous?: AircraftSession | undefined;
  readonly onLog?: (message: string) => void;
}

/**
 * Detect the aircraft and open a session for it.
 *
 * The recall is deliberately inside this function rather than left to the
 * caller: a session that exists without its remembered readings is a window in
 * which the tree shows an aircraft as unscanned that heliup knows plenty
 * about, and the caller would have to remember to close it every time.
 */
export async function detectAircraftSession(
  input: DetectFlowInput,
): Promise<AircraftSession> {
  const log = input.onLog ?? ((): void => undefined);
  const detect = await detectAircraft({
    transport: input.transport,
    registry: input.registry,
  });
  const session = AircraftSession.begin(detect, input.previous);

  try {
    const stored = await input.readings.get(detect.aircraft.id);
    if (stored !== undefined) {
      session.recall({
        ...(stored.escs !== undefined ? { escs: stored.escs } : {}),
        ...(stored.rx !== undefined ? { rx: stored.rx } : {}),
        ...(stored.diagnostics !== undefined ? { diagnostics: stored.diagnostics } : {}),
        capturedAt: stored.capturedAt,
      });
      log(
        `recalled the last device readings for this aircraft (${describeAge(stored.capturedAt)})`,
      );
    }
  } catch (error) {
    // Nothing stored, or the store is unavailable. Neither is a fault: an
    // aircraft heliup has never seen simply has nothing to remember.
    log(
      `could not recall stored device readings: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // A receiver read on THIS connection stays read across a re-detect. It is the
  // one reading only a scan can produce, and reloading it from the store alone
  // demoted it to "last seen" seconds after it was taken. An unplug drops
  // `previous`, and another board never matches.
  const before = input.previous;
  if (before !== undefined && before.aircraftId === session.aircraftId && before.isLive) {
    const { rx, capturedAt } = before.remembered;
    if (rx !== undefined) session.observe({ rx }, capturedAt ?? new Date().toISOString());
  }
  return session;
}
