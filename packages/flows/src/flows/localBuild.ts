// SPDX-License-Identifier: GPL-3.0-only

/**
 * Flashing a Rotorflight build the operator compiled themselves.
 *
 * heliup exists to install firmware it can name and verify, and everything
 * about the plan path assumes that: an `ArtifactRef` with a SHA-256, a baseline that
 * pins a version, a `verify(target)` that compares what the FC reports against
 * what the plan asked for. A local build has none of it. There is no hash to
 * check against, no manifest entry, and — the part that decides the whole
 * design — **no trustworthy version**, because a build reports whatever its
 * source tree says. A fork of 4.6.0 announces itself over MSP as "4.6.0".
 *
 * So this is NOT a plan action with the artifact swapped out. Squeezing it into
 * the planner would mean handing it a target version it cannot honestly supply,
 * and every downstream consumer of that version — the device tree, the
 * snapshot's `baselineId`, a later rollback — would then be reasoning about a
 * release that is not what is on the aircraft. It is a separate flow that
 * reuses the parts worth reusing and refuses to pretend about the rest.
 *
 * What it DOES share with the plan path, because these are the parts that keep
 * a helicopter recoverable, is everything that touches the board:
 *
 *   1. a fresh `diff all` snapshot and the drop to DFU in ONE CLI session
 *      (`snapshotAndEnterBootloader`) — so there is no window in which heliup
 *      could erase without the settings it just captured;
 *   2. mass erase + write + manifestation (`flashImage`);
 *   3. reconnect, re-read the identity, replay the dump and `save`
 *      (`restoreSettings`), with the arming gate held exactly as always.
 *
 * The pre-flash snapshot is taken while the aircraft is still on whatever it
 * was on, so it keeps its `baselineId` and stays a one-click way back to a stock
 * release. That is the safety net for the whole exercise: flash your build,
 * and the firmware you were on is still one rollback away.
 *
 * Afterwards the aircraft is marked with a {@link LocalBuildRecord}, which is
 * what stops heliup claiming it runs a manifest release it does not — see
 * `baselineDescribingAircraft`.
 */

import {
  MspClient,
  decodeFirmwareImage,
  errorMessage,
  firmwareImageFingerprint,
  isIntelHexBytes,
  readFcIdentity,
  type ByteStore,
  type CliSessionOptions,
  type DfuTransport,
  type FlatImage,
  type LibraryEntry,
  type LocalBuildRecord,
  type MspClientOptions,
  type Registry,
  type ResolvedManifest,
  type RestoreReport,
  type SettingsSnapshot,
} from '@heliup/core';
import type { LinkSession } from '../state/session.js';
import type { AppLink, LogFn, ProgressFn } from '../adapters/types.js';
import {
  applyBoardConfig,
  flashImage,
  restoreSettings,
  snapshotAndEnterBootloader,
  type BoardConfigSource,
} from '../flash/flashFlow.js';
import { sha256Hex, type ArtifactFetch, type ArtifactLocator } from '../flash/artifacts.js';

/**
 * The smallest image worth believing is firmware.
 *
 * A Rotorflight unified image for an F405 is ~500 KiB. Anything in the low
 * kilobytes is an ELF, a `.map`, a partial download or the wrong file
 * altogether, and the next step after accepting it is a mass erase.
 */
export const MIN_FIRMWARE_BYTES = 64 * 1024;

/** Where an STM32 application image must start. */
export const STM32_FLASH_BASE = 0x08000000;

export class LocalBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalBuildError';
  }
}

export interface LocalBuildImage extends FlatImage {
  readonly fileName: string;
  readonly sha256: string;
}

/**
 * Parse and sanity-check the operator's file, BEFORE anything is erased.
 *
 * Everything here is a refusal, and they are all cheap compared with what
 * follows. There is no hash to compare against and no version to cross-check,
 * so shape is the only evidence available — which makes it worth using rather
 * than skipping because it is weak.
 */
