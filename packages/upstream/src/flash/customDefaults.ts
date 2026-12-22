// SPDX-License-Identifier: GPL-3.0-only

/**
 * BOARD CONFIGURATION, WHICH IS NOT IN THE FIRMWARE IMAGE.
 *
 * Rotorflight ships UNIFIED targets: one image per MCU
 * (`rotorflight_4.6.0_STM32F405.hex`), generic across every board that uses
 * that chip. What makes it a Goosky S2 Ultra rather than any other F405 is a
 * separate text file — the board's CUSTOM DEFAULTS — which the firmware runs
 * through its own CLI the first time it boots with a blank configuration.
 *
 * The release hex RESERVES ROOM FOR IT AND LEAVES IT EMPTY. The Configurator
 * fills it in: it downloads the board's config from `rotorflight/
 * rotorflight-targets`, prefixes the header below, splices it into the hex,
 * and flashes the result (`ConfigInserter.js`, `firmware_flasher.js:1090`).
 *
 * heliup flashed the release hex UNCHANGED, which is a different aircraft.
 * On a real Goosky S2 Ultra the missing file is 1765 bytes containing:
 *
 *     resource MOTOR 1 C08 / MOTOR 2 A08     — where the motors are
 *     resource SERVO 1 B04 / 2 B05 / 3 B00   — the swashplate
 *     set align_board_roll = 180 / yaw = 90  — which way up the gyro is
 *     set gyro_1_spibus = 1                  — where the gyro is
 *     set system_hse_mhz = 8                 — the clock
 *     feature ESC_SENSOR + serial 4 1024     — ESC telemetry
 *     set battery_meter = ESC                — where pack voltage comes from
 *
 * ...and NONE of it comes back with a settings restore, because `diff all` is
 * computed against defaults that already include custom defaults
 * (`cli.c:6473`, `backupAndResetConfigs((dumpMask & BARE) == 0)`). The dump
 * even opens with `defaults nosave`, so replaying it onto an image with no
 * custom defaults actively resets the board to generic values first. The
 * symptom is an aircraft that mostly works: every `set` the pilot ever changed
 * comes back, and the board's own identity does not.
 *
 * Reported from the bench as "flashing the FC is subtly broken, the telemetry
 * doesn't work; if I reflash with the RF configurator then apply config with
 * heliup it works" — which is exactly this, and which localises it perfectly:
 * the restore was never the problem, the image was.
 *
 * ## Layout, read from the image rather than assumed
 *
 * A pointer PAIR at {@link CUSTOM_DEFAULTS_POINTER_ADDRESS} holds the region's
 * start and end as little-endian uint32s — the firmware exports them from its
 * linker script (`cli.c`: `.custom_defaults_start_address`), so they are a
 * property of the build and are never hard-coded here. On 4.6.0/STM32F405 they
 * read 0x08002808..0x08004000, a 6136-byte hole the hex leaves as 0xFF.
 *
 * An image whose pointers are absent or equal has no region: that firmware
 * does not support custom defaults, and for those there is nothing to insert
 * and nothing missing.
 */

import { type FlatImage } from '@heliup/core';

/** Where the firmware publishes its custom-defaults bounds. */
export const CUSTOM_DEFAULTS_POINTER_ADDRESS = 0x08002800;

/**
 * The header the firmware matches on.
 *
 * `cli.c`: `CUSTOM_DEFAULTS_START_PREFIX "## Rotorflight Custom Defaults"`.
 * Without it the region is ignored however well-formed its contents, so this
 * is not decoration — it is the difference between a configured board and a
 * generic one.
 */
export const CUSTOM_DEFAULTS_PREFIX = '## Rotorflight Custom Defaults';

export interface CustomDefaultsRegion {
  readonly startAddress: number;
  readonly endAddress: number;
  /** Bytes available, INCLUDING the NUL the firmware expects. */
  readonly size: number;
}

/**
 * The region this image reserves, or `undefined` if it reserves none.
 *
 * `undefined` means "this firmware does not support custom defaults" and is a
 * legitimate answer — not every build does. It does NOT mean the region is
 * empty; see {@link customDefaultsPresent} for that, which is the question
 * that decides whether an image is safe to flash to a unified-target board.
 */
export function readCustomDefaultsRegion(flat: FlatImage): CustomDefaultsRegion | undefined {
  const offset = CUSTOM_DEFAULTS_POINTER_ADDRESS - flat.startAddress;
  if (offset < 0 || offset + 8 > flat.image.length) return undefined;
  const view = new DataView(flat.image.buffer, flat.image.byteOffset, flat.image.byteLength);
  const startAddress = view.getUint32(offset, true);
  const endAddress = view.getUint32(offset + 4, true);
  // Equal bounds are how a build says "compiled without USE_CUSTOM_DEFAULTS";
  // reversed ones mean this is not a pointer pair at all and heliup is reading
  // somebody else's data, which must never be treated as a size.
  if (endAddress <= startAddress) return undefined;
  if (startAddress < flat.startAddress) return undefined;
  if (endAddress - flat.startAddress > flat.image.length) return undefined;
  return { startAddress, endAddress, size: endAddress - startAddress };
}

