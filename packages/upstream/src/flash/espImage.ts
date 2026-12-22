// SPDX-License-Identifier: GPL-3.0-only

/**
 * Where an ESP firmware image ends — and therefore where ExpressLRS's
 * appended configuration begins.
 *
 * Transcribed from `src/python/UnifiedConfiguration.py: findFirmwareEnd()`
 * (ExpressLRS tree `5909f77`). The receiver computes the same position at
 * runtime from `ESP.getSketchSize()` and reads its product name, lua name,
 * options JSON and hardware layout from there
 * (`src/lib/OPTIONS/options.cpp: options_init()`).
 *
 * The layout, from the firmware end:
 *
 *   +0      128   product name   (NUL-padded)
 *   +128     16   device / lua name
 *   +144    512   options JSON   <- the binding lives here
 *   +656   2048   hardware layout JSON
 *   +2704    —    logo (RGB565), optional
 */

export const ELRS_PRODUCTNAME_SIZE = 128;
export const ELRS_DEVICENAME_SIZE = 16;
export const ELRS_OPTIONS_SIZE = 512;
export const ELRS_HARDWARE_SIZE = 2048;

/** Offset of the options JSON, relative to the firmware end. */
export const ELRS_OPTIONS_OFFSET = ELRS_PRODUCTNAME_SIZE + ELRS_DEVICENAME_SIZE;
/** Offset of the hardware layout JSON, relative to the firmware end. */
export const ELRS_HARDWARE_OFFSET = ELRS_OPTIONS_OFFSET + ELRS_OPTIONS_SIZE;

/** ESP image header magic. */
const ESP_IMAGE_MAGIC = 0xe9;

/**
 * An ESP8285 image carries a second header a page in, and `findFirmwareEnd`
 * detects that case by the outer segment count being 2.
 */
const ESP8285_INNER_HEADER = 0x1000;

export class EspImageError extends Error {
  constructor(detail: string) {
    super(`ESP image: ${detail}`);
    this.name = 'EspImageError';
  }
}

export interface FirmwareEnd {
  readonly offset: number;
  /** True when the image was recognised as ESP8266/8285 (two outer segments). */
  readonly is8285: boolean;
}

/**
 * Walk the image's segment table to the end of the firmware.
 *
 * Deliberately reads exactly what the upstream Python reads, including the
 * `is8285` branch: an ESP8266/85 image is identified by an outer segment count
 * of 2, whereupon the REAL header is at 0x1000, and only a non-8285 image gets
 * the extra 32 bytes at the end.
 */
export function findFirmwareEnd(image: Uint8Array): FirmwareEnd {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const read8 = (at: number): number => {
    if (at >= image.length) throw new EspImageError(`truncated at 0x${at.toString(16)}`);
    return view.getUint8(at);
  };
  const read32 = (at: number): number => {
    if (at + 4 > image.length) throw new EspImageError(`truncated at 0x${at.toString(16)}`);
    return view.getUint32(at, true);
  };

  if (read8(0) !== ESP_IMAGE_MAGIC) {
    throw new EspImageError(
      `bad magic 0x${read8(0).toString(16)} — this is not an ESP firmware image`,
    );
  }

  let segments = read8(1);
  let position: number;
  let is8285 = false;
  if (segments === 2) {
    // Upstream: "we have to assume it's an ESP8266/85".
    if (read8(ESP8285_INNER_HEADER) !== ESP_IMAGE_MAGIC) {
      throw new EspImageError('no inner header at 0x1000 — image looks truncated');
    }
    segments = read8(ESP8285_INNER_HEADER + 1);
    position = ESP8285_INNER_HEADER + 8;
    is8285 = true;
  } else {
    position = 24;
  }

  for (let index = 0; index < segments; index++) {
    // Each segment header is (load address, size), both u32 LE.
    const size = read32(position + 4);
    position += 8 + size;
    if (position > image.length) {
      throw new EspImageError(`segment ${index} runs past the end of the image`);
    }
  }

  // Round up to the next 16-byte boundary, then the non-8285 fudge.
  position = (position + 16) & ~15;
  if (!is8285) position += 32;
  return { offset: position, is8285 };
}

/**
 * The bytes an ExpressLRS binary carries at a given appended field, or
 * undefined when the image is bare (nothing appended yet).
 */
export function readAppendedField(
  image: Uint8Array,
  end: number,
  offset: number,
  size: number,
): Uint8Array | undefined {
  const start = end + offset;
  if (start + size > image.length) return undefined;
  return image.subarray(start, start + size);
}

