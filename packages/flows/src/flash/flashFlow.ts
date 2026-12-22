// SPDX-License-Identifier: GPL-3.0-only

import {
  rekeyAccCalibration,
  baselineDescribingAircraft,
  type ResolvedManifest,
  CliSession,
  decodeFirmwareImage,
  type ArtifactRef,
  type CliSessionOptions,
  type DfuTransport,
  type FcIdentity,
  type FlatImage,
  type DfuProgress,
  type Registry,
  type ResolvedBaseline,
  type RestoreReport,
  type SerialTransport,
  type SettingsSnapshot,
} from '@heliup/core';
import {
  boardConfigKey,
  buildCustomDefaults,
  customDefaultsPresent,
  insertCustomDefaults,
  migrationsResolved,
  planMigrations,
  readCustomDefaultsRegion,
  type BoardConfigHeader,
  type MigrationRule,
  type Resolution,
} from '@heliup/upstream';
import { fetchVerifiedArtifact, type ArtifactFetch, type ArtifactLocator } from './artifacts.js';
import { detectedVersionsOf } from '../detect.js';

/**
 * The M2 flash flow, split along the user-gesture boundaries the browser
 * imposes (each device pick needs a click):
 *
 *   1. plan + fetch/verify/parse the image  (FC untouched if anything fails)
 *      → fresh `diff all` snapshot → CLI `dfu` → FC re-enumerates as DFU
 *   2. user picks the DFU device → mass erase → write → manifest/reboot
 *   3. user reconnects serial → re-detect → replay the dump → `save`
 *
 * Never flash without the snapshot from step 1: mass erase wipes the config
 * sectors (including board identity), and the restore is what brings them
 * back.
 */

/*
 * `planFcFlash` / `prepareFirmware` / `FlashPlan` lived here and are gone.
 *
 * They served ONE caller — the Advanced panel's three-button flash — which was
 * a second orchestration of the three primitives below and, crucially, the door
 * that never learned about board configuration. `prepareFirmware` had no
 * `boardConfig` parameter at all, so it returned at `if (board === undefined)`
 * and handed back a raw unified image: the exact defect the custom-defaults
 * work fixed, still live on the path an operator was most likely to reach for.
 * A fix that covers one door of three is not a fix, and the second door existed
 * only because the flash had two orchestrations. Deleting one is what makes the
 * property hold by construction rather than by everyone remembering.
 *
 * The plan/job flow (`adapters/fc.ts`) resolves the artifact from the manifest
 * exactly as `planFcFlash` did, so nothing was lost. Flashing an image heliup
 * did NOT resolve — a fork, a branch, a hand-picked hex — is `flows/localBuild`,
 * and it goes through {@link applyBoardConfig} for the same reason.
 */

export interface PrepareFirmwareOptions {
  /**
   * Where THIS HOST keeps its copy of an artifact.
   *
   * Required rather than defaulted, because there is no answer that is right
   * for every host: a browser reads a same-origin mirror (`vendoredArtifactPath`
   * in the app, a CORS workaround), a CLI reads a cache directory or the
   * release URL itself. The integrity check does not vary and lives in
   * `fetchVerifiedArtifact`; this is the part that does.
   */
  readonly locate: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  readonly onLog?: (message: string) => void;
}

/**
 * Which board the image is for, and where to get its configuration.
 *
 * Required for FLIGHT CONTROLLER firmware and meaningless for anything else,
 * which is why it is an explicit option rather than something inferred from
 * the bytes: an AM32 ESC image also starts in the 0x0800_0000 range and could
 * hold a plausible-looking pointer pair at the address a unified Rotorflight
 * build publishes its custom-defaults bounds at. Guessing "is this a unified
 * FC image?" from flash contents is the one way to get this wrong that would
 * be invisible.
 */
export interface BoardConfigSource {
  /** `<manufacturerId>-<boardName>`, from `MSP_BOARD_INFO`. */
  readonly key: string;
  /** The pinned config artifact, if the manifest has one for this board. */
  readonly artifact?: ArtifactRef;
  /** Provenance written into the blob's header. */
  readonly header: BoardConfigHeader;
  /**
   * Present when the FC did NOT name its board (`MSP_BOARD_INFO` carried no
   * board name, or no manufacturer). Such a source has no artifact, so
   * {@link applyBoardConfig} refuses it — and it carries what an operator
   * needs to name the board instead: every board config the baseline pins,
   * to be ranked against the board's own pin map (`boardChoice.ts`).
   */
  readonly unnamed?: UnnamedBoard;
  /**
   * The operator confirmed this config for a board that could not name
   * itself. From then on the CONFIG is the authority on the board's identity,
   * so the post-flash restore drops the old dump's `manufacturer_id` /
   * `board_name` / `board_design` lines — replaying `manufacturer_id GOOSK`
   * over a spliced `GSKY` would leave a board whose next flash keys on a
   * config nobody pins.
   */
  readonly confirmed?: true;
}

