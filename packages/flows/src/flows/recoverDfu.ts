// SPDX-License-Identifier: GPL-3.0-only

/**
 * RECOVER A BOARD THAT IS ALREADY IN DFU — the door whose absence stranded a
 * real aircraft.
 *
 * On 2026-08-06 a `flashLocalBuild` died at the erase/write boundary (the DFU
 * driver's mass-erase defect, since transcribed away — see
 * `@heliup/upstream` `flash/stm32Dfuse.ts`). That left exactly the state this
 * flow exists for: a board sitting in its ROM bootloader with NO firmware.
 * heliup could put a board INTO DFU but had no way to pick one up that was
 * already there, so the operator recovered with the Rotorflight Configurator.
 *
 * ## What is different about a dead board
 *
 * Every other flash path opens with a fresh `diff all` snapshot, because
 * "never flash without a successful backup" is the house rule. Here there is
 * NOTHING TO ASK — the board speaks no CLI and no MSP — and that is the
 * point, not a corner cut. The confirmation says it in so many words, and
 * offers the newest STORED snapshot as what comes back afterwards. The
 * snapshot-before-erase property of every ordinary flash is what makes this
 * door work at all: the settings exist because the flash that failed captured
 * them first.
 *
 * ## Still the one gate
 *
 * The image goes through {@link applyBoardConfig} exactly as the plan path's
 * and the local build's do — a board in DFU is still a BOARD, and whether the
 * area needs filling is a fact about the board, never about how the bytes got
 * here. This flow is not a third way to reach `flashImage` around the gate; it
 * is the same two calls with no snapshot in front of them, because there is no
 * firmware to take one from.
 *
 * ## Failure honesty (the app's exit-4 analogue)
 *
 * Everything before the confirmation, and the confirmation's "no", throw
 * plain errors: nothing was written, run it again. Once the write starts,
 * any failure is a {@link RecoveryIncompleteError}: the board may hold a
 * partial image, which is the state this door recovers from — so its message
 * says to come straight back here, and the app routes "Try again" here rather
 * than to a serial connect that cannot succeed.
 */

import type { DfuTransport, FlatImage } from '@heliup/core';
import { applyBoardConfig, flashImage, type BoardConfigSource } from '../flash/flashFlow.js';
import type { ArtifactFetch, ArtifactLocator } from '../flash/artifacts.js';
import type { LogFn, ProgressFn } from '../adapters/types.js';
import { describeAge } from '../registry/deviceReadings.js';

export class RecoveryCancelledError extends Error {
  constructor(message = 'cancelled — nothing was written') {
    super(message);
    this.name = 'RecoveryCancelledError';
  }
}

/**
 * The write started and did not finish. The board is still in DFU and may
 * hold a partial image — heliup cannot say which bytes landed, so it claims
 * the unsafe case, which is the safe direction (the same rule `cmd` uses to
 * sort exit 3 from exit 4).
 */
export class RecoveryIncompleteError extends Error {
  constructor(detail: string) {
    super(
      `the write did not finish: ${detail}. The board is still in its DFU bootloader and may ` +
        'hold a partial image — that is exactly the state this door recovers from, so run ' +
        '"Recover a board in DFU" again. While it stays plugged in, no BOOT0 button is needed.',
    );
    this.name = 'RecoveryIncompleteError';
  }
}

/** What the recovery flow knows about the image it is about to write. */
export interface RecoveryImage extends FlatImage {
  /** What to call it — an artifact filename or the operator's own. */
  readonly label: string;
  /** SHA-256 of the SOURCE bytes (manifest hash, or computed off the file). */
  readonly sha256: string;
}

/** The newest stored snapshot for the aircraft the operator says this is. */
export interface RecoverySnapshotOffer {
  readonly id: string;
  readonly takenAt: string;
  readonly rotorflightVersion?: string;
}

