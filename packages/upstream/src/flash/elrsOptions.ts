// SPDX-License-Identifier: GPL-3.0-only

/**
 * The ExpressLRS options block: what makes a unified binary belong to one
 * particular aircraft.
 *
 * A unified `.bin` from an ExpressLRS release is inert. The configurator
 * appends a fixed-width block after the firmware carrying the product name,
 * the lua name, an options JSON and a hardware layout; the receiver reads it
 * back at boot from `ESP.getSketchSize()` (`src/lib/OPTIONS/options.cpp`).
 *
 * The field that matters is `uid`. It is what the receiver binds with, and it
 * is derived from the operator's bind phrase — so heliup must carry it across
 * an update or the aircraft comes up answering nobody.
 *
 * Why heliup cannot simply read the old one back: on ESP8266/8285 the ROM
 * bootloader has no flash-read command at all (`esptool/loader.py`
 * `read_flash_slow` raises `NotImplementedInROMError`, and only the ESP32
 * target overrides it). Reading would mean uploading esptool's stub loader.
 * Until that exists, the phrase comes from the operator — once — and heliup
 * remembers it, which is the behaviour a package manager should have anyway.
 *
 * Everything here is transcribed from `src/python/binary_configurator.py`
 * and `src/python/UnifiedConfiguration.py` (ExpressLRS tree `5909f77`).
 */

import { md5 } from '@heliup/core';
import {
  ELRS_DEVICENAME_SIZE,
  ELRS_HARDWARE_SIZE,
  ELRS_OPTIONS_OFFSET,
  ELRS_OPTIONS_SIZE,
  ELRS_PRODUCTNAME_SIZE,
  ELRS_TARGET_NAME_MAGIC,
  decodeNulPadded,
  findFirmwareEnd,
  readAppendedField,
} from './espImage.js';

export const ELRS_UID_LENGTH = 6;

export class ElrsOptionsError extends Error {
  constructor(detail: string) {
    super(`ELRS options: ${detail}`);
    this.name = 'ElrsOptionsError';
  }
}

/**
 * Turn a bind phrase into the receiver's 6-byte UID.
 *
 * Two forms, exactly as `generateUID()` has them:
 *
 *   - 4 to 6 comma-separated integers, each 0..255 — used literally, LEFT-
 *     padded with zeroes to six ("as only 4 are needed to bind").
 *   - anything else — `md5('-DMY_BINDING_PHRASE="' + phrase + '"')[0:6]`.
 *
 * The quotes and the `-D` are part of the hashed string. They look like build
 * plumbing that leaked into the format, and they did — but they are load
 * bearing, so they stay.
 */
export function deriveElrsUid(phrase: string): Uint8Array {
  const parts = phrase.split(',');
  const numeric = parts.map((part) => (/^\d+$/.test(part.trim()) ? Number(part.trim()) : -1));
  if (
    numeric.length >= 4 &&
    numeric.length <= 6 &&
    numeric.every((value) => value >= 0 && value < 256)
  ) {
    const uid = new Uint8Array(ELRS_UID_LENGTH);
    uid.set(numeric, ELRS_UID_LENGTH - numeric.length);
    return uid;
  }
  const encoded = new TextEncoder().encode(`-DMY_BINDING_PHRASE="${phrase}"`);
  return md5(encoded).subarray(0, ELRS_UID_LENGTH);
}

/**
 * The options a receiver carries. Only `uid` is load bearing for binding; the
 * rest is carried across an update because losing it would silently change how
 * the aircraft behaves.
 */
export interface ElrsOptions {
  readonly uid?: readonly number[];
  readonly 'wifi-on-interval'?: number;
  readonly 'wifi-ssid'?: string;
  readonly 'wifi-password'?: string;
  readonly 'rcvr-uart-baud'?: number;
  readonly 'lock-on-first-connection'?: boolean;
  readonly 'is-airport'?: boolean;
  readonly domain?: number;
  readonly customised?: boolean;
  readonly 'flash-discriminator'?: number;
}

/**
 * Read the options JSON already appended to an image.
 *
 * Returns undefined for a bare unified binary — nothing appended, which is
 * what a straight release download looks like.
 */
export function readElrsOptions(image: Uint8Array): ElrsOptions | undefined {
  const { offset } = findFirmwareEnd(image);
  const field = readAppendedField(image, offset, ELRS_OPTIONS_OFFSET, ELRS_OPTIONS_SIZE);
  if (field === undefined) return undefined;
  // `options_HasStringInFlash` calls the region empty when the first four
  // bytes are all 0xFF; a file that simply ends short reads as absent too.
  if (field[0] === 0xff && field[1] === 0xff && field[2] === 0xff && field[3] === 0xff) {
    return undefined;
  }
  const text = decodeNulPadded(field);
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as ElrsOptions;
  } catch {
    // A block that is PRESENT but unparseable is the dangerous case: the
    // receiver's own loader returns before it ever reads LittleFS, so it comes
    // up with no options at all. Say so rather than treating it as absent.
    throw new ElrsOptionsError(
      'the appended options block is present but not valid JSON — a receiver booting this would come up with no options at all',
    );
  }
}

