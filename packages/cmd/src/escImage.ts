// SPDX-License-Identifier: GPL-3.0-only

/**
 * The AM32 firmware file, from a path the operator typed.
 *
 * heliup vendors no hash-verified AM32 builds — `firmware-acquisition.md` — so
 * every ESC write in the product starts with the operator naming a file. The
 * browser opens a picker; this reads a path. Neither invents one.
 *
 * ## Never guess a version from a filename
 *
 * The version is not in the image bytes. AM32's 32-byte name block carries the
 * ESC's NAME, and the version lives in the settings page — which a flash
 * deliberately never writes, and which only the new firmware stamps after a
 * power cycle (`docs/m5-hardware-validation.md` §7). When a signed manifest is
 * provided, heliup hashes the raw file bytes and checks whether they match an
 * official `am32` artifact (`findManifestVersionBySha256`). Otherwise the
 * version is left undefined and reported as `'not in manifest'`.
 */

import { readFile } from 'node:fs/promises';
import {
  findManifestVersionBySha256,
  decodeFirmwareImage,
  errorMessage,
  sha256Hex,
  type ResolvedManifest,
} from '@heliup/core';
import type { EscJobImage } from '@heliup/flows';
import { CommandError, Refusal } from './exit.js';

export interface LoadedEscImage extends EscJobImage {
  readonly path: string;
  readonly sha256: string;
  /** How heliup came by the version, for a caller that has to print it. */
  readonly versionSource: 'manifest sha256 match' | 'not in manifest';
}

/**
 * Read an Intel HEX (or raw binary) image for one ESC.
 *
 * A `.bin` carries no address, so it gets none: `planAm32Flash` then works from
 * the variant's own `firmwareStart`, read off the device signature. Inventing a
 * start address for a raw file would be putting a real flash offset on a guess,
 * and the offsets differ per MCU — hard-coding STM32F051's on an NXP part
 * erases the bootloader, which means a solder station.
 */
export async function loadEscImage(
  path: string,
  escIndex: number,
  manifest?: ResolvedManifest,
): Promise<LoadedEscImage> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch (error) {
    throw new Refusal(
      `heliup could not read the ESC firmware file "${path}" ` +
        `(${error instanceof Error ? error.message : String(error)}).`,
      'Name a file that exists. Nothing has been written.',
    );
  }
  if (bytes.length === 0) {
    throw new Refusal(`"${path}" is empty.`, 'Nothing has been written.');
  }

  const sha256 = await sha256Hex(bytes);
  const version =
    manifest !== undefined ? findManifestVersionBySha256(manifest, 'am32', sha256) : undefined;
  const common = {
    escIndex,
    path,
    sha256,
    versionSource: (version !== undefined
      ? 'manifest sha256 match'
      : 'not in manifest') as LoadedEscImage['versionSource'],
    ...(version !== undefined ? { version } : {}),
  };

  // Intel HEX is text and starts with a record mark. Sniffing the CONTENT
  // rather than the extension, because an operator who renamed a file is not
  // asking heliup to write ASCII to an ESC.
  let decoded;
  try {
    decoded = decodeFirmwareImage(bytes);
  } catch (error) {
    throw new CommandError(
      `"${path}" looks like Intel HEX and heliup could not parse it: ${errorMessage(error)}`,
    );
  }
  if (decoded.format === 'hex') {
    return { ...common, image: decoded.image, startAddress: decoded.startAddress };
  }
  return { ...common, image: bytes };
}
