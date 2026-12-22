// SPDX-License-Identifier: GPL-3.0-only

/**
 * The last thing heliup saw on each aircraft, kept across reloads.
 *
 * Until now the device tree lived entirely in memory, which made it a view of
 * *this page load* rather than a view of the helicopter. Two consequences, and
 * the second one is the reason this exists:
 *
 *  - A refresh emptied it. Everything the operator had scanned was gone, and
 *    the only way back was to rescan hardware.
 *  - **The receiver scan ENDS the link.** `serialPassthrough` in the firmware
 *    is a `while (1)` byte pump with no exit, so the FC cannot speak MSP again
 *    until it reboots and the operator has to replug. Anything heliup wants to
 *    show about a receiver therefore has to survive the link dying, or it
 *    cannot be shown at all. The same is true of every ELRS operation, which
 *    is why this had to exist before that work could start.
 *
 * A remembered reading is NOT the same fact as a fresh one, and this store
 * keeps the timestamp precisely so the tree can say which it is holding. An
 * ESC version from four days ago is evidence, not a measurement — the ESC
 * could have been swapped since.
 *
 * **AN INTERFACE, NOT AN IMPLEMENTATION.** The browser's is IndexedDB
 * (`app/src/registry/deviceReadings.ts`), in its own object store rather than
 * as a field on the registry document: the registry is the fleet's identity and
 * is loaded on every page view, while this is a per-aircraft cache that can be
 * dropped without losing anything that cannot be re-read from hardware. None of
 * that is a fact about IndexedDB, so the flows take the shape and a host
 * supplies it.
 */

import type { FcDiagnostics, EscReading, RxReading } from '@heliup/core';

export interface StoredDeviceReadings {
  /** Keyed by aircraft, so a two-heli fleet does not share one cache. */
  readonly aircraftId: string;
  /** ISO timestamp of the most recent write. */
  readonly capturedAt: string;
  readonly escs?: readonly EscReading[];
  readonly rx?: RxReading;
  readonly diagnostics?: FcDiagnostics;
  /**
   * Build fingerprint (`fcBuildFingerprint(identity)`) of an FC firmware build
   * observed to cleanly reboot and auto-reconnect on USB DTR drop after
   * `serialpassthrough` (Rotorflight PR #639). Invalidated automatically when
   * a different FC firmware build is flashed.
   */
  readonly passthroughSelfRebootBuild?: string;
}

/** What the tree needs to say whether it is showing a measurement or a memory. */
export interface ReadingProvenance {
  readonly capturedAt: string;
  /** True once something in this session has re-read the hardware. */
  readonly live: boolean;
}

export interface DeviceReadingsStore {
  get(aircraftId: string): Promise<StoredDeviceReadings | undefined>;
  /**
   * Merge into whatever is stored, rather than replacing it.
   *
   * An ESC scan must not erase a receiver reading that is still the newest
   * thing heliup knows — especially since re-reading the receiver costs a
   * replug. Absent fields mean "no news", not "gone".
   */
  merge(
    aircraftId: string,
    patch: Omit<StoredDeviceReadings, 'aircraftId' | 'capturedAt'>,
    capturedAt?: string,
  ): Promise<void>;
  forget(aircraftId: string): Promise<void>;
}

/**
 * How to describe the age of a reading to an operator.
 *
 * Deliberately coarse. "4 minutes ago" and "4 days ago" lead to different
 * decisions; "3 minutes 42 seconds" and "4 minutes" do not, and precision
 * heliup has no use for reads as precision it is claiming.
 */
export function describeAge(capturedAt: string, now = new Date()): string {
  const then = new Date(capturedAt);
  const seconds = Math.max(0, Math.round((now.getTime() - then.getTime()) / 1000));
  if (Number.isNaN(seconds)) return 'at an unknown time';
  if (seconds < 90) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}