export async function readLocalBuild(file: {
  readonly name: string;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}): Promise<LocalBuildImage> {
  let flat: FlatImage;
  let rawBytes: Uint8Array;
  try {
    rawBytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw new LocalBuildError(`could not read ${file.name}: ${errorMessage(error)}`);
  }
  const isHex = /\.hex$/i.test(file.name);
  if (isHex) {
    if (!isIntelHexBytes(rawBytes)) {
      throw new LocalBuildError(
        `${file.name} is not a valid Intel HEX image: missing ":" record mark`,
      );
    }
    try {
      flat = decodeFirmwareImage(rawBytes, { fallbackStartAddress: STM32_FLASH_BASE });
    } catch (error) {
      throw new LocalBuildError(
        `${file.name} is not a valid Intel HEX image: ${errorMessage(error)}`,
      );
    }
  } else {
    // A raw `.bin` carries no address of its own. Rotorflight's own build
    // produces one that starts at the flash base, and assuming anything else
    // would put the vector table at the wrong address — so state the
    // assumption rather than burying it.
    flat = decodeFirmwareImage(rawBytes, { fallbackStartAddress: STM32_FLASH_BASE });
  }

  if (flat.image.length < MIN_FIRMWARE_BYTES) {
    throw new LocalBuildError(
      `${file.name} is only ${flat.image.length} bytes — too small to be a Rotorflight image. ` +
        'Check you picked the .hex from the build output and not an intermediate file.',
    );
  }
  if (flat.startAddress < STM32_FLASH_BASE) {
    throw new LocalBuildError(
      `${file.name} says it starts at 0x${flat.startAddress.toString(16)}, which is not in ` +
        `STM32 flash (0x${STM32_FLASH_BASE.toString(16)}). Refusing to write it.`,
    );
  }
  return {
    ...flat,
    fileName: file.name,
    sha256: await sha256Hex(flat.image),
  };
}

export interface FlashLocalBuildOptions<T extends AppLink> {
  readonly session: LinkSession<T>;
  readonly registry: Registry;
  readonly aircraftId: string;
  readonly build: LocalBuildImage;
  /**
   * So the PRE-flash snapshot can still derive its baseline. The aircraft is on
   * stock firmware at that moment, so that snapshot is a real rollback target
   * — and it is the way back from whatever the build turns out to do.
   */
  readonly manifest?: ResolvedManifest;
  /**
   * This board's configuration, for an image that reserves the area and left it
   * blank — see {@link applyBoardConfig}.
   *
   * A LOCAL BUILD IS NOT EXEMPT FROM THIS, and it was until 2026-08-06. A
   * Rotorflight source tree builds UNIFIED targets exactly like the releases
   * do, so `make STM32F405` produces a hex with a reserved, empty
   * custom-defaults area and no idea which helicopter it is going into. Writing
   * it verbatim gives a board with no motor or servo pins, no gyro
   * orientation, no clock and no ESC telemetry — and the settings restore that
   * follows cannot put any of it back, because `diff all` is computed against
   * defaults that already include them. The operator sees a flash that
   * succeeded and an aircraft that does not work.
   *
   * Whether it is heliup's image or the operator's is a fact about PROVENANCE;
   * whether the area needs filling is a fact about the BOARD. Only the second
   * one decides this, which is why the same function serves both paths. A build
   * that already carries its own defaults is left alone.
   *
   * Optional so a caller with no board identity can still write — the gate then
   * refuses rather than guessing, which is the safe direction.
   */
  readonly boardConfig?: BoardConfigSource;
  /**
   * Where this host keeps its copy of a BOARD CONFIG artifact — see
   * `PrepareFirmwareOptions.locate`. The build itself comes off a disk, so this
   * is only reached when `boardConfig` names one.
   */
  readonly locate: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  /**
   * INDEX THE BUILD IN THE LIBRARY before it is written — the file → library →
   * flash rewiring of `docs/data-model.md` §5.4, underneath the unchanged
   * gesture. The bytes go into the host's content-addressed `ByteStore` and
   * the entry is classed `rotorflight/<targetKey>` (the MCU the live board
   * reported), so a build that bricks its board is still ON THIS MACHINE,
   * byte-exact, when the recovery door needs an image. The entry carries NO
   * version, deliberately: a build reports whatever its source tree says.
   *
   * Optional because a host without a byte store (or a caller without a live
   * MCU target to class the entry under) can still flash — the library record
   * is a bonus of the flow, never a gate on it.
   */
  readonly library?: { readonly store: ByteStore; readonly targetKey: string };
  readonly acquireDfu: (reason: string) => Promise<DfuTransport>;
  readonly reacquireSerial: (reason: string) => Promise<void>;
  /** Shown before anything is captured or erased. Must return an explicit yes. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  readonly onRestoreReport?: (report: RestoreReport) => void;
  readonly onLog?: LogFn;
  readonly onProgress?: ProgressFn;
  readonly cli?: CliSessionOptions;
  readonly msp?: MspClientOptions;
  readonly now?: () => Date;
}

export interface FlashLocalBuildResult {
  /** The way back to the firmware that was on the aircraft before this. */
  readonly snapshot: SettingsSnapshot;
  readonly record: LocalBuildRecord;
  readonly restore: RestoreReport;
  /** The library entry the build was indexed under, when the host gave one a home. */
  readonly libraryEntry?: LibraryEntry;
}

