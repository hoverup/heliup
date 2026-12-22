// SPDX-License-Identifier: GPL-3.0-only

/**
 * The aircraft on the cable, turned into the two view models every surface
 * reads: the device tree, and the flight pack.
 *
 * These originally lived in the app shell and read module state — `lastDetect`,
 * `aircraftSession`, a telemetry object and two timestamps. That is what kept
 * them untestable and what made "which surfaces does this touch?" a question
 * anyone could get wrong: the rail, the aircraft surface and the all-fields
 * page are three views of ONE `buildDeviceTree` result, and the derivation that
 * produces it belongs somewhere all three can reach without a document.
 *
 * Nothing here touches the DOM or a transport. Everything a caller holds is
 * passed in.
 */

import {
  appliedIntentOf,
  buildDeviceTree,
  describePack,
  intentFor,
  type DeviceNode,
  type PackSample,
  type PackRegion,
} from '@heliup/core';
import { firmwareProvenanceNote, localBuildNote, type DetectResult } from '../detect.js';
import { describeAge } from '../registry/deviceReadings.js';
import type { AircraftSession } from '../state/aircraftSession.js';

/**
 * The aircraft as a tree, built ONCE from whatever has been detected.
 *
 * The rail and the workspace are both views of this, which is the point: this
 * codebase's recurring bug is two surfaces describing one helicopter
 * differently, and the rail is a second surface. It reads the same nodes the
 * cards do, so a version, a status and a dot cannot disagree between the two.
 */
export function aircraftTree(
  detect: DetectResult | undefined,
  session: AircraftSession | undefined,
): DeviceNode | undefined {
  if (detect === undefined) return undefined;
  const { identity, aircraft } = detect;
  // JUDGED ONLY AGAINST INTENTS SOMEBODY SET. There is no fallback baseline to
  // withhold any more: a device with no intent comes out `no-target` from
  // `judge` itself, which is the grey dot and no arrow — "heliup is not
  // judging this" as the data's own shape rather than a guard here.
  //
  // A LOCAL BUILD OUTRANKS THE INTENT for provenance display, as it outranked
  // the baseline: while the operator's own firmware is on the board there is
  // no reason to believe the reported number names a release, so every intent
  // comparison is beside the point and the note says whose build is flying.
  const fcIntent = appliedIntentOf(intentFor(aircraft.intents, 'fc'), identity.fcVersion);
  const fcProvenance =
    localBuildNote(aircraft) ?? firmwareProvenanceNote(identity, fcIntent?.version);
  return buildDeviceTree({
    aircraftName: aircraft.name,
    // No `stm32Uid` here any more: the uid is the machine's identity and lives
    // in the expert pane (the Identity tab and the raw MSP_UID decode), not in
    // a detail row on the aircraft node — that was its second rendering.
    fc: {
      variant: identity.variant,
      version: identity.fcVersion,
      ...(identity.boardName !== undefined ? { boardName: identity.boardName } : {}),
      ...(identity.targetName !== undefined ? { targetName: identity.targetName } : {}),
      ...(identity.build !== undefined
        ? { build: `${identity.build.date} ${identity.build.gitRevision}` }
        : {}),
      // THE REVISION ON ITS OWN, as well as inside the prose above.
      //
      // `build` is a sentence; this is a value, and the component tree puts it
      // on the row as `rev e69823a`. It is the one field a version number
      // cannot fake — a fork of 4.6.0 answers `4.6.0` over MSP and is
      // indistinguishable from the release by version alone, which is the whole
      // reason `Aircraft.localBuild` exists. A surface that had to split
      // `build` back apart to get it would be a second implementation of what
      // is running, free to drift from this one.
      ...(identity.build?.gitRevision !== undefined
        ? { gitRevision: identity.build.gitRevision }
        : {}),
      // THE BUILD FINGERPRINT AND NOTHING ELSE.
      //
      // It is current by construction — it was computed from this detection's
      // own MSP answers — which is the property that makes it safe to hang off
      // the flight controller. The CONFIG fingerprint deliberately does not go
      // here: it belongs to a snapshot taken at a stated moment, and a hash on
      // the FC row with no date beside it reads as "this is how the aircraft is
      // configured now". It goes on the all-fields page against its snapshot,
      // where the moment is part of the row.
      ...(detect.buildFingerprint !== undefined
        ? { fingerprints: [detect.buildFingerprint] }
        : {}),
      // The local-build note wins: while the operator's own firmware is on the
      // board, every other note is a claim about a released version and there
      // is no reason to believe the reported number names one.
      ...(fcProvenance !== undefined ? { provenanceNote: fcProvenance } : {}),
    },
    // THE PER-DEVICE INTENTS, off the record — the one source every verdict
    // and every intended column reads. A pinned device's source of truth is
    // the DEVICE, not the manifest, so it can never be out of date — and a
    // permanent amber dot nagging about a decision already made is how amber
    // stops meaning anything.
    ...(aircraft.intents !== undefined ? { intents: aircraft.intents } : {}),
    ...(session?.remembered.escs !== undefined ? { escs: session.remembered.escs } : {}),
    ...(session?.remembered.rx !== undefined ? { rx: session.remembered.rx } : {}),
    ...(session?.remembered.diagnostics !== undefined
      ? { diagnostics: session.remembered.diagnostics }
      : {}),
    ...(session?.remembered.capturedAt !== undefined
      ? {
          readings: {
            capturedAt: session.remembered.capturedAt,
            live: session.remembered.live,
            age: describeAge(session.remembered.capturedAt),
          },
        }
      : {}),
  });
}

