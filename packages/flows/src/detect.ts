// SPDX-License-Identifier: GPL-3.0-only

import {
  baselineDescribingAircraft,
  componentVersionsOf,
  CliSession,
  MSP,
  MspClient,
  MspCommandError,
  Registry,
  fingerprintFcBuild,
  readFcIdentity,
  tryParseVersion,
  type Aircraft,
  type CliSessionOptions,
  type ComponentId,
  type DetectionChange,
  type FcIdentity,
  type MspClientOptions,
  type ResolvedManifest,
  type SerialTransport,
  type Fingerprint,
  type SettingsSnapshot,
} from '@heliup/core';
import { defaultAircraftName } from '@heliup/core';

export interface RawMspRead {
  readonly command: number;
  readonly name: string;
  readonly byteLength: number;
  readonly hex: string;
  readonly error?: string;
}

export interface DetectResult {
  readonly identity: FcIdentity;
  readonly aircraft: Aircraft;
  readonly changes: readonly DetectionChange[];
  /*
   * `targetBaseline` and `evaluation` are GONE: a detection used to freeze the
   * pinned-or-fallback baseline and its verdicts onto this result, and every
   * surface downstream had to prove it was reading the same one. Verdicts now
   * come from (reading, intent) per device — `aircraft.intents`, read live off
   * the record — so there is nothing baseline-shaped to freeze and nothing for
   * two surfaces to disagree about.
   */
  /** Byte-level MSP readouts, kept for M1 hardware validation. */
  readonly raw: readonly RawMspRead[];
  /**
   * WHAT THIS FIRMWARE ACTUALLY IS, as one value.
   *
   * `identity.fcVersion` is what the firmware SAYS, and it is the one field on
   * a flight controller that can lie without meaning to: a local build reports
   * whatever its source tree says, so a fork of 4.6.0 announces itself as
   * `4.6.0` and is indistinguishable from the release by version alone. Rolling
   * variant, version, API version, board, MCU target, build date/time and git
   * revision into one hash gives a single thing two readings can be compared on
   * — and `gitRevision` is the one component of it a version cannot fake.
   *
   * Taken here, on the detect path, because every field is already read and
   * every surface is downstream of this result. It is metadata, not a
   * read-back: heliup cannot read FC flash over MSP or the CLI, and the
   * fingerprint's own `evidence` says so wherever it is rendered.
   *
   * Optional because a hand-built `DetectResult` — a harness fixture, a
   * rendering test — has nothing to fingerprint and should not be forced to
   * invent one. `detectAircraft` always sets it; every surface treats its
   * absence as "not read", which on this page is a rendered value rather than a
   * missing row.
   */
  readonly buildFingerprint?: Fingerprint;
}

const RAW_READS: readonly { command: number; name: string }[] = [
  { command: MSP.API_VERSION, name: 'MSP_API_VERSION' },
  { command: MSP.FC_VARIANT, name: 'MSP_FC_VARIANT' },
  { command: MSP.FC_VERSION, name: 'MSP_FC_VERSION' },
  { command: MSP.BOARD_INFO, name: 'MSP_BOARD_INFO' },
  { command: MSP.BUILD_INFO, name: 'MSP_BUILD_INFO' },
  { command: MSP.UID, name: 'MSP_UID' },
];

export function hexDump(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

export function detectedVersionsOf(aircraft: Aircraft): Partial<Record<ComponentId, string>> {
  return componentVersionsOf(aircraft.devices);
}

/**
 * The M1 detect flow: read the FC identity over MSP, anchor an aircraft to its
 * STM32 uid in the registry, and record the detected Rotorflight version.
 * Leaves the transport open (MSP client detached) so a CLI snapshot can follow
 * on the same link.
 *
 * ## No baseline is resolved here — deliberately
 *
 * This used to freeze `pinned ?? latest('stable')` plus its evaluation onto
 * the result, and every surface downstream had to prove it was reading the
 * same baseline the verdicts came from (`managedBaseline`, `buildRail`'s
 * one-row-one-baseline throw). Verdicts come from the per-device INTENTS on
 * the aircraft record now, which this result already carries; the manifest is
 * consulted at plan time, as knowledge.
 */
export async function detectAircraft(options: {
  transport: SerialTransport;
  registry: Registry;
  msp?: MspClientOptions;
}): Promise<DetectResult> {
  const { transport, registry } = options;
  const client = new MspClient(transport, options.msp);
  await client.open();
  try {
    const raw: RawMspRead[] = [];
    for (const { command, name } of RAW_READS) {
      try {
        const payload = await client.request(command);
        raw.push({ command, name, byteLength: payload.length, hex: hexDump(payload) });
      } catch (error) {
        if (!(error instanceof MspCommandError)) throw error;
        raw.push({ command, name, byteLength: 0, hex: '', error: 'rejected by FC' });
      }
    }

    const identity = await readFcIdentity(client);
    const aircraft = await registry.upsertAircraft({
      stm32Uid: identity.uid,
      // The board name (e.g. GOOSKY_F4MINI) is the flash-artifact key.
      // The MCU TARGET, not the board name. `hardwareTarget` has exactly one
      // consumer — `baseline.artifactFor(component, hardwareTarget)` — and
      // Rotorflight publishes per-MCU unified images keyed by targetName
      // (STM32F405). The shipped manifest does not contain the string
      // "GOOSKY_F4MINI" at all, so storing the board name here meant every
      // plan built from a real detection resolved NO artifact and carried
      // `artifact-missing`. The board name is identity and lives on
      // `identity.boardName`; it was never the flash-target key.
      ...(identity.targetName !== undefined ? { hardwareTarget: identity.targetName } : {}),
      // Board identity, remembered for the moment the board cannot say it
      // itself: a DFU recovery flashes an aircraft that answers no MSP, and
      // `<manufacturerId>-<boardName>` is what names its board config.
      ...(identity.boardName !== undefined ? { boardName: identity.boardName } : {}),
      ...(identity.manufacturerId !== undefined ? { manufacturerId: identity.manufacturerId } : {}),
      // A name that says whose helicopter this is, for one heliup has never
      // seen. `defaultName` and not `name`: this runs on EVERY detect, so
      // passing `name` would overwrite whatever the operator called it.
      defaultName: defaultAircraftName(identity.boardName, identity.uid),
    });
    const changes = await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: identity.fcVersion, source: 'msp' },
    ]);
    const updated = registry.getAircraft(aircraft.id);
    const buildFingerprint = await fingerprintFcBuild({
      variant: identity.variant,
      version: identity.fcVersion,
      apiVersion: identity.apiVersion,
      boardName: identity.boardName,
      targetName: identity.targetName,
      buildDate: identity.build?.date,
      buildTime: identity.build?.time,
      gitRevision: identity.build?.gitRevision,
    });
    return {
      identity,
      aircraft: updated,
      changes,
      raw,
      buildFingerprint,
    };
  } finally {
    client.detach(); // keep the transport open for a follow-up CLI snapshot
  }
}

