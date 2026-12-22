// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHAT KIND OF IMAGE IS THIS? — the library's import-time classification.
 *
 * Class detection is KNOWLEDGE, NOT A VERDICT. The sniffs below read the same
 * structures the flash paths read (never a second decode of either):
 *
 *  - an Intel HEX whose segments match AM32's two-segment shape — code plus a
 *    32-byte name block ending exactly at a known variant's `eepromOffset` —
 *    is an ESC image, and the name block NAMES its target. That shape is
 *    confirmed by the official release binary itself
 *    (`AM32_GOOSKY_3S_F421_2.20.hex` has exactly those two segments);
 *  - a Rotorflight unified image publishes its custom-defaults bounds as a
 *    pointer pair at 0x08002800, and `readCustomDefaultsRegion`
 *    (`upstream/flash/customDefaults.ts`) is the ONE reader of it — reused
 *    here, never duplicated. The pointer pair names the component positively;
 *    it says nothing about WHICH MCU, so the target key comes from the
 *    filename when it carries one and is otherwise asked;
 *  - an ELRS receiver image is a raw ESP8285 `.bin` and is positively neither
 *    of the above — there is nothing in it heliup can read a target off, so
 *    it is always the operator's answer.
 *
 * Where the bytes decide, the answer is not asked for. Where they do not, the
 * caller's `askClass` callback is the only way forward, and its absence is a
 * refusal — heliup does not guess a class it will later match flashes against.
 * The operator's answer wins over a FAILED sniff; it never wins over a
 * POSITIVE CONTRADICTION ({@link classContradiction}): an "FC image" with no
 * plausible vector table is not an FC image whoever says so.
 *
 * What classification deliberately does NOT do is validate a flash: an
 * imported ESC image is judged by `planAm32Flash` at write time against the
 * real device's variant, and an FC image goes through `applyBoardConfig`,
 * exactly as if the operator had named the file directly. A parallel check
 * here would be a second implementation of a safety rule, which is the shape
 * of bug this codebase keeps paying for.
 */

import {
  decodeFirmwareImage,
  errorMessage,
  isIntelHexBytes,
  parseIntelHex,
  sha256Hex,
  type FlatImage,
  type HexSegment,
  type LibraryClass,
} from '@heliup/core';
import {
  AM32_MCU_VARIANTS,
  AM32_NAME_SIZE,
  MCU_FLASH_BASE,
  parseAm32Name,
  readCustomDefaultsRegion,
} from '@heliup/upstream';

export class LibraryClassifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryClassifyError';
  }
}

/** How the bytes are laid out — what the contradiction rules key on. */
export type ImageLayout =
  /** Intel HEX addressed inside STM32 flash (0x08xx_xxxx). */
  | 'stm32-hex'
  /** Intel HEX addressed somewhere else. */
  | 'hex'
  /** A raw binary: no addresses, no structure heliup can read a target off. */
  | 'bin';

export interface SniffedImage {
  /** The image flattened for storage and hashing; a raw bin as given. */
  readonly flat: FlatImage;
  /** sha256 of `flat.image` — the identity the library will index. */
  readonly sha256: string;
  readonly layout: ImageLayout;
  /** Present when the sniff names a full class — see {@link classEvidence} for how strongly. */
  readonly deviceClass?: LibraryClass;
  /**
   * What the full class rests on. `bytes` is a positive identification (an
   * AM32 name block names its own target) and an answer against it is a
   * contradiction; `filename` means the target KEY came off the file's name —
   * a renameable label — so a different answer for the key merely wins, while
   * the component (byte-evidenced) still cannot be contradicted.
   */
  readonly classEvidence?: 'bytes' | 'filename';
  /**
   * The bytes positively name the COMPONENT but not the target key — a
   * unified Rotorflight image whose filename names no MCU. An answer for a
   * different component contradicts it; an answer supplying the key does not.
   */
  readonly positiveComponent?: LibraryClass['component'];
  /** What the bytes said, operator-readable, one fact per line. */
  readonly evidence: readonly string[];
  /**
   * A version named by the FILENAME, as a delimited token — stated provenance,
   * never measured. Absent when the name carries none or more than one.
   */
  readonly version?: string;
}

