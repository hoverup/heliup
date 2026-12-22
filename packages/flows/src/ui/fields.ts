// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE EVERYTHING-PAGE'S INPUT, derived once for every host.
 *
 * `allFields` is in `@heliup/core` and is pure, but assembling what it takes is
 * not free: an FC identity has to be unpacked field by field, the AM32 setting
 * OFFSETS have to come from `@heliup/upstream` (which core may not import), and
 * a session's remembered readings have to be threaded through. That assembly
 * lived in the browser shell, which meant a second host wanting the same page
 * would have to write it again — and a second copy of "every field heliup
 * holds" is exactly the drift the page exists to catch. It is one derivation,
 * here, where both a document and a terminal can reach it.
 */

import { allFields, type FieldGroup } from '@heliup/core';
import { AM32_EEPROM_LAYOUT } from '@heliup/upstream';
import type { DetectResult } from '../detect.js';
import type { AircraftSession } from '../state/aircraftSession.js';

/**
 * Where each named AM32 setting sits in its settings page.
 *
 * `allFields` prints the offset beside every value — "settings 0x2e" is what
 * turns "that timing number looks wrong" into a byte an operator can find in
 * the hex dump — and `AM32_EEPROM_LAYOUT` is transcribed from AM32's own
 * `eeprom.h`, so it lives in `@heliup/upstream` and the core view model cannot
 * import it. It is supplied from here instead.
 */
export const ESC_SETTING_OFFSETS: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(AM32_EEPROM_LAYOUT).map(([name, spec]) => [name, spec.offset]),
);

export interface AircraftFieldsInput {
  readonly detect?: DetectResult | undefined;
  readonly session?: AircraftSession | undefined;
  /** Anything the host wants appended verbatim — a radio, a card, a suite. */
  readonly extra?: readonly FieldGroup[];
}

/**
 * Every field heliup holds about the aircraft on the cable, beside the bytes it
 * was decoded from.
 *
 * Absent input is passed through as absent rather than skipped: `allFields`
 * emits every group whatever it was handed, so two readings of the same
 * aircraft are the same length and can be diffed. Omitting a group here would
 * undo that.
 */
export function aircraftFields(input: AircraftFieldsInput): FieldGroup[] {
  const { detect, session } = input;
  const identity = detect?.identity;
  return allFields({
    ...(identity !== undefined
      ? {
          fc: {
            variant: identity.variant,
            version: identity.fcVersion,
            apiVersion: identity.apiVersion,
            ...(identity.boardName !== undefined ? { boardName: identity.boardName } : {}),
            ...(identity.boardId !== undefined ? { boardId: identity.boardId } : {}),
            ...(identity.targetName !== undefined ? { targetName: identity.targetName } : {}),
            // Date and time together: a build is identified by when it was made
            // as much as by the revision, and a local build shares its version
            // with the release it was forked from.
            ...(identity.build !== undefined
              ? {
                  build: `${identity.build.date} ${identity.build.time}`,
                  gitRevision: identity.build.gitRevision,
                }
              : {}),
            ...(identity.uid !== undefined ? { uid: identity.uid } : {}),
            ...(detect?.buildFingerprint !== undefined
              ? { fingerprints: [detect.buildFingerprint] }
              : {}),
          },
        }
      : {}),
    // Newest first, which is `Registry.listSnapshots`' order and the order an
    // operator compares in: the top two rows are "now" and "last time".
    ...(detect !== undefined
      ? { snapshots: [...detect.aircraft.snapshots].reverse() }
      : {}),
    ...(session?.remembered.diagnostics !== undefined
      ? { diagnostics: session.remembered.diagnostics }
      : {}),
    ...(session?.remembered.escs !== undefined ? { escs: session.remembered.escs } : {}),
    ...(session?.remembered.rx !== undefined ? { rx: session.remembered.rx } : {}),
    escSettingOffsets: ESC_SETTING_OFFSETS,
    ...(input.extra !== undefined ? { extra: input.extra } : {}),
  });
}