export interface RecoverDfuOptions {
  readonly image: RecoveryImage;
  /**
   * The board this image is for. Same contract as everywhere else: given but
   * with no artifact means REFUSE a unified image rather than guess; absent
   * means the caller could not name a board at all and a unified image is
   * written generic — which the confirmation states.
   */
  readonly boardConfig?: BoardConfigSource;
  readonly locate: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  /** The chooser was already shown (gesture rule) — this hands over the device. */
  readonly acquireDfu: (reason: string) => Promise<DfuTransport>;
  /** THE JOB'S YES for this flow. Must return an explicit true. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  /** Which aircraft the operator says this board is, if they named one. */
  readonly aircraftName?: string;
  readonly snapshot?: RecoverySnapshotOffer;
  readonly now?: () => Date;
  readonly onLog?: LogFn;
  readonly onProgress?: ProgressFn;
}

/**
 * The confirmation, separate so a test can assert what was said. Three facts
 * may never be dropped: the image hash, what happened about the board config,
 * and that heliup CANNOT back this board up first.
 */
export function describeRecovery(options: {
  readonly image: RecoveryImage;
  readonly boardConfig?: BoardConfigSource;
  readonly aircraftName?: string;
  readonly snapshot?: RecoverySnapshotOffer;
  readonly now: Date;
}): string[] {
  const { image, boardConfig, snapshot } = options;
  return [
    `Image: ${image.label} — ${image.image.length} bytes at 0x${image.startAddress.toString(16)}`,
    `SHA-256: ${image.sha256}`,
    boardConfig !== undefined
      ? `Board configuration: ${boardConfig.key} spliced in if this image reserves the area`
      : 'Board configuration: NONE NAMED — a unified image would be written generic. Only ' +
        'proceed if this image already carries its own board configuration.',
    // The no-backup fact, in plain words. Every other flash path snapshots
    // first; this one cannot, and pretending otherwise would be worse than
    // the gap.
    'heliup cannot back this board up first — it has no firmware to ask. Settings come back ' +
      'afterwards from a stored snapshot.',
    snapshot !== undefined
      ? `Newest stored snapshot${options.aircraftName !== undefined ? ` for ${options.aircraftName}` : ''}: ` +
        `${snapshot.id}, taken ${describeAge(snapshot.takenAt, options.now)}` +
        (snapshot.rotorflightVersion !== undefined
          ? ` (Rotorflight ${snapshot.rotorflightVersion})`
          : '') +
        ' — heliup offers to restore it once the board is back.'
      : 'No stored snapshot was found for this board — settings will need the Rotorflight ' +
        'Configurator or your own backup file afterwards.',
  ];
}

/**
 * Confirm, make the image safe for the board, erase, write, reboot.
 *
 * NO SNAPSHOT STEP — see the module header. The restore is the caller's,
 * after the flashed board re-enumerates and can say which aircraft it is.
 */
export async function recoverBoardInDfu(options: RecoverDfuOptions): Promise<void> {
  const log = options.onLog ?? ((): void => undefined);
  const now = options.now?.() ?? new Date();

  // The gate, BEFORE the confirmation, so a refusal (a unified image with no
  // config pinned for this board) costs nothing and the lines shown describe
  // the image that would actually be written. Refusing after the erase is the
  // worst outcome this file could produce.
  const flat =
    options.boardConfig === undefined
      ? { startAddress: options.image.startAddress, image: options.image.image }
      : await applyBoardConfig(
          { startAddress: options.image.startAddress, image: options.image.image },
          options.boardConfig,
          {
            locate: options.locate,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            onLog: log,
          },
        );

  const lines = describeRecovery({
    image: options.image,
    ...(options.boardConfig !== undefined ? { boardConfig: options.boardConfig } : {}),
    ...(options.aircraftName !== undefined ? { aircraftName: options.aircraftName } : {}),
    ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    now,
  });
  if (!(await options.confirm(lines))) throw new RecoveryCancelledError();

  const dfu = await options.acquireDfu(`recovering a board in DFU with ${options.image.label}`);
  log(`erase + write of ${flat.image.length} bytes starting…`);
  try {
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
  } catch (error) {
    // Past this point "nothing was written" would be a guess, and the wrong
    // guess is the most dangerous sentence this flow could produce.
    throw new RecoveryIncompleteError(error instanceof Error ? error.message : String(error));
  }
  log('write complete; leaving DFU — the board reboots into the written firmware');
}
