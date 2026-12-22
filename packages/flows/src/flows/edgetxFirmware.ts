// SPDX-License-Identifier: GPL-3.0-only

/**
 * PUTTING AN EDGETX FIRMWARE FILE ON THE CARD — the wiring `core/radio/edgetx.ts`
 * never got.
 *
 * A thousand lines of UF2 decoding, stamp parsing, install-route detection and a
 * placement planner that refuses rather than warns, and nothing in the app could
 * reach any of it. That is the same gap the Lua suite had: every piece present,
 * no row from an operator's hand to the card.
 *
 * ## Placement is not flashing, and the difference is the point
 *
 * heliup writes ONE file into `/FIRMWARE` and stops. The radio is unchanged
 * until a human powers it into its bootloader and selects the file. That is not
 * a shortcut — DFU is the only route that is a protocol, and taking it with the
 * transport heliup owns would mass-erase a handset at `0x08000000` where the
 * bootloader lives, on a radio whose firmware is at `0x90000000` in QSPI. A
 * bricked handset has no recovery heliup can offer AND is the device every other
 * recovery is performed with. `docs/edgetx.md` §2.
 *
 * ## heliup is the last check that the file belongs to this radio
 *
 * The bootloader DRAWS a flavour mismatch and flashes anyway: `bootloaderDrawScreen`
 * prints INVALID FIRMWARE, and `menuFlashFile` still transitions to ST_FLASHING on
 * a long ENTER because `checkFirmwareFile` only ran an ARM vector-table sanity
 * check. No CRC, no signature, no flavour. So `planEdgeTxFirmwarePlacement`
 * REFUSES on a mismatch, and this flow's job is to give it the two facts it
 * needs — the image's own flavour and the radio's own `board:` — and never to
 * supply a default for either.
 *
 * The refusals are the feature. Everything here converts one into a sentence an
 * operator can act on, rather than swallowing it.
 */

import {
  EdgeTxPlacementRefusedError,
  applyEdgeTxFirmwarePlacement,
  inspectEdgeTxFirmwareImage,
  planEdgeTxFirmwarePlacement,
  type EdgeTxFirmwareImage,
  type EdgeTxFirmwarePlacement,
  type EdgeTxPlacementResult,
} from '@heliup/upstream';
import type { RadioMount } from './radio.js';

/**
 * Raised when heliup cannot even get as far as planning — the card has not told
 * it which radio this is.
 *
 * Deliberately NOT an `EdgeTxPlacementRefusedError`: that class means "heliup
 * looked at the image and the radio and says no", which is a finished answer.
 * This means "heliup has not been told enough to look", which the operator can
 * fix by putting the card in the radio and letting it save its settings once.
 */
export class EdgeTxRadioUnknownError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'EdgeTxRadioUnknownError';
  }
}

/**
 * The radio's own flavour, from `RADIO/radio.yml`.
 *
 * There is no fallback and there must not be. The whole value of this step is
 * being the check the bootloader does not make, and a guessed radio makes the
 * check compare the image against an assumption.
 */
function radioFlavourOf(mount: RadioMount): string {
  const board = mount.card.board;
  if (board.status !== 'read') {
    const why =
      board.status === 'unreadable'
        ? `${board.source}: ${board.detail}`
        : board.status === 'absent'
          ? `${board.source}: not present`
          : 'the card has not been inspected';
    throw new EdgeTxRadioUnknownError(
      `heliup cannot read which radio this card belongs to (${why}). ` +
        'Put the card in the handset and change any setting so EdgeTX writes ' +
        'RADIO/radio.yml, then read the card again. heliup will not place firmware it cannot ' +
        'check against the radio.',
    );
  }
  return board.value.flavour;
}

/**
 * The name to give the file, matching what EdgeTX Buddy writes so a card ends up
 * with one naming scheme rather than two.
 *
 * Buddy uses `<flavour>-<short git revision>.bin`. The revision is the thing
 * that distinguishes two builds of the same released version, which is exactly
 * what somebody testing firmware needs — so it is preferred, and the version is
 * the fallback for an image that carries no revision.
 */