/**
 * The plan lines shown to the operator. Separate so a caller can present them
 * without starting anything, and so a test can assert what was said.
 */
export function describeLocalBuild(
  build: LocalBuildImage,
  currentVersion?: string,
  boardKey?: string,
): string[] {
  return [
    `File: ${build.fileName}`,
    `Image: ${build.image.length} bytes at 0x${build.startAddress.toString(16)}`,
    `SHA-256: ${build.sha256}`,
    ...(currentVersion !== undefined ? [`Replacing: Rotorflight ${currentVersion}`] : []),
    // Said HERE rather than standing on the panel: it is a fact about what this
    // particular write will do, and the operator is deciding right now. A
    // unified build gets the board spliced in; one that carries its own
    // defaults is written verbatim; and with nothing pinned the flash refuses
    // before anything is erased.
    ...(boardKey !== undefined
      ? [`Board configuration: ${boardKey} spliced in if this image reserves the area`]
      : []),
    'This is YOUR build. heliup cannot verify it against anything — no manifest',
    'entry, no published hash, and the version it reports is whatever your source',
    'tree says. A settings snapshot is taken first and restored afterwards, so the',
    'firmware you are on now stays one rollback away.',
  ];
}

/**
 * Snapshot, erase, write the operator's image, restore the settings, and record
 * what was done.
 *
 * The ordering is the same as the plan path's for the same reasons, and the one
 * addition is at the end: `recordLocalBuild` runs AFTER the FC has come back
 * and been read, so the record carries what the firmware actually reports about
 * itself rather than what the file was called.
 */