/** What is known about a board that did not name itself, and what it might be. */
export interface UnnamedBoard {
  /** Whatever half of the pair the FC did report (`GOOSK` on the older Goosky build). */
  readonly manufacturerId?: string;
  /** The MCU target, so configs for another MCU are never offered. */
  readonly targetName?: string;
  /** Every board config the baseline pins — candidates, not answers. */
  readonly candidates: readonly { readonly key: string; readonly artifact: ArtifactRef }[];
}

/**
 * Which board configuration this aircraft's firmware image needs.
 *
 * Rotorflight images are UNIFIED targets — one per MCU, generic across every
 * board using that chip — and what makes one a Goosky S2 Ultra is a separate
 * config file the Configurator splices into the image before flashing. heliup
 * wrote the release hex unchanged, so every FC it flashed came up with no
 * motor or servo pins, no gyro orientation, no clock setting and no ESC
 * telemetry. A settings restore cannot put those back: `diff all` is computed
 * against defaults that already include them.
 *
 * Both halves of the key come off the LIVE board over MSP, which is why this is
 * resolved from an identity rather than from a plan — `MSP_BOARD_INFO` knows
 * what the helicopter is, and a plan action only knows what version it wants.
 *
 * Returning a source with NO artifact is deliberate and is not the same as
 * returning nothing: it carries the board's name into {@link prepareArtifact},
 * which refuses and says which config is missing. Returning nothing would skip
 * the check and flash the generic image, which is the bug.
 */
export function boardConfigSourceFor(
  identity: FcIdentity | undefined,
  baseline: ResolvedBaseline | undefined,
): BoardConfigSource | undefined {
  // No identity at all is a caller that has not asked the board anything —
  // there is no flash to guard yet.
  if (identity === undefined) return undefined;
  const boardName = identity.boardName;
  const manufacturerId = identity.manufacturerId;
  if (boardName === undefined || manufacturerId === undefined) {
    // A board that answered and did not NAME itself. This returned `undefined`
    // until 2026-12-19, which skipped the gate and let `heliup run` write the
    // bare unified image to the older Goosky factory FC (maker `GOOSK`, no
    // name) — docs/first-run-older-goosky.md. A source with NO artifact is
    // what makes `applyBoardConfig` refuse; the candidates are what lets the
    // host ask instead.
    const candidates = (baseline?.boardConfigKeys('rotorflight') ?? []).flatMap((key) => {
      const artifact = baseline?.boardConfigFor('rotorflight', key);
      return artifact === undefined ? [] : [{ key, artifact }];
    });
    return {
      key: `${manufacturerId ?? '(no manufacturer)'}-${boardName ?? '(no board name)'}`,
      header: {
        config: boardName ?? 'unnamed',
        board: boardName ?? 'unnamed',
        make: manufacturerId ?? 'unknown',
        ...(identity.build?.gitRevision !== undefined ? { hash: identity.build.gitRevision } : {}),
      },
      unnamed: {
        ...(manufacturerId !== undefined ? { manufacturerId } : {}),
        ...(identity.targetName !== undefined ? { targetName: identity.targetName } : {}),
        candidates,
      },
    };
  }
  const key = boardConfigKey(manufacturerId, boardName);
  const artifact = baseline?.boardConfigFor('rotorflight', key);
  return {
    key,
    ...(artifact !== undefined ? { artifact } : {}),
    header: {
      config: boardName,
      board: boardName,
      make: manufacturerId,
      ...(identity?.build?.gitRevision !== undefined ? { hash: identity.build.gitRevision } : {}),
    },
  };
}

/**
 * {@link boardConfigSourceFor}, for a board that cannot be asked.
 *
 * A board in DFU answers no MSP, so a recovery keys the config off the
 * AIRCRAFT RECORD's remembered `MSP_BOARD_INFO` halves instead of the live
 * identity — that is the one moment `Aircraft.boardName`/`manufacturerId`
 * exist for. Records written before the identity was persisted return
 * undefined and the host asks the operator instead. No `hash` in the header:
 * a record has no live build to name, and inventing provenance would be worse
 * than omitting it.
 *
 * ONE derivation for both hosts, deliberately: the browser's recovery door
 * and `heliup recover` call this same function, because two copies of "which
 * config makes this image safe" is how one of them comes to flash a generic
 * image — the exact defect the splice exists to prevent.
 */
