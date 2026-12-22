// SPDX-License-Identifier: GPL-3.0-only

/**
 * The smallest real-hardware test of the ESC write path: one page, chosen
 * because it holds nothing.
 *
 * A full flash is 27 erases and 108 writes across the whole application
 * region, and until it has run once on real hardware nobody knows whether the
 * bit-banged link, the implicit erase and the read-back behave as the model
 * says. That is a lot of exposure for a first attempt on an operator's only
 * helicopter.
 *
 * But the official AM32 image does not fill its region. It programs 22120 of
 * 27648 bytes, leaving a single gap between the end of the code and the
 * 32-byte name block — on a Goosky S2 Ultra that gap is 5528 bytes, and it
 * reads 0xFF. A page inside it contains no firmware, so writing to it cannot
 * break anything, and neither can failing to.
 *
 * So:
 *
 *   1. find a page in the application region that is ENTIRELY 0xFF
 *   2. write a recognisable pattern to it — which page-erases it first
 *   3. read it back and check the pattern arrived
 *   4. write 0xFF over it — which page-erases it again
 *   5. read it back and check it is blank, exactly as found
 *
 * That exercises the link, `DeviceInitFlash`, the implicit page erase, the
 * write, and the read-back — everything a real flash does except repeating it
 * across pages — and leaves the ESC byte-identical either way.
 *
 * It deliberately REFUSES rather than picking a page with anything in it. The
 * whole value is that a failure costs nothing.
 */

import { FourWayClient } from '@heliup/core';
import {
  AM32_WRITE_BLOCK,
  parseAm32DeviceInfo,
  type Am32McuVariant,
} from './am32.js';

export class Am32ProbeError extends Error {
  constructor(detail: string) {
    super(`ESC write probe: ${detail}`);
    this.name = 'Am32ProbeError';
  }
}

export interface Am32ProbeResult {
  readonly variant: Am32McuVariant;
  /** The blank page that was used. */
  readonly pageAddress: number;
  readonly pageSize: number;
  /** How many blank pages were available to choose from. */
  readonly blankPagesFound: number;
  /** The pattern read back matched what was written. */
  readonly wroteAndVerified: boolean;
  /** The page was returned to all-0xFF afterwards. */
  readonly restoredBlank: boolean;
}

export interface Am32ProbeInput {
  readonly client: FourWayClient;
  readonly escIndex: number;
  readonly onLog?: (message: string) => void;
  readonly readRetries?: number;
  /**
   * Use this page instead of searching. Still refused unless it is blank,
   * page-aligned and inside the application region.
   */
  readonly pageAddress?: number;
}

const isBlank = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0xff);

/** Read one whole page, in the 256-byte blocks the 4-way protocol carries. */
async function readPage(
  client: FourWayClient,
  address: number,
  pageSize: number,
  retries: number,
): Promise<Uint8Array> {
  const page = new Uint8Array(pageSize);
  for (let offset = 0; offset < pageSize; offset += AM32_WRITE_BLOCK) {
    const length = Math.min(AM32_WRITE_BLOCK, pageSize - offset);
    const block = await client.readFlash(address + offset, length, retries);
    if (block.length < length) {
      throw new Am32ProbeError(`short read at 0x${(address + offset).toString(16)}`);
    }
    page.set(block.subarray(0, length), offset);
  }
  return page;
}

/**
 * Find every page in the application region that is entirely erased.
 *
 * Read-only. Worth running on its own before the probe: it says whether there
 * is anywhere safe to test at all.
 */
export async function findBlankEscPages(
  client: FourWayClient,
  escIndex: number,
  options: { readRetries?: number; onLog?: (message: string) => void } = {},
): Promise<{ variant: Am32McuVariant; pages: number[] }> {
  const retries = options.readRetries ?? 4;
  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, retries));
  const variant = device?.variant;
  if (variant === undefined) {
    throw new Am32ProbeError(
      `unknown AM32 device signature 0x${(device?.signature ?? 0).toString(16)}`,
    );
  }
  const pages: number[] = [];
  for (
    let page = variant.firmwareStart;
    page + variant.pageSize <= variant.eepromOffset;
    page += variant.pageSize
  ) {
    if (isBlank(await readPage(client, page, variant.pageSize, retries))) pages.push(page);
  }
  options.onLog?.(
    `${pages.length} blank page(s) in 0x${variant.firmwareStart.toString(16)}..0x${variant.eepromOffset.toString(16)}`,
  );
  return { variant, pages };
}

/**
 * Erase and write ONE blank page, then put it back the way it was.
 *
 * Never touches a page with anything in it, and never a page outside the
 * application region.
 */
export async function probeEscWrite(input: Am32ProbeInput): Promise<Am32ProbeResult> {
  const { client, escIndex } = input;
  const log = input.onLog ?? ((): void => undefined);
  const retries = input.readRetries ?? 4;

  const { variant, pages } = await findBlankEscPages(client, escIndex, {
    readRetries: retries,
    onLog: log,
  });

  let pageAddress: number;
  if (input.pageAddress !== undefined) {
    pageAddress = input.pageAddress;
    if (!pages.includes(pageAddress)) {
      throw new Am32ProbeError(
        `0x${pageAddress.toString(16)} is not a blank page in the application region — ` +
          'refusing. The point of this test is that failing it costs nothing.',
      );
    }
  } else {
    // The LAST blank page: furthest from the code, and closest to the settings
    // page, so a page-size assumption that is wrong shows up here first.
    const chosen = pages.at(-1);
    if (chosen === undefined) {
      throw new Am32ProbeError(
        'no blank page in the application region — this ESC has no space that can be ' +
          'written to without consequence, so there is nothing safe to test on',
      );
    }
    pageAddress = chosen;
  }
  log(`using blank page 0x${pageAddress.toString(16)} (${variant.pageSize} bytes)`);

  // 2. Write a pattern. The page-aligned first block erases the page.
  const pattern = new Uint8Array(variant.pageSize);
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 7 + 0x5a) & 0xff;
  for (let offset = 0; offset < pattern.length; offset += AM32_WRITE_BLOCK) {
    await client.writeFlash(
      pageAddress + offset,
      pattern.subarray(offset, offset + AM32_WRITE_BLOCK),
      retries,
    );
  }
  const readBack = await readPage(client, pageAddress, variant.pageSize, retries);
  const wroteAndVerified = readBack.every((byte, i) => byte === pattern[i]);
  log(
    wroteAndVerified
      ? 'pattern written and read back correctly'
      : 'WARNING: the pattern did not read back — the write path does not work as modelled',
  );

  // 4. Put it back. A page-aligned write erases the page again, so writing one
  //    block of 0xFF is enough to return the whole page to blank.
  await client.writeFlash(pageAddress, new Uint8Array(AM32_WRITE_BLOCK).fill(0xff), retries);
  const afterwards = await readPage(client, pageAddress, variant.pageSize, retries);
  const restoredBlank = isBlank(afterwards);
  log(
    restoredBlank
      ? 'page returned to blank — the ESC is exactly as it was found'
      : 'WARNING: the page did not return to blank; it is not as it was found',
  );

  return {
    variant,
    pageAddress,
    pageSize: variant.pageSize,
    blankPagesFound: pages.length,
    wroteAndVerified,
    restoredBlank,
  };
}