/** Trim a NUL-padded fixed-width field to its string. */
export function decodeNulPadded(field: Uint8Array): string {
  const nul = field.indexOf(0);
  const bytes = nul === -1 ? field : field.subarray(0, nul);
  return new TextDecoder().decode(bytes);
}

/**
 * The four bytes that mark an embedded ExpressLRS target name.
 *
 * `src/lib/OPTIONS/options.cpp` (ExpressLRS 4.1.0):
 *
 *     const unsigned char target_name[] = "\xBE\xEF\xCA\xFE" STR(TARGET_NAME);
 *     const uint8_t target_name_size = sizeof(target_name);
 *
 * `sizeof` on a string literal array INCLUDES the terminating NUL, which is
 * why a name only counts when the NUL is there too — see
 * {@link findEspTargetNames}.
 */
export const ELRS_TARGET_NAME_MAGIC = Uint8Array.from([0xbe, 0xef, 0xca, 0xfe]);

/**
 * Longest name this reader will accept. `devWIFI.cpp` stops collecting the
 * uploaded image's name at `target_found.length() > 50`; the exact match it
 * performs has no length limit at all, but a 64-byte ceiling is well past any
 * real PlatformIO env name and stops a stray magic run in the code segment
 * from dragging in kilobytes.
 */
const MAX_TARGET_NAME_LENGTH = 64;

/**
 * Every ExpressLRS target name embedded in an image — the compiled-in
 * `TARGET_NAME` and any `prior_target_name` trailer, in the order they appear.
 *
 * This is the check the receiver itself performs on an upload over WiFi.
 * `WebUploadDataHandler` (`src/lib/WIFI/devWIFI.cpp`) streams the incoming
 * image past a byte-by-byte matcher for the RUNNING firmware's `target_name[]`
 * — magic, name, NUL — and `WebUploadResponseHandler` refuses to call
 * `Update.end()` unless it matched, answering `{"status": "mismatch"}` instead.
 * So an image that does not contain the string the receiver is looking for
 * cannot be flashed over Route A without a trip through `/forceupdate`.
 *
 * heliup reads the names so it can refuse a wrong image BEFORE the operator has
 * joined a WiFi network with no internet on it, and so a trailer heliup writes
 * can be checked the way the receiver will check it.
 *
 * Two details of the upstream matcher, both load bearing:
 *
 * - The terminating NUL is part of the pattern (`sizeof`, above). A name
 *   written without it never matches.
 * - The matcher is naive — `target_pos = 0` on any mismatch, with no
 *   Knuth-Morris-Pratt style fallback — which can miss a genuine occurrence
 *   for a pattern with a proper border. This pattern has none: it ends 0x00
 *   and starts 0xBE, and the magic cannot recur inside a name, so the naive
 *   scan is exact here and heliup does not have to reproduce its quirks.
 *
 * Names must be printable ASCII, and no narrower than that. A compiled-in name
 * is `re.sub("_VIA_.*", "", env['PIOENV'].upper())`
 * (`src/python/build_flags.py:15,145`), which is `[A-Z0-9_]` — but a
 * `prior_target_name` need not be: three of the 81 distinct values in
 * `ExpressLRS/targets` `targets.json` @ `8c636b3c` contain a hyphen or a space
 * (`Jumper_AION_2400_T-Pro_TX`, `Vario 2400RX`). Requiring printable bytes is
 * what keeps a coincidental `BE EF CA FE` in the code segment from being
 * reported as a target; requiring anything more would miss real names.
 */
export function findEspTargetNames(image: Uint8Array): readonly string[] {
  const names: string[] = [];
  const magic = ELRS_TARGET_NAME_MAGIC;
  for (let at = 0; at + magic.length < image.length; at++) {
    let isMagic = true;
    for (let k = 0; k < magic.length; k++) {
      if (image[at + k] !== magic[k]) {
        isMagic = false;
        break;
      }
    }
    if (!isMagic) continue;
    const start = at + magic.length;
    let end = start;
    let printable = true;
    while (end < image.length && image[end] !== 0) {
      const byte = image[end]!;
      if (byte < 0x20 || byte > 0x7e || end - start >= MAX_TARGET_NAME_LENGTH) {
        printable = false;
        break;
      }
      end++;
    }
    // No NUL before the end of the image means the receiver's matcher would
    // never complete either.
    if (!printable || end >= image.length || end === start) continue;
    names.push(new TextDecoder().decode(image.subarray(start, end)));
  }
  return names;
}