/**
 * The reading the ESC-write gate would actually use, and only ever for the
 * aircraft it was taken from.
 *
 * The timestamp is kept beside the aircraft id for the same reason
 * `AircraftSession` is replaced whole on every detect: a pack reading is about
 * one helicopter, and a stale one standing in for another is how a write gets
 * gated by a battery nobody measured.
 */
export function packHeldFor(
  session: AircraftSession | undefined,
  aircraftId: string | undefined,
): PackSample | undefined {
  const battery = session?.live.battery;
  if (battery === undefined || aircraftId === undefined) return undefined;
  // The timestamp comes from the SESSION, not from a copy kept elsewhere. It is
  // the same field `batteryIfFresh()` judges against, so the screen and the gate
  // cannot disagree about how old the reading is — and disagreeing about
  // exactly that is what made the unpassable gate invisible.
  const at = session?.live.batteryAt;
  return {
    battery,
    ...(at !== undefined ? { at: new Date(at).toISOString() } : {}),
  };
}

export interface AircraftPackInput {
  readonly detect?: DetectResult;
  /**
   * The session, which carries BOTH readings and the operator's attestation.
   *
   * They used to arrive as three separate parameters, supplied from three
   * module-level variables in the app shell — and one of those, the telemetry,
   * was never cleared on detect, so helicopter A's pack voltage sat on the card
   * while helicopter B was on the cable. There is no longer a parameter through
   * which another aircraft's pack facts could be handed in.
   */
  readonly session?: AircraftSession;
}

/**
 * THE FLIGHT PACK as heliup currently understands it — see `view/pack.ts` for
 * why this is a region of the screen rather than a log line.
 *
 * Two readings, deliberately kept apart. `battery` is what the FC says now;
 * `session.live.battery` is what an ESC write would be judged against, sampled
 * at the last instant MSP answers before passthrough. They can disagree, and
 * the day they did — a healthy pack on screen, every ESC write refused because
 * the re-detect after a scan had destroyed the reading the gate uses — nothing
 * on screen could be used to tell.
 */
export function aircraftPack(input: AircraftPackInput): PackRegion {
  const { detect, session } = input;
  const held = packHeldFor(session, detect?.aircraft.id);
  // A session for a DIFFERENT board says nothing about this one. It cannot
  // happen through the app — the detection and the session are now one object —
  // but the screen must not be the place that finds out if it ever does.
  const display = session !== undefined && session.aircraftId === detect?.aircraft.id
    ? session.display
    : {};
  const sample = display.telemetry?.battery;
  return describePack({
    connected: detect !== undefined,
    ...(session?.remembered.diagnostics !== undefined
      ? { diagnostics: session.remembered.diagnostics }
      : {}),
    ...(sample !== undefined
      ? {
          sample: {
            battery: sample,
            ...(display.sampledAt !== undefined ? { at: display.sampledAt } : {}),
          },
        }
      : {}),
    ...(held !== undefined ? { held } : {}),
    // Asked of the session, so the screen reports the gate's own verdict
    // rather than re-deriving it from a timestamp and hoping they agree.
    ...(held !== undefined && session?.batteryIfFresh() === undefined ? { heldExpired: true } : {}),
    ...(display.attestedAt !== undefined ? { attestedAt: display.attestedAt } : {}),
    describeAge: (at) => describeAge(at),
  });
}
