// SPDX-License-Identifier: GPL-3.0-only

/**
 * EdgeTX firmware, as a file heliup may be asked to put on a card.
 *
 * `sdcard.ts` answers "which radio is this card in". This module answers the
 * other half of the handset question: "what is this firmware image, which radio
 * is it for, and is heliup allowed to place it here". It writes nothing except
 * one new file, and only after the image has named its own radio and that name
 * has matched.
 *
 * ## Why placement rather than flashing — and why that is not a cop-out
 *
 * An EdgeTX radio has exactly ONE of two install routes and it is decided at
 * compile time (`radio/src/bootloader/boot.cpp:142`): a build without
 * `FIRMWARE_FORMAT_UF2` shows a boot menu that reads `/FIRMWARE/<name>.bin`
 * off the SD card, and a UF2 build presents a USB mass-storage volume that the
 * host copies a `.uf2` onto.
 *
 * Both routes are a FILE ARRIVING SOMEWHERE, which is the thing heliup already
 * does well (`sync.ts`). Neither is a protocol heliup drives. The one route
 * that is a protocol — DFU — must not be taken with the transport heliup owns:
 * `WebDfuTransport` mass-erases and writes at `0x08000000`, and on the
 * reference handset (RadioMaster TX15, STM32H750) the firmware lives at
 * `0x90000000` in QSPI while `0x08000000` holds the bootloader. A bricked
 * handset has no recovery path heliup can offer, and it is the device every
 * other recovery is performed with. See `docs/edgetx.md` §2.
 *
 * ## The check the radio itself does not do
 *
 * The bootloader DRAWS a flavour mismatch and flashes anyway. `bootloaderDrawScreen`
 * prints INVALID FIRMWARE when `strcmp(tag.flavour, FLAVOUR)` differs
 * (`gui/colorlcd/boot_menu.cpp:374`), but the transition to ST_FLASHING is
 * `menuFlashFile` (`bootloader/boot_menu.cpp:70`), which returns 1 on
 * `EVT_KEY_LONG(KEY_ENTER)` as long as `checkFirmwareFile` passed — and that
 * only ran `isFirmwareStart()`, an ARM vector-table sanity check
 * (`flash_driver.cpp:228`). No CRC, no signature, no flavour.
 *
 * So if heliup puts a file in `/FIRMWARE`, heliup is the last check that it
 * belongs to this radio. `planEdgeTxFirmwarePlacement` refuses rather than
 * warns.
 *
 * ## Sources, all checked 2026-08-05
 *
 *   - EdgeTX/edgetx @ nightly (2520c90) and tags v2.9.0 … v2.12.2:
 *     `radio/src/stamp.cpp` (the version stamp), `radio/src/bootloader/`
 *     (both routes), `radio/util/elf2uf2.py` (UF2 generation),
 *     `radio/src/CMakeLists.txt:772` (the UF2 extension values),
 *     `radio/src/targets/<target>/CMakeLists.txt` (`FLAVOUR`,
 *     `FIRMWARE_FORMAT_UF2`). (Written with a placeholder rather than a glob on
 *     purpose: a `*` before the `/` would close this comment — the same note
 *     `layout.ts` carries.)
 *   - EdgeTX/buddy @ 9cbe78d: `src/shared/uf2/uf2.ts` (cross-check of the block
 *     decoder), `src/shared/backend/services/sdcardJobs.ts:310-330` (the two
 *     provisioning markers below).
 *   - The release artifacts, downloaded and hashed: `edgetx-firmware-v2.12.2.zip`
 *     sha256 a97a9d869d1dd163839689c79f20f2c117149d8099c8f7f886acf21d9c716860.
 *     Every constant here that could be checked against those files was.
 */

import {
  canonicalPath,
  foldPath,
  readTextFile,
  tryParseVersion,
  type Observed,
  type SdVolume,
} from '@heliup/core';

// ---------------------------------------------------------------------------
// Paths and file names
// ---------------------------------------------------------------------------

/**
 * `FIRMWARES_PATH` in `radio/src/sdcard.h:47`. The bootloader `f_chdir()`s here
 * and lists it; the running firmware never touches it. Every SD-content package
 * ships it with a readme that says so outright: "You can put firmware for your
 * modules or radio in this folder. Files in this folder are NOT automatically
 * applied."
 */
export const EDGETX_FIRMWARE_DIR = 'FIRMWARE';

/**
 * `FIRMWARE_EXT` (`radio/src/sdcard.h:87-91`) is `.uf2` when
 * `FIRMWARE_FORMAT_UF2` and `.bin` otherwise — but the BOOTLOADER's file list
 * is not built from that macro. `findNextBinFile` (`bootloader/bin_fw_files.cpp:118`)
 * matches the four characters `.bin` case-insensitively and nothing else, so a
 * `.uf2` placed in `/FIRMWARE` is invisible to the menu on every radio.
 */
export const EDGETX_FIRMWARE_BIN_EXT = '.bin';
export const EDGETX_FIRMWARE_UF2_EXT = '.uf2';