/**
 * Explain a rotorflight version mismatch that is really a NAMESPACE
 * mismatch. Rotorflight firmware versions on its own 4.x line while the
 * Configurator/suite generation uses 2.x, and vendor builds can add further
 * schemes — a number from the wrong line (say "2.2.1" against a 4.x intent)
 * must not be read as an ordering. Compared against the fc's INTENDED version
 * (the desire a template materialised); returns undefined for an ordinary
 * within-line upgrade gap — the matrix row already tells that story.
 */
export function firmwareProvenanceNote(
  identity: FcIdentity,
  intendedVersion: string | undefined,
): string | undefined {
  if (intendedVersion === undefined) return undefined;
  const detected = tryParseVersion(identity.fcVersion);
  const target = tryParseVersion(intendedVersion);
  if (!detected || !target || detected.major === target.major) return undefined;
  const build =
    identity.build !== undefined
      ? ` (built ${identity.build.date}, ${identity.build.gitRevision})`
      : '';
  return (
    `The FC reports firmware ${identity.fcVersion}${build}, outside the intended ` +
    `${target.major}.x firmware line. That number likely comes from a different versioning ` +
    `scheme (a Configurator-generation number, or a vendor build) and is not numerically ` +
    `comparable to the intended ${intendedVersion}. Flashing the intended version moves the FC ` +
    `onto a managed, comparable one.`
  );
}

/**
 * What to say about an aircraft running the operator's own build.
 *
 * This OUTRANKS every other note on the FC node, including a version
 * recommendation, because every one of them is a statement about a released
 * version — and while a local build is on the board there is no reason to
 * believe the reported number names one. "Target baseline wants 4.6.0" is not
 * advice worth giving to someone who is three commits into their own 4.6.0.
 *
 * The git revision is the part that carries information: it is the one field
 * a build cannot restate from its version macros, so it is how the operator
 * tells which of their builds is actually flying.
 */
export function localBuildNote(aircraft: Aircraft): string | undefined {
  const build = aircraft.localBuild;
  if (build === undefined) return undefined;
  const revision = build.gitRevision !== undefined ? `, revision ${build.gitRevision}` : '';
  return (
    `Running YOUR build: ${build.fileName} (sha256 ${build.sha256.slice(0, 12)}…${revision}), ` +
    `flashed ${build.flashedAt}. It reports ${build.reportedVersion ?? 'no version'}, but that ` +
    'number comes from your source tree and does not name a release — so heliup makes no ' +
    'claim about whether this aircraft is up to date, and snapshots taken now cannot be ' +
    'one-click rolled back to. Flash a baseline to return to managed firmware.'
  );
}

/**
 * Capture a `diff all` snapshot over the Rotorflight CLI and store it on the
 * aircraft. Exiting the CLI reboots the FC, so the serial link is typically
 * dead afterwards — prompt the user to reconnect.
 */
export async function captureSettingsSnapshot(options: {
  transport: SerialTransport;
  registry: Registry;
  aircraftId: string;
  /**
   * Used to work out which baseline DESCRIBES what is running, which is what a
   * rollback needs. Without it the snapshot records no baseline and cannot be
   * rolled back to — safe, but useless.
   */
  manifest?: ResolvedManifest;
  cli?: CliSessionOptions;
}): Promise<SettingsSnapshot> {
  const { registry, aircraftId } = options;
  const aircraft = registry.getAircraft(aircraftId);
  const session = await CliSession.enter(options.transport, options.cli);
  let dump: string;
  try {
    dump = await session.diffAll();
  } catch (error) {
    session.dispose();
    throw error;
  }
  await session.exit();
  const versions = detectedVersionsOf(aircraft);
  // DERIVED from what is running, not read off `aircraft.pinnedBaselineId`. The pin
  // says where the aircraft is going; a snapshot has to say where it IS, or a
  // rollback resolves the wrong firmware. `baselineDescribingAircraft`, not
  // `baselineDescribing`: an aircraft on a local build reports a version the
  // manifest also names, and stamping the baseline would put the OFFICIAL image
  // behind a rollback of the operator's own firmware.
  const baselineId =
    options.manifest !== undefined
      ? baselineDescribingAircraft(options.manifest, aircraft)
      : undefined;
  return registry.addSnapshot(aircraftId, {
    ...(baselineId !== undefined ? { baselineId } : {}),
    versions,
    settingsDump: dump,
  });
}