export function recoveryBoardConfigSource(
  aircraft: { readonly boardName?: string; readonly manufacturerId?: string } | undefined,
  baseline: ResolvedBaseline | undefined,
): BoardConfigSource | undefined {
  const boardName = aircraft?.boardName;
  const make = aircraft?.manufacturerId;
  if (boardName === undefined || make === undefined) return undefined;
  const key = boardConfigKey(make, boardName);
  const artifact = baseline?.boardConfigFor('rotorflight', key);
  return {
    key,
    ...(artifact !== undefined ? { artifact } : {}),
    header: { config: boardName, board: boardName, make },
  };
}

export interface PrepareArtifactOptions extends PrepareFirmwareOptions {
  /** What to call the image in the log, e.g. "STM32F405 image for 4.6.0". */
  readonly label?: string;
  /**
   * Splice this board's configuration into the image, and REFUSE if it is
   * needed and missing. Set for flight-controller firmware; omit elsewhere.
   */
  readonly boardConfig?: BoardConfigSource;
}

/**
 * Fetch one artifact, re-verify its hash, and parse it for DFU.
 *
 * Split out of {@link prepareFirmware} because a `PlanAction` carries an
 * `ArtifactRef` and nothing else — the plan engine resolves the artifact from
 * the manifest itself, so an adapter driving that engine has no `FlashPlan` to
 * hand over. Every byte still goes through the same verify-then-parse path;
 * this is the same function with a narrower argument.
 *
 * ## The board configuration is not in the image
 *
 * A Rotorflight release hex is a UNIFIED target: generic for the MCU, with a
 * blank area reserved for the board's own configuration, which the
 * Configurator splices in before flashing. heliup wrote the hex unchanged and
 * so produced aircraft with no motor or servo pins, no gyro orientation, no
 * clock setting and no ESC telemetry — and a settings restore cannot put any
 * of it back, because `diff all` is computed against defaults that already
 * include it. See `flash/customDefaults.ts` for the whole mechanism.
 *
 * So when `boardConfig` is given this both fills the area in and refuses to
 * hand back an image that would have been flashed blank.
 */
export async function prepareArtifact(
  artifact: ArtifactRef,
  options: PrepareArtifactOptions,
): Promise<FlatImage> {
  const log = options.onLog ?? (() => undefined);
  const fetchImpl = options.fetchImpl ?? fetch;
  log(`fetching ${options.label ?? 'firmware image'}…`);
  const bytes = await fetchVerifiedArtifact(artifact, options.locate, fetchImpl);
  log(`sha256 verified (${(bytes.length / 1024).toFixed(0)} KiB)`);
  const decoded = decodeFirmwareImage(bytes);
  const flat: FlatImage = { startAddress: decoded.startAddress, image: decoded.image };
  if (decoded.format === 'hex') {
    log(
      `parsed ${decoded.segmentCount} segment(s), ${flat.image.length} bytes at 0x${flat.startAddress.toString(16)}`,
    );
  } else {
    log(`raw binary image, ${flat.image.length} bytes at 0x${flat.startAddress.toString(16)}`);
  }
  const board = options.boardConfig;
  if (board === undefined) return flat;
  return applyBoardConfig(flat, board, { locate: options.locate, fetchImpl, onLog: log });
}

/**
 * Fill in an image's board configuration, or refuse to return an image.
 *
 * Every exit that is not "configured" is a throw. That is the point: the
 * failure this replaces was heliup handing back a perfectly valid,
 * hash-verified, wrong image, and the aircraft it produced looked fine until
 * something specific was tried.
 *
 * **EXPORTED BECAUSE THERE IS MORE THAN ONE WAY TO GET AN IMAGE, AND ONLY ONE
 * WAY IT MAY BE WRITTEN.** A manifest artifact arrives through
 * {@link prepareArtifact}; an operator's own build arrives off a disk with no
 * hash and no manifest entry (`flows/localBuild.ts`). Those are genuinely
 * different acquisitions — and they were genuinely different WRITES too, which
 * is how the second one came to skip this gate entirely. The gate is not a
 * property of where the bytes came from; it is a property of the board they
 * are going to. One function, called by every path that reaches `flashImage`
 * with flight-controller firmware.
 *
 * A build that already carries its own defaults is left exactly as it is —
 * that is the common case for somebody compiling a board-specific target, and
 * overwriting it would be heliup editing an image it was asked to write
 * verbatim.
 */
