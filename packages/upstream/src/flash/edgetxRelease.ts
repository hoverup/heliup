// SPDX-License-Identifier: GPL-3.0-only

/**
 * Extract and sanity-check an EdgeTX firmware binary from an official
 * `edgetx-firmware-v*.zip` release bundle.
 *
 * Each release zip contains a `fw.json` target index:
 *   `{ targets: [displayName, prefix][] }`
 * where `prefix` ends with `'-'` (e.g. `["RadioMaster TX16S", "tx16s-"]`).
 * Stripping the trailing `'-'` gives the board flavour recorded in
 * `RADIO/radio.yml`.
 */

import { readZip } from '@heliup/core';

export const EDGETX_STM32_FLASH_BASE = 0x0800_0000;

const SRAM_MIN = 0x2000_0000;
const SRAM_MAX = 0x2006_0000;
const CCM_MIN = 0x1000_0000;
const CCM_MAX = 0x1002_0000;
const FLASH_RESET_MIN = 0x0800_0000;
const FLASH_RESET_MAX = 0x0840_0000;

export class EdgeTxFirmwareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EdgeTxFirmwareError';
  }
}

export interface EdgeTxTargetEntry {
  readonly displayName: string;
  readonly prefix: string;
  readonly flavour: string;
}

export interface EdgeTxFirmwareSegment {
  readonly address: number;
  readonly data: Uint8Array;
}

export interface EdgeTxFlashImage {
  readonly target: EdgeTxTargetEntry;
  readonly fileName: string;
  readonly format: 'bin';
  readonly segments: readonly EdgeTxFirmwareSegment[];
  readonly totalBytes: number;
}

/**
 * Parse an EdgeTX release bundle's `fw.json` index into typed target entries.
 */
export function parseEdgeTxFwIndex(bytes: Uint8Array): readonly EdgeTxTargetEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new EdgeTxFirmwareError(`EdgeTX fw.json is not valid JSON (${String(error)})`);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { targets?: unknown }).targets)
  ) {
    throw new EdgeTxFirmwareError('EdgeTX fw.json is missing a "targets" array');
  }

  const targets: EdgeTxTargetEntry[] = [];
  for (const row of (parsed as { targets: unknown[] }).targets) {
    if (
      !Array.isArray(row) ||
      row.length < 2 ||
      typeof row[0] !== 'string' ||
      typeof row[1] !== 'string'
    ) {
      continue;
    }
    const displayName = row[0].trim();
    const prefix = row[1].trim();
    if (prefix === '') continue;
    targets.push({
      displayName,
      prefix,
      flavour: prefix.replace(/-$/, ''),
    });
  }
  return targets;
}

/**
 * Validate that a `.bin` payload starts with a plausible ARM Cortex-M vector
 * table (initial stack pointer in SRAM/CCM, reset vector in STM32 internal flash).
 */
export function assertEdgeTxVectorTable(data: Uint8Array, fileName: string): void {
  if (data.byteLength < 8) {
    throw new EdgeTxFirmwareError(
      `EdgeTX firmware "${fileName}" is empty or too short (${data.byteLength} bytes)`,
    );
  }
  const view = new DataView(data.buffer, data.byteOffset, 8);
  const initialSp = view.getUint32(0, true);
  const resetVector = view.getUint32(4, true);

  const validSp =
    (initialSp >= SRAM_MIN && initialSp <= SRAM_MAX) ||
    (initialSp >= CCM_MIN && initialSp <= CCM_MAX);
  if (!validSp) {
    throw new EdgeTxFirmwareError(
      `EdgeTX firmware "${fileName}" has an invalid ARM Cortex-M stack pointer (0x${initialSp.toString(16)})`,
    );
  }

  const validReset = resetVector >= FLASH_RESET_MIN && resetVector <= FLASH_RESET_MAX;
  if (!validReset) {
    throw new EdgeTxFirmwareError(
      `EdgeTX firmware "${fileName}" has an invalid ARM Cortex-M reset vector (0x${resetVector.toString(16)})`,
    );
  }
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

/**
 * Extract the target firmware image for `boardFlavour` from an EdgeTX release
 * zip archive and validate it for STM32 DFU flashing.
 */
export async function extractEdgeTxFirmware(
  zipBytes: Uint8Array,
  boardFlavour: string,
): Promise<EdgeTxFlashImage> {
  const wanted = boardFlavour.trim().toLowerCase();
  if (wanted === '') {
    throw new EdgeTxFirmwareError('Cannot extract EdgeTX firmware without a board flavour');
  }

  const entries = await readZip(zipBytes);
  const fwIndexEntry = entries.find(
    (entry) => !entry.directory && baseName(entry.name).toLowerCase() === 'fw.json',
  );
  if (fwIndexEntry === undefined) {
    throw new EdgeTxFirmwareError('EdgeTX release bundle is missing fw.json');
  }

  const targets = parseEdgeTxFwIndex(fwIndexEntry.data);
  const target =
    targets.find((t) => t.flavour.toLowerCase() === wanted) ??
    targets.find((t) => t.prefix.toLowerCase() === wanted);
  if (target === undefined) {
    throw new EdgeTxFirmwareError(
      `Board "${boardFlavour}" was not found in this EdgeTX release bundle`,
    );
  }

  const prefixLower = target.prefix.toLowerCase();
  const candidates = entries.filter((entry) => {
    if (entry.directory) return false;
    if (entry.name.startsWith('__MACOSX/')) return false;
    const name = baseName(entry.name).toLowerCase();
    return name.startsWith(prefixLower) && (name.endsWith('.bin') || name.endsWith('.uf2'));
  });

  if (candidates.length === 0) {
    throw new EdgeTxFirmwareError(
      `No firmware image matching "${target.prefix}*" was found for ${target.displayName}`,
    );
  }

  const binMatches = candidates.filter((entry) => entry.name.toLowerCase().endsWith('.bin'));
  const uf2Matches = candidates.filter((entry) => entry.name.toLowerCase().endsWith('.uf2'));

  if (binMatches.length === 0 && uf2Matches.length > 0) {
    throw new EdgeTxFirmwareError(
      `UF2 firmware flashing for ${target.displayName} (${target.flavour}) is not supported over STM32 DFU yet. Use EdgeTX Buddy or copy the .uf2 file in UF2 bootloader mode.`,
    );
  }

  if (binMatches.length !== 1) {
    throw new EdgeTxFirmwareError(
      `Expected one .bin image for ${target.displayName} (${target.prefix}*), found ${binMatches.length}`,
    );
  }

  const chosen = binMatches[0]!;
  const fileName = baseName(chosen.name);
  assertEdgeTxVectorTable(chosen.data, fileName);

  return {
    target,
    fileName,
    format: 'bin',
    segments: [{ address: EDGETX_STM32_FLASH_BASE, data: chosen.data }],
    totalBytes: chosen.data.byteLength,
  };
}