/**
 * Whether this image already carries custom defaults.
 *
 * The test is the firmware's own: the region must begin with the prefix. A
 * region of 0xFF (an untouched release hex) is absent, and so is one holding
 * anything the firmware would not recognise — heliup may not call an image
 * configured on weaker evidence than the board itself uses.
 */
export function customDefaultsPresent(flat: FlatImage): boolean {
  const region = readCustomDefaultsRegion(flat);
  if (region === undefined) return false;
  const offset = region.startAddress - flat.startAddress;
  const head = flat.image.subarray(offset, offset + CUSTOM_DEFAULTS_PREFIX.length);
  return new TextDecoder('latin1').decode(head) === CUSTOM_DEFAULTS_PREFIX;
}

export class CustomDefaultsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomDefaultsError';
  }
}

export interface BoardConfigHeader {
  /** The config's own name, e.g. `GOOSKY_F4MINI`. */
  readonly config: string;
  /** The board it is for. Usually the same string. */
  readonly board: string;
  /** Manufacturer id, e.g. `GSKY`. */
  readonly make: string;
  /** Provenance of the config text: commit and date, when known. */
  readonly hash?: string;
  readonly date?: string;
}

/**
 * Build the blob the firmware will run, header included.
 *
 * Mirrors `firmware_flasher.js:injectTargetInfo`, including dropping any
 * `# config: manufacturer_id:` line the source file carries — upstream strips
 * it before adding its own header, and a duplicate would be run as a comment
 * by the CLI rather than rejected, so nothing downstream would notice.
 */
export function buildCustomDefaults(configText: string, header: BoardConfigHeader): string {
  const body = configText.replace(/# config: manufacturer_id: .*\n/gm, '');
  const lines = [
    CUSTOM_DEFAULTS_PREFIX,
    `# config: ${header.config}`,
    `# board: ${header.board}`,
    `# make: ${header.make}`,
    ...(header.hash !== undefined ? [`# hash: ${header.hash}`] : []),
    ...(header.date !== undefined ? [`# date: ${header.date}`] : []),
    '##',
  ];
  return `${lines.join('\n')}\n${body}`;
}

/**
 * Write custom defaults into an image, returning a new one.
 *
 * Refuses rather than truncating or overwriting, in every direction:
 *
 *   - no region → this firmware cannot hold custom defaults;
 *   - too big → the firmware reads to the NUL, so a truncated config is a
 *     board configured up to whichever line happened to fit, which is worse
 *     than none at all;
 *   - region already occupied → something put configuration here already, and
 *     silently replacing it would discard a board config heliup did not write.
 *
 * The image is copied, never mutated: a `FlatImage` may be the verified bytes
 * of a pinned artifact, and editing that in place would make the hash that was
 * checked describe something that no longer exists.
 */
export function insertCustomDefaults(flat: FlatImage, defaults: string): FlatImage {
  const region = readCustomDefaultsRegion(flat);
  if (region === undefined) {
    throw new CustomDefaultsError(
      'this firmware image reserves no custom-defaults area, so board configuration cannot be ' +
        'written into it',
    );
  }
  if (!defaults.startsWith(CUSTOM_DEFAULTS_PREFIX)) {
    throw new CustomDefaultsError(
      `custom defaults must begin with "${CUSTOM_DEFAULTS_PREFIX}" — the firmware matches on ` +
        'that exact line and ignores the area without it',
    );
  }
  const bytes = new TextEncoder().encode(defaults);
  if (bytes.length + 1 > region.size) {
    throw new CustomDefaultsError(
      `board configuration is ${bytes.length + 1} bytes including its terminator and the ` +
        `custom-defaults area is ${region.size}`,
    );
  }
  const offset = region.startAddress - flat.startAddress;
  const occupied = flat.image
    .subarray(offset, offset + region.size)
    .some((byte) => byte !== 0xff);
  if (occupied) {
    throw new CustomDefaultsError(
      'the custom-defaults area of this image is not blank — it already holds something, and ' +
        'heliup will not overwrite a board configuration it did not put there',
    );
  }
  const image = new Uint8Array(flat.image);
  image.set(bytes, offset);
  image[offset + bytes.length] = 0; // the firmware reads to the NUL
  return { startAddress: flat.startAddress, image };
}

/**
 * The file name a board's config has in `rotorflight/rotorflight-targets`.
 *
 * `GSKY` + `GOOSKY_F4MINI` → `GSKY-GOOSKY_F4MINI`. Both halves come off the
 * board over MSP (`parseBoardInfo`), so this is how a detected aircraft names
 * the configuration it needs — and why `boardName` matters even though the
 * FIRMWARE artifact is keyed by MCU. The two keys answer different questions
 * and heliup needs both to flash one aircraft correctly.
 */
export function boardConfigKey(manufacturerId: string, boardName: string): string {
  return `${manufacturerId}-${boardName}`;
}