export async function flashLocalBuild<T extends AppLink>(
  options: FlashLocalBuildOptions<T>,
): Promise<FlashLocalBuildResult> {
  const log = options.onLog ?? ((): void => undefined);
  const { build, registry, aircraftId } = options;
  const aircraft = registry.getAircraft(aircraftId);
  const currentVersion = aircraft.devices.fc?.version;

  if (
    !(await options.confirm(
      describeLocalBuild(build, currentVersion, options.boardConfig?.key),
    ))
  ) {
    throw new LocalBuildError('cancelled — nothing was written');
  }

  // 0. Make the image safe for THIS board, BEFORE anything is erased.
  //
  //    Deliberately ahead of the snapshot rather than beside the write: this
  //    step can refuse (a unified image with no pinned configuration for this
  //    board), and a refusal here leaves the FC running its own firmware with
  //    nothing touched. Refusing after the mass erase would be the worst
  //    outcome this file can produce.
  const flat =
    options.boardConfig === undefined
      ? { startAddress: build.startAddress, image: build.image }
      : await applyBoardConfig(
          { startAddress: build.startAddress, image: build.image },
          options.boardConfig,
          {
            locate: options.locate,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            onLog: log,
          },
        );

  // 0b. Give the build a home BEFORE anything is erased: bytes into the
  //     host's content-addressed store, a classed entry into the library. The
  //     ordering is deliberate — a flash that fails at the bootloader leaves a
  //     dead board AND the exact image that was meant for it, on this machine,
  //     where the recovery door can reach it. The PRE-SPLICE bytes are stored
  //     (the operator's file as read), because the board config is a per-board,
  //     per-moment splice and the library holds the operator's image.
  let libraryEntry: LibraryEntry | undefined;
  if (options.library !== undefined) {
    const stored = await options.library.store.put(build.image);
    if (stored !== build.sha256) {
      throw new LocalBuildError(
        `the byte store hashed ${build.fileName} to ${stored.slice(0, 12)}… where the file ` +
          `read ${build.sha256.slice(0, 12)}… — refusing to index bytes that contradict themselves`,
      );
    }
    const indexed = await registry.addLibraryEntry({
      deviceClass: { component: 'rotorflight', targetKey: options.library.targetKey },
      sha256: build.sha256,
      bytes: build.image.length,
      startAddress: build.startAddress,
      label: build.fileName,
      // NO version, deliberately: a build reports whatever its source tree says.
      note: 'the operator’s own build — heliup can verify these bytes against nothing',
      provenance: { kind: 'operator-file', fileName: build.fileName },
    });
    libraryEntry = indexed.entry;
    log(
      indexed.existed
        ? `library: ${build.fileName} is already indexed (same bytes) — same entry`
        : `library: ${build.fileName} indexed as rotorflight/${options.library.targetKey}`,
    );
  }

  // 1. Snapshot and drop to DFU in ONE CLI session. Nothing has been erased
  //    yet, so a failure here costs the operator nothing.
  const transport = options.session.requireLive();
  const { snapshot, dump } = await snapshotAndEnterBootloader({
    ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
    transport,
    registry,
    aircraftId,
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    onLog: log,
  });
  // NEVER close a port whose device is rebooting — that wedges Chrome on macOS.
  options.session.abandon('FC dropping to the DFU bootloader');

  // 2. Erase and write.
  const dfu = await options.acquireDfu(`flashing ${build.fileName} over DFU`);
  log(`mass erase + write of ${flat.image.length} bytes starting…`);
  await flashImage({
    dfu,
    flat,
    ...(options.onProgress !== undefined
      ? {
          onProgress: (p) => {
            const fraction = p.bytesTransferred / p.totalBytes;
            const message = 'writing firmware';
            options.onProgress?.(fraction, message, {
              fraction,
              phase: 'writing',
              facet: 'firmware',
              deviceId: 'fc',
              message,
            });
          },
        }
      : {}),
  });
  log('write complete; leaving DFU — the FC reboots into your build');

  // 3. Back on serial: read what it says about itself. This is the only
  //    evidence there will ever be about what is now running, so it is read
  //    before the restore's `save` reboots the board again.
  await options.reacquireSerial('build flashed — waiting for the FC to come back on USB');
  if (options.session.transport === undefined) {
    throw new LocalBuildError('the serial link did not come back after the flash');
  }
  const record = await readBuildRecord(options, build, log);
  log(
    `FC reports ${record.reportedVersion ?? 'no version'}` +
      (record.gitRevision !== undefined ? ` from revision ${record.gitRevision}` : '') +
      ' after manifestation',
  );

  // Recorded BEFORE the restore, so a restore that fails still leaves heliup
  // knowing the board is on an unverifiable build. Getting this backwards
  // would leave an aircraft flashed with a local build and a registry that
  // thinks it is on a manifest release — the exact confusion this record
  // exists to prevent, produced by the error path.
  await registry.recordLocalBuild(aircraftId, record);
  // And the journal's copy of the same fact. With a library home the content
  // IS somewhere — the byte store, under the same hash the library indexed —
  // so the entry says so; without one it is a `write` whose content is
  // nowhere (a local build is device-SOT the moment it is flashed, heliup
  // cannot re-fetch it, and the hash names the exact file so the operator can).
  await registry.appendJournal(aircraftId, {
    device: 'fc',
    facet: 'firmware',
    cause: 'write',
    provenance: 'heliup wrote the operator’s own build over DFU — not a manifest artifact',
    fingerprint: firmwareImageFingerprint({ sha256: record.sha256, bytes: record.sizeBytes }),
    content:
      libraryEntry !== undefined
        ? { kind: 'bytes', sha256: record.sha256, bytes: record.sizeBytes }
        : { kind: 'none' },
    ...(record.reportedVersion !== undefined ? { version: record.reportedVersion } : {}),
    note:
      record.fileName +
      (record.gitRevision !== undefined ? ` (revision ${record.gitRevision})` : ''),
  });

  // 4. Put the settings back, arming still withheld.
  const restore = await restoreSettings({
    transport: options.session.requireLive(),
    dump,
    ...(aircraft.stm32Uid !== undefined && record.reportedVersion !== undefined
      ? { accCalibration: { stm32Uid: aircraft.stm32Uid, firmwareVersion: record.reportedVersion } }
      : {}),
    onLog: log,
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    ...(options.onProgress !== undefined
      ? {
          onProgress: (sent, total) => {
            const fraction = total === 0 ? 1 : sent / total;
            const message = 'restoring settings';
            options.onProgress?.(fraction, message, {
              fraction,
              phase: 'restoring',
              facet: 'settings',
              deviceId: 'fc',
              message,
            });
          },
        }
      : {}),
  });
  // Drop the link before speaking: `save` reboots the FC, and a phase change
  // replaces whatever the last message was.
  options.session.abandon('FC rebooting after the save');
  options.onRestoreReport?.(restore);
  if (!restore.saved) {
    throw new LocalBuildError(
      `the FC REFUSED to save — nothing persisted after the erase${
        restore.saveWarning !== undefined ? `: ${restore.saveWarning}` : ''
      }`,
    );
  }
  log(
    `restore committed with save (${restore.errors.length} rejected, ` +
      `arming withheld: ${restore.heldBack.length} line(s))`,
  );

  return {
    snapshot,
    record,
    restore,
    ...(libraryEntry !== undefined ? { libraryEntry } : {}),
  };
}

async function readBuildRecord<T extends AppLink>(
  options: FlashLocalBuildOptions<T>,
  build: LocalBuildImage,
  log: LogFn,
): Promise<LocalBuildRecord> {
  const flashedAt = (options.now?.() ?? new Date()).toISOString();
  const base = {
    flashedAt,
    fileName: build.fileName,
    sha256: build.sha256,
    sizeBytes: build.image.length,
  };
  const client = new MspClient(options.session.requireLive(), options.msp);
  await client.open();
  try {
    const identity = await readFcIdentity(client);
    return {
      ...base,
      reportedVersion: identity.fcVersion,
      ...(identity.build?.gitRevision !== undefined
        ? { gitRevision: identity.build.gitRevision }
        : {}),
    };
  } catch (error) {
    // A board that will not answer MSP is a real problem, but it is not this
    // function's to report and the record is more useful than no record: it is
    // what stops heliup treating the aircraft as running a manifest release.
    log(
      `could not read FC identity after local build flash: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return base;
  } finally {
    client.detach();
  }
}