/**
 * Two markers EdgeTX Buddy writes and `inspectRadioSdCard` does not read.
 * Neither is read by the firmware — the strings appear nowhere in EdgeTX's
 * sources — so they say what a TOOL put here, exactly like
 * `edgetx.sdcard.version`.
 *
 * `edgetx.sdcard.target` is the radio id Buddy provisioned for. It comes from
 * `sdcard.json`'s second column with the last character stripped
 * (`sdcardAssets.ts:65-70`), which yields `tx15` — the same string as
 * `radio.yml`'s `board:`. CAUTION: for the handful of targets whose flavour
 * carries punctuation it yields the FILENAME prefix instead (`x9dp2019` where
 * the flavour is `x9d+2019`), so the two can legitimately differ. Nothing here
 * compares them; see `docs/edgetx.md` §9.
 */
export const EDGETX_SDCARD_TARGET_FILE = 'edgetx.sdcard.target';
/** Voice-pack release, written by Buddy into the SOUNDS directory. */
export const EDGETX_SOUNDS_VERSION_FILE = 'SOUNDS/edgetx.sounds.version';

// ---------------------------------------------------------------------------
// The version stamp
// ---------------------------------------------------------------------------

/**
 * The two forks whose stamp the radio's own bootloader recognises
 * (`radio/src/stamp.cpp:110-114`): it scans 1024 bytes for either literal and
 * returns the first hit.
 */
export const EDGETX_STAMP_PREFIXES = ['edgetx-', 'opentx-'] as const;
export type EdgeTxFork = 'edgetx' | 'opentx';

/**
 * A stamp cannot sensibly be longer than this. The longest real one observed is
 * 34 bytes (`edgetx-tx16smk3-v2.12.2 (3673c518)`); the cap exists so that a
 * buffer full of `edgetx-` with no NUL cannot make heliup build a huge string.
 */
export const EDGETX_STAMP_MAX_LEN = 128;

export interface EdgeTxStamp {
  readonly fork: EdgeTxFork;
  /**
   * The build's `FLAVOUR`, e.g. `tx15`. This is the artifact key, and it is
   * what `radio.yml`'s `board:` holds.
   *
   * NOT `[a-z0-9]`: `set(FLAVOUR x9d+2019)` (`targets/taranis/CMakeLists.txt:62`),
   * confirmed in the real artifact as `edgetx-x9d+2019-2.12.2 (3673c518)`. Also
   * NOT the release filename prefix — that file is `x9dp2019-3673c51.bin`, and
   * `x9e-hall-3673c51.bin` carries flavour `x9e`.
   */
  readonly flavour: string;
  /**
   * The version as stamped. Colour builds use `VERSION_TAG` and carry a leading
   * `v`; black-and-white builds use `VERSION_PREFIX VERSION` and do not
   * (`stamp.cpp:82-94`). Both forms were read out of the same release:
   * `edgetx-tx16s-v2.12.2` and `edgetx-boxer-2.12.2`.
   */
  readonly version: string;
  /**
   * `GIT_STR`, when the stamp carries one. EIGHT characters — the release
   * FILENAME uses `git rev-parse --short HEAD`, which gave seven (`3673c518`
   * versus `3673c51`). Never compare them for equality.
   */
  readonly gitRevision?: string;
  /** Byte offset the stamp was found at. */
  readonly offset: number;
  /** The whole NUL-terminated string, for a human. */
  readonly raw: string;
}

export interface EdgeTxStampScan {
  /** Stamps whose version `tryParseVersion` accepted, in offset order. */
  readonly stamps: readonly EdgeTxStamp[];
  /**
   * Strings that began with the magic and did not parse. Reported rather than
   * dropped: the difference between "no EdgeTX magic anywhere" and "the magic
   * is there and heliup could not make sense of it" is the difference between
   * the wrong file and a file heliup does not understand, and only one of those
   * is safe to guess about.
   *
   * A real image always produces some of these — the QSPI region of
   * `tx15-3673c51.uf2` contains the documentation URL
   * `edgetx-user-manual/b-and-w-radios/...`, which starts with the magic and is
   * not a stamp.
   */
  readonly unparsed: readonly { readonly offset: number; readonly raw: string }[];
}

/**
 * Parse one stamp string, the way the bootloader does.
 *
 * `getFileFirmwareVersion` (`bootloader/bin_fw_files.cpp:227`) skips
 * `sizeof("edgetx-")-1`, copies to the FIRST `-` as the flavour, and takes the
 * rest as the version. This reproduces that and then splits the trailing
 * ` (<git>)` that `stamp.cpp` appends, which the bootloader leaves on the
 * version string because it only ever prints it.
 *
 * Returns null rather than throwing: the caller is scanning a buffer and most
 * hits are not stamps.
 */
export function parseEdgeTxStamp(raw: string): Omit<EdgeTxStamp, 'offset' | 'raw'> | null {
  const prefix = EDGETX_STAMP_PREFIXES.find((candidate) => raw.startsWith(candidate));
  if (prefix === undefined) return null;
  const fork = prefix.slice(0, -1) as EdgeTxFork;

  const body = raw.slice(prefix.length);
  const dash = body.indexOf('-');
  if (dash <= 0) return null;
  const flavour = body.slice(0, dash);
  let rest = body.slice(dash + 1).trim();
  if (rest === '') return null;

  let gitRevision: string | undefined;
  const parenthesised = /^(.*?)\s*\(([^()]*)\)$/.exec(rest);
  if (parenthesised && parenthesised[1] !== undefined && parenthesised[2] !== undefined) {
    rest = parenthesised[1].trim();
    if (parenthesised[2] !== '') gitRevision = parenthesised[2];
  }
  if (rest === '') return null;

  // The version is what makes a hit a stamp rather than a URL that happens to
  // start with `edgetx-`. Anything `tryParseVersion` refuses is not one.
  if (tryParseVersion(rest) === null) return null;

  // A flavour is a CMake identifier plus punctuation; anything with whitespace
  // or a control character came from prose, not from a build.
  if (!/^[\x21-\x7e]+$/.test(flavour)) return null;

  return { fork, flavour, version: rest, ...(gitRevision !== undefined ? { gitRevision } : {}) };
}