/** The product and lua names an image already carries. */
export function readElrsNames(image: Uint8Array): { product?: string; device?: string } {
  const { offset } = findFirmwareEnd(image);
  const product = readAppendedField(image, offset, 0, ELRS_PRODUCTNAME_SIZE);
  const device = readAppendedField(
    image,
    offset,
    ELRS_PRODUCTNAME_SIZE,
    ELRS_DEVICENAME_SIZE,
  );
  const productName = product !== undefined ? decodeNulPadded(product) : '';
  const deviceName = device !== undefined ? decodeNulPadded(device) : '';
  return {
    ...(productName !== '' ? { product: productName } : {}),
    ...(deviceName !== '' ? { device: deviceName } : {}),
  };
}

function fixedWidth(text: string, size: number): Uint8Array {
  const field = new Uint8Array(size);
  const encoded = new TextEncoder().encode(text);
  if (encoded.length > size) {
    throw new ElrsOptionsError(`"${text.slice(0, 24)}…" does not fit in ${size} bytes`);
  }
  field.set(encoded);
  return field;
}

export interface AppendOptionsInput {
  /** A unified binary straight from an ExpressLRS release. */
  readonly image: Uint8Array;
  readonly options: ElrsOptions;
  readonly productName?: string;
  readonly luaName?: string;
  /** The hardware layout JSON. Omitted leaves the field zeroed. */
  readonly layout?: string;
  /**
   * `prior_target_name` from this receiver's `targets.json` entry, when it has
   * one — 122 of the 326 entries do. See {@link appendElrsOptions}; omitting it
   * for a receiver that needs it costs the operator a `/forceupdate`
   * confirmation on the WiFi route.
   */
  readonly priorTargetName?: string;
}

/**
 * Encode a `prior_target_name` the way `appendToFirmware()` does:
 * `config['prior_target_name'].upper().encode()`.
 *
 * Validated rather than trusted, but only as far as the evidence goes. The
 * trailer is a NUL-terminated string the receiver matches byte for byte, so an
 * embedded NUL would silently truncate what it looks for, and a non-ASCII byte
 * cannot survive the round trip through `.upper().encode()` and back. Both are
 * refusals, not repairs.
 *
 * The rule stops at "printable ASCII" DELIBERATELY. `[A-Z0-9_]` would look
 * tidier and would be wrong: of the 81 distinct `prior_target_name` values in
 * `ExpressLRS/targets` `targets.json` @ `8c636b3c`, three are outside it —
 * `Jumper_AION_2400_T-Pro_TX` and `Jumper_AION_2400_T-Lite_TX` carry a hyphen
 * and `Vario 2400RX` carries a SPACE. A narrower rule would refuse real
 * upstream data for three receivers; a test pins all three as accepted.
 */
function encodePriorTargetName(name: string): Uint8Array {
  const upper = name.toUpperCase();
  if (upper === '') throw new ElrsOptionsError('prior_target_name is empty');
  const encoded = new TextEncoder().encode(upper);
  for (const byte of encoded) {
    if (byte < 0x20 || byte > 0x7e) {
      throw new ElrsOptionsError(
        `prior_target_name "${name}" contains a byte the receiver cannot match (0x${byte
          .toString(16)
          .padStart(2, '0')})`,
      );
    }
  }
  return encoded;
}

/**
 * Append a well-formed configuration block, as the configurator does.
 *
 * Not optional, and not replaceable by "flash the stock image and let whatever
 * is already in flash win": whether the previous block survives depends on
 * whether the new image is longer or shorter than the old one, and a block
 * left half-overwritten is worse than either outcome — `options_LoadFromFlash`
 * `OrFile` bails out on a parse error BEFORE it reads the LittleFS copy, so
 * the receiver boots with nothing.
 *
 * THE `prior_target_name` TRAILER. `appendToFirmware()`
 * (`ExpressLRS/src/python/UnifiedConfiguration.py`, 4.1.0) ends with:
 *
 *     if config is not None and 'prior_target_name' in config:
 *         firmware_file.write(b'\xBE\xEF\xCA\xFE')
 *         firmware_file.write(config['prior_target_name'].upper().encode())
 *         firmware_file.write(b'\0')
 *
 * It exists because `WebUploadDataHandler` (`src/lib/WIFI/devWIFI.cpp`) scans
 * an upload for the string the RUNNING firmware has compiled in — its own
 * `"\xBE\xEF\xCA\xFE" TARGET_NAME` — and refuses to commit the update
 * (`{"status": "mismatch"}`) when it does not find it. A receiver still on a
 * pre-unified vendor build is looking for e.g. `BETAFPV_NANO_2400_RX`, which a
 * unified image does not otherwise contain; the trailer is what puts it there.
 * 122 of the 326 entries in `ExpressLRS/targets` `targets.json` carry a
 * `prior_target_name`, the bench receiver (`betafpv.rx_2400.nano`) among them.
 *
 * Position matters and is upstream's: after the 2048-byte hardware layout,
 * where a `logo_file` would otherwise sit. That is the address `options_init()`
 * computes for `logo_image`, but only the OLED and TFT screen drivers ever
 * read it and an ESP8285 receiver has neither — and upstream writes the trailer
 * at exactly this offset whenever a target has no logo, so heliup is doing what
 * the configurator does, not something new.
 *
 * heliup writes no logo. If one is ever added it goes BEFORE the trailer.
 */