export async function applyBoardConfig(
  flat: FlatImage,
  board: BoardConfigSource,
  options: {
    readonly locate: ArtifactLocator;
    readonly fetchImpl?: ArtifactFetch;
    readonly onLog?: (message: string) => void;
  },
): Promise<FlatImage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.onLog ?? ((): void => undefined);
  const region = readCustomDefaultsRegion(flat);
  if (region === undefined) {
    // Firmware built without the feature. Nothing to insert, nothing missing.
    log('this firmware reserves no board-configuration area — nothing to splice in');
    return flat;
  }
  if (customDefaultsPresent(flat)) {
    // Someone's own build, already configured. Not heliup's to replace.
    log('the image already carries a board configuration — left as it is');
    return flat;
  }
  if (board.artifact === undefined && board.unnamed !== undefined) {
    throw new Error(
      `this flight controller does not name its board (MSP_BOARD_INFO reported ` +
        `${board.unnamed.manufacturerId !== undefined ? `maker ${board.unnamed.manufacturerId} and ` : ''}` +
        'no board name), so heliup cannot tell which board configuration this unified image ' +
        'needs. Flashing it bare would leave the aircraft without its motor and servo pins, gyro ' +
        'orientation and clock setting. heliup asks you to confirm the board before a run; a ' +
        'host that cannot ask refuses here.',
    );
  }
  if (board.artifact === undefined) {
    throw new Error(
      `this is a unified firmware image and heliup has no board configuration pinned for ` +
        `${board.key}. Flashing it would leave the aircraft without its motor and servo pins, ` +
        'gyro orientation, clock setting and ESC telemetry — and a settings restore cannot put ' +
        'those back, because they are not in a `diff all`. Flash with the Rotorflight ' +
        'Configurator instead, which supplies them.',
    );
  }
  log(`fetching board configuration for ${board.key}…`);
  const configBytes = await fetchVerifiedArtifact(board.artifact, options.locate, fetchImpl);
  const configText = new TextDecoder().decode(configBytes);
  const blob = buildCustomDefaults(configText, board.header);
  const written = insertCustomDefaults(flat, blob);
  log(
    `board configuration written: ${blob.length} of ${region.size} bytes at ` +
      `0x${region.startAddress.toString(16)} (${board.key})`,
  );
  return written;
}

/**
 * Take the pre-flash snapshot and drop the FC into its DFU bootloader over
 * one CLI session. The serial link is gone afterwards.
 */
export async function snapshotAndEnterBootloader(options: {
  transport: SerialTransport;
  registry: Registry;
  aircraftId: string;
  /** Used to derive the snapshot's baseline from the versions it records. */
  manifest?: ResolvedManifest;
  cli?: CliSessionOptions;
  onLog?: (message: string) => void;
}): Promise<{ snapshot: SettingsSnapshot; dump: string }> {
  const { registry, aircraftId } = options;
  const log = options.onLog ?? (() => undefined);
  const aircraft = registry.getAircraft(aircraftId);
  log('entering CLI…');
  const session = await CliSession.enter(options.transport, options.cli);
  let dump: string;
  try {
    log('capturing diff all…');
    dump = await session.diffAll();
  } catch (error) {
    session.dispose();
    throw error;
  }
  log(`captured ${dump.split('\n').length} lines`);
  const versions = detectedVersionsOf(aircraft);
  // The baseline that DESCRIBES what is about to be erased — derived from the
  // versions themselves, never from the mutable pin. This snapshot is the
  // rollback target for the flash that follows it, so getting this wrong is
  // how a rollback ends up carrying the firmware it was supposed to undo.
  const baselineId =
    options.manifest !== undefined
      ? baselineDescribingAircraft(options.manifest, aircraft)
      : undefined;
  const snapshot = await registry.addSnapshot(aircraftId, {
    ...(baselineId !== undefined ? { baselineId } : {}),
    versions,
    settingsDump: dump,
    note: 'pre-flash backup',
  });
  log(`snapshot ${snapshot.id} saved — sending 'dfu' (serial link will drop)`);
  await session.rebootToBootloader();
  return { snapshot, dump };
}