/**
 * A version token out of a firmware filename — `AM32_GOOSKY_3S_F421_2.20.hex`
 * → `2.20`, `rotorflight_4.6.0_STM32F405.hex` → `4.6.0`. Strict: the token
 * must be delimited, and a name carrying two different version-shaped tokens
 * names neither (guessing between them is how a 2.4GHz band marker becomes a
 * firmware version).
 */
export function versionFromImageFileName(name: string): string | undefined {
  const tokens = new Set<string>();
  for (const match of name.matchAll(/(?:^|[ _-])(\d+\.\d+(?:\.\d+)?)(?=[ _.-])/g)) {
    const token = match[1];
    if (token !== undefined) tokens.add(token);
  }
  return tokens.size === 1 ? [...tokens][0] : undefined;
}

/** The MCU target a Rotorflight filename names, e.g. `STM32F405`. */
function targetKeyFromFileName(name: string): string | undefined {
  return /(STM32[A-Z0-9]+)/i.exec(name)?.[1]?.toUpperCase();
}

/**
 * The AM32 two-segment sniff, over SEGMENTS rather than the flattened image:
 * exactly two, the second exactly the 32-byte name block, ending exactly at a
 * known variant's `eepromOffset` (in the absolute addressing the hex carries),
 * and decoding to a name `parseAm32Name` accepts. All four must hold — a
 * coincidence of any three is not an ESC image.
 */
function sniffAm32(segments: readonly HexSegment[]): { name: string; mcu: string } | undefined {
  if (segments.length !== 2) return undefined;
  const block = segments[1];
  if (block === undefined || block.data.length !== AM32_NAME_SIZE) return undefined;
  const variant = Object.values(AM32_MCU_VARIANTS).find(
    (candidate) => block.address + AM32_NAME_SIZE === MCU_FLASH_BASE + candidate.eepromOffset,
  );
  if (variant === undefined) return undefined;
  const name = parseAm32Name(block.data);
  if (name === undefined) return undefined;
  return { name, mcu: variant.name };
}

/** A plausible Cortex-M vector table: SP in SRAM, reset vector odd (Thumb) in flash. */
function hasVectorTable(flat: FlatImage): boolean {
  if (flat.image.length < 8) return false;
  const view = new DataView(flat.image.buffer, flat.image.byteOffset, flat.image.byteLength);
  const sp = view.getUint32(0, true);
  const reset = view.getUint32(4, true);
  return (
    sp >= 0x20000000 &&
    sp <= 0x30000000 &&
    (reset & 1) === 1 &&
    reset >= 0x08000000 &&
    reset < 0x09000000
  );
}