/** Read a NUL-terminated ASCII string, stopping at the first byte outside printable ASCII. */
function stringAt(data: Uint8Array, offset: number): string {
  let out = '';
  for (let i = offset; i < data.length && out.length < EDGETX_STAMP_MAX_LEN; i++) {
    const byte = data[i];
    if (byte === undefined || byte < 0x20 || byte > 0x7e) break;
    out += String.fromCharCode(byte);
  }
  return out;
}

function indexOfBytes(data: Uint8Array, needle: string, from: number): number {
  outer: for (let i = from; i + needle.length <= data.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (data[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Every EdgeTX/OpenTX version stamp in a buffer.
 *
 * A `.bin` for a non-UF2 radio contains TWO: the bootloader's
 * `.bootversiondata` near the start of the file, and the firmware's
 * `.fwversiondata` just past `BOOTLOADER_SIZE`. Both were read out of the real
 * v2.12.2 release: `tx16s-3673c51.bin` has them at 434 and 131520
 * (`BOOTLOADER_SIZE` 0x20000, `targets/horus/board.h:53`), `boxer-3673c51.bin`
 * at 398 and 33168 (0x8000, `targets/taranis/board.h:45`).
 */
export function findEdgeTxStamps(data: Uint8Array): EdgeTxStampScan {
  const stamps: EdgeTxStamp[] = [];
  const unparsed: { offset: number; raw: string }[] = [];
  const seen = new Set<number>();

  for (const prefix of EDGETX_STAMP_PREFIXES) {
    let at = indexOfBytes(data, prefix, 0);
    while (at !== -1) {
      if (!seen.has(at)) {
        seen.add(at);
        const raw = stringAt(data, at);
        const parsed = parseEdgeTxStamp(raw);
        if (parsed) stamps.push({ ...parsed, offset: at, raw });
        else unparsed.push({ offset: at, raw });
      }
      at = indexOfBytes(data, prefix, at + 1);
    }
  }

  stamps.sort((a, b) => a.offset - b.offset);
  unparsed.sort((a, b) => a.offset - b.offset);
  return { stamps, unparsed };
}

// ---------------------------------------------------------------------------
// UF2
// ---------------------------------------------------------------------------

/** Microsoft UF2: 512-byte blocks, 32-byte header, 4-byte trailing magic. */
export const UF2_BLOCK_SIZE = 512;
export const UF2_HEADER_SIZE = 32;
export const UF2_MAX_PAYLOAD = UF2_BLOCK_SIZE - UF2_HEADER_SIZE - 4;
export const UF2_MAGIC_START0 = 0x0a324655; // "UF2\n"
export const UF2_MAGIC_START1 = 0x9e5d5157;
export const UF2_MAGIC_END = 0x0ab16f30;

export const UF2_FLAG_NOT_MAIN_FLASH = 0x00000001;
export const UF2_FLAG_FILE_CONTAINER = 0x00001000;
export const UF2_FLAG_FAMILY_ID_PRESENT = 0x00002000;
export const UF2_FLAG_MD5_PRESENT = 0x00004000;
export const UF2_FLAG_EXTENSION_TAGS = 0x00008000;

/**
 * Extension tags, from `radio/util/elf2uf2.py:18-20`. The first two are the
 * official UF2 tags; `0xE60835` is EdgeTX's own.
 *
 * The value each carries is set by CMake (`radio/src/CMakeLists.txt:781-784`):
 *
 *     --device "${FLAVOUR}" --version "edgetx-${VERSION_TAG} (${GIT_STR})"
 *
 * and that is exactly what `tx15-3673c51.uf2` from the v2.12.2 release carries:
 * device `"tx15"`, version `"edgetx-v2.12.2 (3673c518)"`. Note the version
 * extension has NO flavour in it, unlike the in-image stamp.
 */
export const UF2_TAG_VERSION = 0x9fc7bc;
export const UF2_TAG_DEVICE = 0x650d9d;
export const UF2_TAG_EDGETX_REBOOT = 0xe60835;

export class Uf2ParseError extends Error {
  constructor(detail: string) {
    super(`not a usable UF2 image: ${detail}`);
    this.name = 'Uf2ParseError';
  }
}

export interface Uf2Extension {
  readonly tag: number;
  readonly payload: Uint8Array;
}

export interface Uf2Region {
  readonly start: number;
  readonly end: number;
  readonly data: Uint8Array;
}

export interface Uf2Reboot {
  /** Where the four bytes are written — EdgeTX's `.reboot_buffer`. */
  readonly address: number;
  /** Where the host jumps afterwards; the `.bootloader` section start. */
  readonly jumpTo: number;
  /**
   * The literal payload. `elf2uf2.py:255` writes `b"BDFU"`, which read as a
   * little-endian word is 0x55464442 — `REBOOT_CMD_DFU` in
   * `bootloader/boot.cpp:36`. Nothing in EdgeTX's own code ever writes that
   * value; it arrives from the host, in this file. That is how the bootloader's
   * DFU mode is reached at all.
   */
  readonly payload: Uint8Array;
}

export interface Uf2Image {
  readonly blocks: number;
  /** `--device`, i.e. the FLAVOUR, from the first block's extensions. */
  readonly device?: string;
  /** `--version`, e.g. `edgetx-v2.12.2 (3673c518)`. */
  readonly version?: string;
  /** Contiguous main-flash regions, in file order. */
  readonly regions: readonly Uf2Region[];
  readonly reboot?: Uf2Reboot;
}

/** Cheap check: the first block's two start magics. Same test Buddy's `isUF2Payload` makes. */
export function isUf2(data: Uint8Array): boolean {
  if (data.length < 8) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return view.getUint32(0, true) === UF2_MAGIC_START0 && view.getUint32(4, true) === UF2_MAGIC_START1;
}

function pad32(n: number): number {
  const remainder = n % 4;
  return remainder > 0 ? n + 4 - remainder : n;
}

/**
 * Extension records live between the payload and the trailing magic. The header
 * word is `length | tag << 8`, and **`length` counts the header itself** — a
 * 4-byte device string stores 8. Each record is padded to a multiple of 4.
 * Verified against the real block 0 of `tx15-3673c51.uf2`, whose extension area
 * begins `08 9d 0d 65 74 78 31 35` = length 8, tag 0x650d9d, `"tx15"`.
 */
function decodeExtensions(
  data: Uint8Array,
  view: DataView,
  from: number,
  to: number,
): Uf2Extension[] {
  const extensions: Uf2Extension[] = [];
  let offset = from;
  while (offset + 4 <= to) {
    const header = view.getUint32(offset, true);
    if (header === 0) break;
    const length = header & 0xff;
    const tag = (header >>> 8) & 0xffffff;
    if (length < 4 || offset + length > to) break;
    // `view` spans exactly `data`, so a view offset is a data offset.
    extensions.push({ tag, payload: data.subarray(offset + 4, offset + length) });
    offset += pad32(length);
  }
  return extensions;
}

function extensionString(extensions: readonly Uf2Extension[], tag: number): string | undefined {
  const found = extensions.find((extension) => extension.tag === tag);
  return found === undefined ? undefined : new TextDecoder('utf-8').decode(found.payload);
}

/**
 * Decode a whole `.uf2`.
 *
 * Every block is checked, not just the first: a truncated or concatenated file
 * is a file heliup does not understand, and the one thing it must never do with
 * a firmware image is understand part of it. Same rule as Buddy's
 * `newUF2Reader`, which refuses the whole file if any block fails.
 */
export function parseUf2(data: Uint8Array): Uf2Image {
  if (data.length === 0) throw new Uf2ParseError('the file is empty');
  if (data.length % UF2_BLOCK_SIZE !== 0) {
    throw new Uf2ParseError(`length ${data.length} is not a multiple of ${UF2_BLOCK_SIZE}`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const blocks = data.length / UF2_BLOCK_SIZE;

  const regions: { start: number; end: number; parts: Uint8Array[] }[] = [];
  let device: string | undefined;
  let version: string | undefined;
  let reboot: Uf2Reboot | undefined;

  for (let index = 0; index < blocks; index++) {
    const base = index * UF2_BLOCK_SIZE;
    if (
      view.getUint32(base, true) !== UF2_MAGIC_START0 ||
      view.getUint32(base + 4, true) !== UF2_MAGIC_START1 ||
      view.getUint32(base + UF2_BLOCK_SIZE - 4, true) !== UF2_MAGIC_END
    ) {
      throw new Uf2ParseError(`block ${index} does not carry the UF2 magic values`);
    }
    const flags = view.getUint32(base + 8, true);
    const address = view.getUint32(base + 12, true);
    const payloadSize = view.getUint32(base + 16, true);
    if (payloadSize > UF2_MAX_PAYLOAD) {
      throw new Uf2ParseError(`block ${index} claims a ${payloadSize}-byte payload`);
    }
    const payload = data.subarray(base + UF2_HEADER_SIZE, base + UF2_HEADER_SIZE + payloadSize);

    const extensions =
      (flags & UF2_FLAG_EXTENSION_TAGS) !== 0
        ? decodeExtensions(
            data,
            view,
            base + UF2_HEADER_SIZE + payloadSize,
            base + UF2_BLOCK_SIZE - 4,
          )
        : [];

    if (index === 0) {
      device = extensionString(extensions, UF2_TAG_DEVICE);
      version = extensionString(extensions, UF2_TAG_VERSION);
    }

    if ((flags & UF2_FLAG_NOT_MAIN_FLASH) !== 0) {
      const rebootTag = extensions.find((extension) => extension.tag === UF2_TAG_EDGETX_REBOOT);
      if (rebootTag && rebootTag.payload.length >= 4 && reboot === undefined) {
        const tagView = new DataView(
          rebootTag.payload.buffer,
          rebootTag.payload.byteOffset,
          rebootTag.payload.byteLength,
        );
        reboot = { address, jumpTo: tagView.getUint32(0, true), payload: payload.slice() };
      }
      // Everything else flagged not-main-flash is metadata, not an image.
      continue;
    }

    const last = regions[regions.length - 1];
    if (last !== undefined && last.end === address) {
      last.parts.push(payload);
      last.end += payloadSize;
    } else {
      regions.push({ start: address, end: address + payloadSize, parts: [payload] });
    }
  }

  return {
    blocks,
    ...(device !== undefined ? { device } : {}),
    ...(version !== undefined ? { version } : {}),
    regions: regions.map((region) => {
      const out = new Uint8Array(region.end - region.start);
      let at = 0;
      for (const part of region.parts) {
        out.set(part, at);
        at += part.length;
      }
      return { start: region.start, end: region.end, data: out };
    }),
    ...(reboot !== undefined ? { reboot } : {}),
  };
}

// ---------------------------------------------------------------------------
// Install routes
// ---------------------------------------------------------------------------

/**
 * How a given radio's firmware is installed. Not a preference — a property of
 * the build, and the two are mutually exclusive.
 */
export type EdgeTxInstallRoute =
  /**
   * `.bin` into `/FIRMWARE` on the SD card, flashed from the bootloader's own
   * menu. `bootloaderMenu()` in `bootloader/boot_menu.cpp`.
   */
  | 'sd-bootloader'
  /**
   * `.uf2` copied onto the "GhostFAT" USB mass-storage volume the bootloader
   * presents (`bootloaderUF2()`, `drivers/uf2_ghostfat.cpp`; volume label
   * `EDGETX_UF2`, with `INFO_UF2.TXT` carrying `Board-ID: <flavour>`). The SD
   * card is LUN 0 and this volume is LUN 1 of the same device
   * (`usbd_storage_msd.cpp:67-73`), so both are visible at once.
   *
   * There is NO `/FIRMWARE` route on these radios: `bootloaderMenu()` is not
   * compiled in, and the running firmware's SD-manager UF2 update is disabled
   * upstream with the comment "TODO: Find out why UF2FirmwareUpdate is bricking"
   * (`gui/colorlcd/radio/radio_sdmanager.cpp:366`).
   */
  | 'uf2-mass-storage';

/**
 * Flavours whose target sets `FIRMWARE_FORMAT_UF2 YES`. Transcribed from
 * `radio/src/targets/<target>/CMakeLists.txt`; `h7rs` is the flavour of the
 * `stm32h7s78-dk` development board, which is in the tree but is not a handset.
 *
 * The RadioMaster **TX15** is here. The Jumper **T15** is NOT — it is a colour
 * radio built from `targets/horus` and ships `t15-3673c51.bin`. Two radios, one
 * character apart, opposite routes.
 */
export const EDGETX_UF2_FLAVOURS: readonly string[] = [
  'c14',
  'h7rs',
  'pa01',
  'st16',
  't15pro',
  't22',
  'tx15',
  'tx16smk3',
];

/**
 * Flavours built as a plain `.bin`, i.e. the SD-bootloader route. From every
 * `set(FLAVOUR …)` in `radio/src/targets/<target>/CMakeLists.txt` that is not in the
 * list above.
 *
 * Listed explicitly rather than treated as "everything else" on purpose: an
 * unknown flavour must produce `undefined`, not a route. A radio heliup has
 * never heard of is a radio whose route heliup does not know, and guessing
 * `sd-bootloader` for a UF2 radio would put a file where its bootloader cannot
 * see it — harmless — while guessing the other way is a file heliup would offer
 * to copy onto a mass-storage volume that decodes what it is given.
 */
export const EDGETX_BIN_FLAVOURS: readonly string[] = [
  'boxer',
  'bumblebee',
  'commando8',
  'el18',
  'f16',
  'gx12',
  'lr3pro',
  'mt12',
  'nb4p',
  'nv14',
  'pl18',
  'pl18ev',
  'pl18u',
  'pocket',
  't8',
  't12',
  't12max',
  't14',
  't15',
  't16',
  't18',
  't20',
  't20v2',
  'tlite',
  'tpro',
  'tpros',
  'tprov2',
  'tx12',
  'tx12mk2',
  'tx16s',
  'v12',
  'v14',
  'v14lcd',
  'v16',
  'x7',
  'x7access',
  'x9d',
  'x9d+',
  'x9d+2019',
  'x9e',
  'x9lite',
  'x9lites',
  'x10',
  'x10express',
  'x12s',
  'xlite',
  'xlites',
  'zorro',
];

/** The route for a flavour, or undefined when heliup has not been taught this radio. */
export function edgeTxInstallRoute(flavour: string): EdgeTxInstallRoute | undefined {
  const wanted = flavour.toLowerCase();
  if (EDGETX_UF2_FLAVOURS.includes(wanted)) return 'uf2-mass-storage';
  if (EDGETX_BIN_FLAVOURS.includes(wanted)) return 'sd-bootloader';
  return undefined;
}

// ---------------------------------------------------------------------------
// Inspecting an image
// ---------------------------------------------------------------------------

export type EdgeTxImageFormat = 'bin' | 'uf2';

export interface EdgeTxFirmwareImage {
  readonly format: EdgeTxImageFormat;
  readonly bytes: number;
  /** The radio this image is for. Unknown is never "probably this one". */
  readonly flavour: Observed<string>;
  readonly version: Observed<string>;
  readonly gitRevision: Observed<string>;
  /** The install route implied by the flavour, when heliup knows the radio. */
  readonly route: Observed<EdgeTxInstallRoute>;
  /** Every stamp found, in offset order. A `.bin` normally has two. */
  readonly stamps: readonly EdgeTxStamp[];
  /** Present for a `.uf2`: the decoded blocks, regions and reboot block. */
  readonly uf2?: Uf2Image;
}

const IMAGE_SOURCE_UF2 = 'UF2 extension tags 0x650D9D/0x9FC7BC in the first block';
const IMAGE_SOURCE_BIN = 'the `edgetx-<flavour>-<version>` stamp in the image';

function observedRoute(flavour: Observed<string>): Observed<EdgeTxInstallRoute> {
  if (flavour.status !== 'read') return { status: 'absent', source: 'the image flavour' };
  const route = edgeTxInstallRoute(flavour.value);
  return route === undefined
    ? {
        status: 'unreadable',
        source: 'heliup’s flavour table',
        detail: `"${flavour.value}" is not a radio heliup has been taught; it will not guess a route`,
      }
    : { status: 'read', value: route, source: 'heliup’s flavour table' };
}

/**
 * Everything an image says about itself. Read-only and total: an image heliup
 * cannot make sense of comes back with `unreadable` fields rather than throwing,
 * because "this is not the file you think it is" and "this file is corrupt" are
 * different things to tell an operator.
 *
 * For a `.uf2` the flavour and version come from the first block's extension
 * tags, which is where upstream's own reader takes them from. The version tag's
 * value is the whole string `edgetx-v2.12.2 (3673c518)`, so it is re-parsed
 * through the same stamp parser with a synthetic flavour — upstream builds it
 * from `VERSION_TAG` and `GIT_STR` and heliup wants those two apart.
 */
export function inspectEdgeTxFirmwareImage(data: Uint8Array): EdgeTxFirmwareImage {
  if (isUf2(data)) {
    let uf2: Uf2Image;
    try {
      uf2 = parseUf2(data);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const unreadable: Observed<never> = { status: 'unreadable', source: IMAGE_SOURCE_UF2, detail };
      return {
        format: 'uf2',
        bytes: data.length,
        flavour: unreadable,
        version: unreadable,
        gitRevision: unreadable,
        route: unreadable,
        stamps: [],
      };
    }

    const flavour: Observed<string> =
      uf2.device === undefined || uf2.device === ''
        ? { status: 'absent', source: IMAGE_SOURCE_UF2 }
        : { status: 'read', value: uf2.device, source: IMAGE_SOURCE_UF2 };

    // The version tag has no flavour in it, so give the parser one it will
    // discard. `edgetx-v2.12.2 (3673c518)` -> `edgetx-x-v2.12.2 (3673c518)`.
    let version: Observed<string> = { status: 'absent', source: IMAGE_SOURCE_UF2 };
    let gitRevision: Observed<string> = { status: 'absent', source: IMAGE_SOURCE_UF2 };
    if (uf2.version !== undefined && uf2.version !== '') {
      const prefix = EDGETX_STAMP_PREFIXES.find((candidate) => uf2.version?.startsWith(candidate));
      const parsed =
        prefix === undefined
          ? null
          : parseEdgeTxStamp(`${prefix}x-${uf2.version.slice(prefix.length)}`);
      if (parsed === null) {
        version = {
          status: 'unreadable',
          source: IMAGE_SOURCE_UF2,
          detail: `"${uf2.version}" is not an EdgeTX version string`,
        };
        gitRevision = version;
      } else {
        version = { status: 'read', value: parsed.version, source: IMAGE_SOURCE_UF2 };
        gitRevision =
          parsed.gitRevision === undefined
            ? { status: 'absent', source: IMAGE_SOURCE_UF2 }
            : { status: 'read', value: parsed.gitRevision, source: IMAGE_SOURCE_UF2 };
      }
    }

    // The stamps are still in the payload; carry them so a caller can see that
    // the extension tags and the image itself agree.
    const stamps: EdgeTxStamp[] = [];
    for (const region of uf2.regions) {
      for (const stamp of findEdgeTxStamps(region.data).stamps) {
        stamps.push({ ...stamp, offset: region.start + stamp.offset });
      }
    }

    return {
      format: 'uf2',
      bytes: data.length,
      flavour,
      version,
      gitRevision,
      route: observedRoute(flavour),
      stamps,
      uf2,
    };
  }

  const scan = findEdgeTxStamps(data);
  const first = scan.stamps[0];
  if (first === undefined) {
    const detail =
      scan.unparsed.length === 0
        ? 'no EdgeTX or OpenTX version stamp anywhere in the file'
        : `${scan.unparsed.length} string(s) start with the stamp magic and none of them parse ` +
          `(first: "${scan.unparsed[0]?.raw ?? ''}")`;
    const unreadable: Observed<never> = { status: 'unreadable', source: IMAGE_SOURCE_BIN, detail };
    return {
      format: 'bin',
      bytes: data.length,
      flavour: unreadable,
      version: unreadable,
      gitRevision: unreadable,
      route: unreadable,
      stamps: [],
    };
  }

  // Both stamps in a real `.bin` are the same build, but say so from evidence
  // rather than assumption: a file assembled from two releases is exactly the
  // kind of thing that reaches a bootloader that checks neither.
  const disagreeing = scan.stamps.filter(
    (stamp) => stamp.flavour !== first.flavour || stamp.version !== first.version,
  );
  const flavour: Observed<string> =
    disagreeing.length === 0
      ? { status: 'read', value: first.flavour, source: IMAGE_SOURCE_BIN }
      : {
          status: 'unreadable',
          source: IMAGE_SOURCE_BIN,
          detail:
            'the file carries more than one version stamp and they disagree: ' +
            scan.stamps.map((stamp) => `${stamp.raw} @${stamp.offset}`).join(', '),
        };

  return {
    format: 'bin',
    bytes: data.length,
    flavour,
    version:
      flavour.status === 'read'
        ? { status: 'read', value: first.version, source: IMAGE_SOURCE_BIN }
        : flavour,
    gitRevision:
      flavour.status !== 'read'
        ? flavour
        : first.gitRevision === undefined
          ? { status: 'absent', source: IMAGE_SOURCE_BIN }
          : { status: 'read', value: first.gitRevision, source: IMAGE_SOURCE_BIN },
    route: observedRoute(flavour),
    stamps: scan.stamps,
  };
}

// ---------------------------------------------------------------------------
// The two provisioning markers heliup did not read
// ---------------------------------------------------------------------------

export interface EdgeTxProvisioning {
  /** `/edgetx.sdcard.target` — the radio EdgeTX Buddy provisioned this card for. */
  readonly target: Observed<string>;
  /** `/SOUNDS/edgetx.sounds.version` — the voice-pack release Buddy unpacked. */
  readonly soundsVersion: Observed<string>;
}

async function readMarker(volume: SdVolume, path: string): Promise<Observed<string>> {
  const source = `/${path}`;
  const result = await readTextFile(volume, path);
  if (result.kind === 'absent') return { status: 'absent', source };
  if (result.kind === 'error') return { status: 'unreadable', source, detail: result.detail };
  // Buddy writes the value with no trailing newline; the packaged files have
  // one. First line, trimmed, either way — the same rule Buddy's own reader
  // uses (`graph/sdcard/index.ts:161-170`, `contents.split("\n")[0]`).
  const value = (result.text.split('\n')[0] ?? '').trim();
  if (value === '') return { status: 'unreadable', source, detail: 'file is empty' };
  return { status: 'read', value, source };
}

/**
 * Read the markers EdgeTX Buddy leaves and `inspectRadioSdCard` does not.
 *
 * Read-only. Neither file is read by the radio — the strings appear nowhere in
 * EdgeTX's sources — so both describe what a tool did, never what the handset
 * is running. They are reported verbatim and nothing here compares them to
 * `radio.yml`: for radios whose flavour carries punctuation the two are
 * expected to differ (`x9dp2019` vs `x9d+2019`), and no card written by Buddy
 * for such a radio was available to confirm which form it takes.
 */
export async function inspectEdgeTxProvisioning(volume: SdVolume): Promise<EdgeTxProvisioning> {
  return {
    target: await readMarker(volume, EDGETX_SDCARD_TARGET_FILE),
    soundsVersion: await readMarker(volume, EDGETX_SOUNDS_VERSION_FILE),
  };
}

// ---------------------------------------------------------------------------
// Placing a firmware file
// ---------------------------------------------------------------------------

export class EdgeTxPlacementRefusedError extends Error {
  constructor(detail: string) {
    super(`EdgeTX firmware placement refused: ${detail}`);
    this.name = 'EdgeTxPlacementRefusedError';
  }
}

export interface PlanEdgeTxFirmwarePlacementInput {
  readonly image: EdgeTxFirmwareImage;
  /**
   * The name to give the file, e.g. `tx15-3673c51.bin`. A single path segment;
   * heliup writes into `/FIRMWARE` and nowhere else.
   */
  readonly fileName: string;
  /**
   * The radio this card belongs to, as `radio.yml`'s `board:` reports it. There
   * is no default and no "unknown is fine": the whole value of this step is
   * being the check the bootloader does not make.
   */
  readonly radioFlavour: string;
}

export interface EdgeTxFirmwarePlacement {
  /** Canonical path on the card. Always under `FIRMWARE/`. */
  readonly path: string;
  readonly bytes: number;
  readonly flavour: string;
  readonly version: string;
  readonly route: 'sd-bootloader';
  /**
   * What the operator still has to do. Placement is not an update; the radio is
   * unchanged until a human selects the file in the bootloader.
   */
  readonly operatorStep: string;
}

const OPERATOR_STEP =
  'power the radio into its bootloader, choose "Write Firmware", select this file and HOLD ENTER. ' +
  'Check the flavour and version the bootloader prints: it displays them but does not enforce them, ' +
  'so its own screen is a reading, not a guarantee.';

/**
 * Decide whether this image may be placed on this radio's card. Pure: no
 * volume, no I/O, nothing written.
 *
 * Refuses rather than warns in every case, because there is no half-safe
 * outcome. A file in `/FIRMWARE` is an item in a menu whose confirmation is one
 * long key press, on a device with no recovery path heliup can offer.
 */
export function planEdgeTxFirmwarePlacement(
  input: PlanEdgeTxFirmwarePlacementInput,
): EdgeTxFirmwarePlacement {
  const { image, radioFlavour } = input;

  if (radioFlavour.trim() === '') {
    throw new EdgeTxPlacementRefusedError(
      'no radio flavour was supplied; heliup will not place a firmware file it cannot check ' +
        "against the radio's own `board:`",
    );
  }
  const radioRoute = edgeTxInstallRoute(radioFlavour);
  if (radioRoute === undefined) {
    throw new EdgeTxPlacementRefusedError(
      `heliup has not been taught the radio "${radioFlavour}" and will not guess how its firmware ` +
        'is installed',
    );
  }
  if (radioRoute !== 'sd-bootloader') {
    throw new EdgeTxPlacementRefusedError(
      `"${radioFlavour}" installs firmware by copying a .uf2 onto the mass-storage volume its ` +
        'bootloader presents, not from the SD card. Its bootloader does not read /FIRMWARE at all ' +
        '(bootloaderMenu() is not compiled in), and the in-firmware UF2 update is disabled ' +
        'upstream for bricking radios',
    );
  }

  if (image.format !== 'bin') {
    throw new EdgeTxPlacementRefusedError(
      `this image is a ${image.format.toUpperCase()} and the bootloader's file list matches only ` +
        '".bin" (bin_fw_files.cpp findNextBinFile); it would be invisible in the menu',
    );
  }
  if (image.flavour.status !== 'read') {
    throw new EdgeTxPlacementRefusedError(
      'the image does not say which radio it is for — ' +
        (image.flavour.status === 'unreadable' ? image.flavour.detail : 'no version stamp found'),
    );
  }
  if (image.version.status !== 'read') {
    throw new EdgeTxPlacementRefusedError(
      'the image carries no readable version; heliup will not place a build it cannot name',
    );
  }
  if (image.flavour.value.toLowerCase() !== radioFlavour.toLowerCase()) {
    throw new EdgeTxPlacementRefusedError(
      `this image is for "${image.flavour.value}" and the radio is "${radioFlavour}". The ` +
        'bootloader prints INVALID FIRMWARE for this and then flashes it anyway if ENTER is held ' +
        '(boot_menu.cpp menuFlashFile), so heliup does not put it where it can be selected',
    );
  }

  const fileName = input.fileName.trim();
  if (fileName === '' || fileName.includes('/') || fileName.includes('\\')) {
    throw new EdgeTxPlacementRefusedError(
      `"${input.fileName}" is not a single file name; heliup writes into /${EDGETX_FIRMWARE_DIR} and nowhere else`,
    );
  }
  if (!fileName.toLowerCase().endsWith(EDGETX_FIRMWARE_BIN_EXT)) {
    throw new EdgeTxPlacementRefusedError(
      `"${fileName}" does not end in ${EDGETX_FIRMWARE_BIN_EXT}; the bootloader lists nothing else`,
    );
  }

  return {
    path: canonicalPath(`${EDGETX_FIRMWARE_DIR}/${fileName}`),
    bytes: image.bytes,
    flavour: image.flavour.value,
    version: image.version.value,
    route: 'sd-bootloader',
    operatorStep: OPERATOR_STEP,
  };
}

export interface EdgeTxPlacementResult {
  readonly path: string;
  readonly bytes: number;
  readonly operatorStep: string;
}

/**
 * Write the planned file.
 *
 * Two independent checks before a byte moves, the same posture as
 * `applyLuaSync`'s `refuseUnsafePlan`: the plan is re-derived from the image
 * here rather than trusted (a plan is a plain object that crosses a UI), and
 * the destination must not already exist. **Nothing is ever overwritten** —
 * `/FIRMWARE` may hold the image the operator is currently running and heliup
 * has no copy of it.
 */
export async function applyEdgeTxFirmwarePlacement(
  volume: SdVolume,
  placement: EdgeTxFirmwarePlacement,
  data: Uint8Array,
): Promise<EdgeTxPlacementResult> {
  if (foldPath(placement.path).split('/')[0] !== foldPath(EDGETX_FIRMWARE_DIR)) {
    throw new EdgeTxPlacementRefusedError(
      `"${placement.path}" is outside /${EDGETX_FIRMWARE_DIR}; heliup writes firmware nowhere else`,
    );
  }
  if (data.length !== placement.bytes) {
    throw new EdgeTxPlacementRefusedError(
      `the plan is for ${placement.bytes} bytes and ${data.length} were supplied`,
    );
  }

  // Re-derive rather than trust. If the bytes handed over are not the image the
  // plan was made from, this is where it stops.
  const image = inspectEdgeTxFirmwareImage(data);
  if (image.flavour.status !== 'read' || image.flavour.value !== placement.flavour) {
    throw new EdgeTxPlacementRefusedError(
      `the plan names "${placement.flavour}" and the bytes supplied say ` +
        (image.flavour.status === 'read' ? `"${image.flavour.value}"` : 'nothing'),
    );
  }
  if (image.version.status !== 'read' || image.version.value !== placement.version) {
    throw new EdgeTxPlacementRefusedError(
      `the plan names version "${placement.version}" and the bytes supplied say ` +
        (image.version.status === 'read' ? `"${image.version.value}"` : 'nothing'),
    );
  }

  if (await volume.exists(placement.path)) {
    throw new EdgeTxPlacementRefusedError(
      `"${placement.path}" already exists. heliup never overwrites a file in /${EDGETX_FIRMWARE_DIR}: ` +
        'it may be the image this radio is running and heliup has no copy of it',
    );
  }

  await volume.write(placement.path, data);
  return { path: placement.path, bytes: data.length, operatorStep: placement.operatorStep };
}