/** Erase, write, and reboot into the new firmware. */
export async function flashImage(options: {
  dfu: DfuTransport;
  flat: FlatImage;
  onProgress?: (progress: DfuProgress) => void;
}): Promise<void> {
  const { dfu, flat } = options;
  await dfu.connect();
  try {
    await dfu.download(flat.image, {
      startAddress: flat.startAddress,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
    });
    await dfu.leaveDfu();
  } finally {
    await dfu.disconnect();
  }
}

/**
 * Replay the pre-flash dump into the freshly flashed FC and commit it —
 * WITHOUT the arming mode mapping, which is withheld until the configuration
 * is complete. The FC ends up configured but unable to arm, so a restore
 * with rejected lines cannot leave a flyable aircraft carrying silently
 * defaulted settings.
 */
export async function restoreSettings(options: {
  transport: SerialTransport;
  /** Optional already-open CLI session to reuse (avoids re-entering CLI). */
  cliSession?: CliSession;
  dump: string;
  cli?: CliSessionOptions;
  onProgress?: (sent: number, total: number) => void;
  /**
   * The board being restored ONTO: its uid and the firmware it now runs.
   * Rotorflight 4.6 marks a calibrated accelerometer with a key derived from
   * the uid, so a 4.5 dump's `acc_calibration …,1` restored verbatim leaves an
   * aircraft that can never arm (ACC CALIB) — see `core cli/accCalibration.ts`.
   * Every caller that knows the board passes this; absent, the dump replays
   * verbatim, which is only right below 4.6.
   */
  accCalibration?: { readonly stm32Uid: string; readonly firmwareVersion: string };
  onLog?: (message: string) => void;
}): Promise<RestoreReport> {
  let dump = options.dump;
  if (options.accCalibration !== undefined) {
    const rekeyed = rekeyAccCalibration(dump, options.accCalibration);
    dump = rekeyed.dump;
    if (rekeyed.change !== undefined) {
      options.onLog?.(
        `re-marking the accelerometer calibration for Rotorflight ` +
          `${options.accCalibration.firmwareVersion} on this board: ${rekeyed.change.from} → ` +
          `${rekeyed.change.to} (4.6 ties the "calibrated" mark to the board's uid)`,
      );
    } else if (rekeyed.notRekeyed !== undefined) {
      options.onLog?.(
        `WARNING: the accelerometer will need calibrating before this aircraft can arm — ` +
          rekeyed.notRekeyed,
      );
    }
  }
  const session = options.cliSession ?? (await CliSession.enter(options.transport, options.cli));
  try {
    return await session.restoreDump(dump, {
      save: true,
      holdArming: true,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
    });
  } catch (error) {
    session.dispose();
    throw error;
  }
}

export interface RestoreMigrationPlan {
  readonly resolutions: readonly Resolution[];
  /** Lines to send in the completion step (verified fixes only, so far). */
  readonly autoFixes: readonly string[];
  /** True when nothing is waiting on a human decision. */
  readonly resolved: boolean;
}

/** Match rejected lines against the shipped migration rules. */
export function planRestoreMigrations(options: {
  report: RestoreReport;
  rules: readonly MigrationRule[];
  fromVersion: string;
  toVersion: string;
}): RestoreMigrationPlan {
  const resolutions = planMigrations({
    rejected: options.report.errors,
    rules: options.rules,
    fromVersion: options.fromVersion,
    toVersion: options.toVersion,
  });
  const autoFixes = resolutions
    .filter((resolution) => resolution.status === 'auto' && resolution.replacement !== null)
    .map((resolution) => resolution.replacement as string);
  return { resolutions, autoFixes, resolved: migrationsResolved(resolutions) };
}

/**
 * Finish the restore: apply the accepted fixes, then re-enable arming.
 * Refuses while anything is unresolved — the arming gate is the whole point.
 */
export async function completeRestore(options: {
  transport: SerialTransport;
  armingLines: readonly string[];
  fixes?: readonly string[];
  unresolvedCount?: number;
  cli?: CliSessionOptions;
}): Promise<RestoreReport> {
  if ((options.unresolvedCount ?? 0) > 0) {
    throw new Error(
      `refusing to re-enable arming with ${options.unresolvedCount} unresolved setting(s)`,
    );
  }
  const session = await CliSession.enter(options.transport, options.cli);
  try {
    return await session.completeRestore({
      ...(options.fixes !== undefined ? { fixes: options.fixes } : {}),
      armingLines: options.armingLines,
    });
  } catch (error) {
    session.dispose();
    throw error;
  }
}