/** Read what the bytes say about themselves. Pure; refuses only unparseable input. */
export async function sniffFirmwareImage(input: {
  readonly fileName: string;
  readonly bytes: Uint8Array;
}): Promise<SniffedImage> {
  const { fileName, bytes } = input;
  if (bytes.length === 0) throw new LibraryClassifyError(`"${fileName}" is empty`);
  const version = versionFromImageFileName(fileName);
  const evidence: string[] = [];

  if (isIntelHexBytes(bytes)) {
    let segments: readonly HexSegment[];
    let flat: FlatImage;
    try {
      segments = parseIntelHex(new TextDecoder().decode(bytes));
      flat = decodeFirmwareImage(bytes);
    } catch (error) {
      throw new LibraryClassifyError(
        `"${fileName}" looks like Intel HEX and heliup could not parse it: ${errorMessage(error)}`,
      );
    }
    const layout: ImageLayout = flat.startAddress >= 0x08000000 ? 'stm32-hex' : 'hex';
    const sha256 = await sha256Hex(flat.image);
    evidence.push(
      `Intel HEX, ${segments.length} segment(s), ${flat.image.length} bytes at ` +
        `0x${flat.startAddress.toString(16)}`,
    );

    const am32 = sniffAm32(segments);
    if (am32 !== undefined) {
      evidence.push(
        `AM32 two-segment shape: 32-byte name block "${am32.name}" ends at the ${am32.mcu} ` +
          'settings page',
      );
      return {
        flat,
        sha256,
        layout,
        deviceClass: { component: 'am32', targetKey: am32.name },
        classEvidence: 'bytes',
        evidence,
        ...(version !== undefined ? { version } : {}),
      };
    }

    const region = readCustomDefaultsRegion(flat);
    if (region !== undefined) {
      evidence.push(
        'Rotorflight unified image: custom-defaults pointer pair at 0x08002800 names ' +
          `0x${region.startAddress.toString(16)}..0x${region.endAddress.toString(16)}`,
      );
      const targetKey = targetKeyFromFileName(fileName);
      if (targetKey !== undefined) {
        evidence.push(`filename names the MCU target ${targetKey}`);
        return {
          flat,
          sha256,
          layout,
          deviceClass: { component: 'rotorflight', targetKey },
          classEvidence: 'filename',
          positiveComponent: 'rotorflight',
          evidence,
          ...(version !== undefined ? { version } : {}),
        };
      }
      evidence.push('filename names no MCU target — the bytes cannot say which chip this is for');
      return {
        flat,
        sha256,
        layout,
        positiveComponent: 'rotorflight',
        evidence,
        ...(version !== undefined ? { version } : {}),
      };
    }

    evidence.push('no AM32 name block, no Rotorflight custom-defaults pointer pair');
    return { flat, sha256, layout, evidence, ...(version !== undefined ? { version } : {}) };
  }

  // A raw binary carries no addresses and no structure heliup can read a
  // target off. What CAN be read is noted as knowledge for the ask.
  const flat: FlatImage = { startAddress: 0, image: bytes };
  const sha256 = await sha256Hex(bytes);
  evidence.push(`raw binary, ${bytes.length} bytes — no addresses to read a target off`);
  if (bytes[0] === 0xe9) {
    evidence.push('starts with the ESP firmware image magic (0xE9) — consistent with an ELRS receiver build');
  }
  return { flat, sha256, layout: 'bin', evidence, ...(version !== undefined ? { version } : {}) };
}

/**
 * Does this ANSWER contradict what the bytes said? Returns the reason, or
 * undefined when the answer stands.
 *
 * The rules are deliberately few, and each is a POSITIVE contradiction — the
 * operator's word loses only to evidence, never to ignorance:
 *
 *  1. the bytes fully name a class (an AM32 name block names its target) and
 *     the answer names a different one;
 *  2. the bytes positively name the component (the custom-defaults pointer
 *     pair) and the answer names another component;
 *  3. "FC image" with no plausible Cortex-M vector table at its base;
 *  4. "ELRS receiver image" for an Intel HEX addressed in STM32 flash — an
 *     ESP8285 build is a raw binary, and STM32 addressing is not it.
 */
export function classContradiction(
  sniff: SniffedImage,
  answer: LibraryClass,
): string | undefined {
  const positive = sniff.deviceClass;
  if (
    positive !== undefined &&
    sniff.classEvidence === 'bytes' &&
    (positive.component !== answer.component || positive.targetKey !== answer.targetKey)
  ) {
    return (
      `the bytes name this image ${positive.component}/${positive.targetKey} — calling it ` +
      `${answer.component}/${answer.targetKey} contradicts what is in the file`
    );
  }
  if (sniff.positiveComponent !== undefined && answer.component !== sniff.positiveComponent) {
    return (
      `the bytes positively identify a ${sniff.positiveComponent} image — calling it ` +
      `${answer.component} contradicts what is in the file`
    );
  }
  if (answer.component === 'rotorflight' && !hasVectorTable(sniff.flat)) {
    return (
      'an FC image starts with a Cortex-M vector table (stack pointer in SRAM, Thumb reset ' +
      'vector in flash) and this file does not — it is not flight-controller firmware, ' +
      'whatever it is'
    );
  }
  if (answer.component === 'elrs' && sniff.layout === 'stm32-hex') {
    return (
      'an ELRS receiver build is a raw ESP8285 binary; this is an Intel HEX addressed in ' +
      'STM32 flash, which is not one'
    );
  }
  return undefined;
}