export function appendElrsOptions(input: AppendOptionsInput): Uint8Array {
  const { offset } = findFirmwareEnd(input.image);
  // The firmware end is rounded UP to a 16-byte boundary, so for a release
  // image that ends on its last segment it can sit a few bytes past EOF.
  // Upstream seeks there and writes, which leaves a zero gap; refusing here
  // would reject perfectly good release binaries.
  const optionsJson = JSON.stringify(input.options);
  // Validate the trailer BEFORE anything is laid out, so a bad name is a
  // refusal rather than a half-built image.
  const priorTarget =
    input.priorTargetName !== undefined ? encodePriorTargetName(input.priorTargetName) : undefined;
  const trailerLength =
    priorTarget === undefined ? 0 : ELRS_TARGET_NAME_MAGIC.length + priorTarget.length + 1;
  const block = new Uint8Array(
    ELRS_PRODUCTNAME_SIZE +
      ELRS_DEVICENAME_SIZE +
      ELRS_OPTIONS_SIZE +
      ELRS_HARDWARE_SIZE +
      trailerLength,
  );
  let at = 0;
  block.set(fixedWidth(input.productName ?? 'Unified', ELRS_PRODUCTNAME_SIZE), at);
  at += ELRS_PRODUCTNAME_SIZE;
  block.set(fixedWidth(input.luaName ?? 'Unified', ELRS_DEVICENAME_SIZE), at);
  at += ELRS_DEVICENAME_SIZE;
  block.set(fixedWidth(optionsJson, ELRS_OPTIONS_SIZE), at);
  at += ELRS_OPTIONS_SIZE;
  if (input.layout !== undefined) {
    block.set(fixedWidth(input.layout, ELRS_HARDWARE_SIZE), at);
  }
  at += ELRS_HARDWARE_SIZE;
  if (priorTarget !== undefined) {
    block.set(ELRS_TARGET_NAME_MAGIC, at);
    block.set(priorTarget, at + ELRS_TARGET_NAME_MAGIC.length);
    // The NUL is not padding: `target_name_size` is `sizeof(target_name)`, so
    // the receiver's matcher requires it. `block` is already zeroed here.
  }

  // Truncate at the firmware end before appending: an image that already
  // carries a block must not end up with two. A short image is zero-filled up
  // to the boundary, which is what seeking past EOF produces.
  const out = new Uint8Array(offset + block.length);
  out.set(input.image.subarray(0, Math.min(offset, input.image.length)));
  out.set(block, offset);
  return out;
}

/**
 * Carry an aircraft's identity onto a fresh release image.
 *
 * `flash-discriminator` is deliberately NOT copied from the old options. It is
 * a random per-flash id, and the receiver uses it to decide whether a
 * `/options.json` sitting in LittleFS belongs to the firmware actually running
 * — reusing the old one would let a stale file override this flash. A fresh
 * one is the honest answer, and it is what the configurator generates.
 *
 * **OMITTING `uid` IS A REAL CHOICE, NOT AN OVERSIGHT.** A block with no `uid`
 * leaves `firmwareOptions.hasUID` false, so `CheckUpdateFlashedUid()` returns
 * before it touches RX config storage and the receiver's stored binding
 * survives the update untouched. That is the ONLY way to update a receiver
 * without asserting an identity, and it is what heliup does by default — see
 * {@link ElrsIdentityChoice}.
 *
 * When `uid` is omitted, one carried in `previous` is STRIPPED rather than
 * passed through. `previous` comes from reading the OUTGOING IMAGE's options
 * block, not from the receiver's config storage: it is whatever the last flash
 * asserted, or a vendor default. Spreading it would turn "keep whatever the
 * receiver is bound to" into "re-assert what some earlier image claimed",
 * silently, which is the exact failure this option exists to avoid.
 */
export function carryElrsOptions(input: {
  readonly previous?: ElrsOptions;
  /** Omit to leave the receiver's stored binding alone. */
  readonly uid?: Uint8Array;
  readonly flashDiscriminator: number;
}): ElrsOptions {
  const { previous, uid } = input;
  if (uid !== undefined && uid.length !== ELRS_UID_LENGTH) {
    throw new ElrsOptionsError(`uid must be ${ELRS_UID_LENGTH} bytes, got ${uid.length}`);
  }
  const carried = { ...(previous ?? {}) };
  // Delete rather than overwrite: `JSON.stringify` omits an absent key but
  // WRITES `"uid": null` for an explicit undefined in some shapes, and the
  // receiver's parser must see no key at all.
  delete (carried as { uid?: readonly number[] }).uid;
  return {
    ...carried,
    ...(uid !== undefined ? { uid: [...uid] } : {}),
    'flash-discriminator': input.flashDiscriminator >>> 0,
  };
}