export function edgeTxFirmwareFileName(image: EdgeTxFirmwareImage): string {
  const flavour = image.flavour.status === 'read' ? image.flavour.value : 'unknown';
  const revision = image.gitRevision.status === 'read' ? image.gitRevision.value : undefined;
  const version = image.version.status === 'read' ? image.version.value : undefined;
  // Whatever the stamps carry, it has to survive FAT: no separators, no spaces.
  const tail = (revision ?? version ?? 'firmware').replace(/[^A-Za-z0-9._-]/g, '-');
  return `${flavour.replace(/[^A-Za-z0-9._-]/g, '-')}-${tail}.bin`;
}

/** What the operator reads before agreeing to write the file. */
export function placementLines(
  placement: EdgeTxFirmwarePlacement,
  image: EdgeTxFirmwareImage,
): string[] {
  const lines = [
    `Write /${placement.path} (${placement.bytes} bytes).`,
    `Firmware: EdgeTX ${placement.version} for "${placement.flavour}".`,
  ];
  if (image.gitRevision.status === 'read') {
    lines.push(`Build: ${image.gitRevision.value}.`);
  }
  lines.push(
    'Nothing on the radio changes yet — this only puts the file on the card. Nothing already ' +
      'in /FIRMWARE is touched or overwritten.',
    '',
    `THEN: ${placement.operatorStep}`,
  );
  return lines;
}

export interface PlaceEdgeTxFirmwareInput {
  readonly mount: RadioMount;
  /** The chosen file's bytes. */
  readonly data: Uint8Array;
  /** Shown with the plan. Must return an explicit yes. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  /** Overrides the derived name; must be a single `.bin` segment. */
  readonly fileName?: string;
  readonly onLog?: (message: string) => void;
}

export interface EdgeTxPlacementOutcome {
  readonly image: EdgeTxFirmwareImage;
  /** Absent when the operator said no. */
  readonly placement?: EdgeTxFirmwarePlacement;
  readonly result?: EdgeTxPlacementResult;
  readonly wrote: boolean;
}

/**
 * Inspect an image, check it against this radio, and — on an explicit yes —
 * place it.
 *
 * Order matters: the image is inspected and REPORTED before anything is
 * planned, because a refusal is much easier to act on next to what heliup
 * actually read out of the file. An operator told only "wrong radio" cannot
 * tell a mis-downloaded image from a mis-identified card.
 */
export async function placeEdgeTxFirmware(
  input: PlaceEdgeTxFirmwareInput,
): Promise<EdgeTxPlacementOutcome> {
  const log = input.onLog ?? ((): void => {});

  const image = inspectEdgeTxFirmwareImage(input.data);
  log(
    `EdgeTX image: ${image.format.toUpperCase()}, ${image.bytes} bytes, ` +
      `flavour ${describe(image.flavour)}, version ${describe(image.version)}, ` +
      `build ${describe(image.gitRevision)}`,
  );

  // Throws `EdgeTxRadioUnknownError` rather than defaulting. A caller that
  // wants to explain it to a human catches it; nothing continues past here
  // without the radio having named itself.
  const radioFlavour = radioFlavourOf(input.mount);
  log(`this card's radio reports board "${radioFlavour}"`);

  const fileName = input.fileName ?? edgeTxFirmwareFileName(image);
  const placement = planEdgeTxFirmwarePlacement({ image, fileName, radioFlavour });

  if (!(await input.confirm(placementLines(placement, image)))) {
    log('cancelled — nothing was written');
    return { image, placement, wrote: false };
  }

  const result = await applyEdgeTxFirmwarePlacement(input.mount.volume, placement, input.data);
  log(`wrote /${result.path} (${result.bytes} bytes)`);
  log(`NOT INSTALLED YET — ${result.operatorStep}`);
  return { image, placement, result, wrote: true };
}

/** An `Observed` as one readable phrase, so a log line never prints `[object Object]`. */
function describe(observed: EdgeTxFirmwareImage['flavour']): string {
  if (observed.status === 'read') return observed.value;
  return observed.status === 'unreadable' ? `unreadable (${observed.detail})` : 'not stated';
}

/**
 * Turn any refusal from this flow into something an operator can act on.
 *
 * Both error types carry a complete explanation already — the point here is
 * that a caller does not have to know which is which to render it, and that an
 * unexpected error is never dressed up as a refusal heliup understands.
 */
export function describePlacementFailure(error: unknown): string {
  if (error instanceof EdgeTxPlacementRefusedError) return error.message;
  if (error instanceof EdgeTxRadioUnknownError) return error.message;
  return `EdgeTX firmware placement failed: ${error instanceof Error ? error.message : String(error)}`;
}
