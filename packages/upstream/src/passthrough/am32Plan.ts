// SPDX-License-Identifier: GPL-3.0-only

/**
 * What an AM32 flash WOULD do, worked out before anything is written.
 *
 * The reason this exists as a separate, pure step: an ESC flash is the one
 * operation in heliup with no undo and no spare part. An operator with a
 * single helicopter cannot rehearse it on something else, so the rehearsal has
 * to be arithmetic — say exactly which pages get erased and which bytes get
 * written, and refuse anything that reaches somewhere it must not.
 *
 * Two regions must survive a flash, for different reasons:
 *
 *   - BELOW `firmwareStart` is the ESC's own bootloader. Erase it and the ESC
 *     needs SWD and a solder station. `flashAm32` has always worked page by
 *     page from `firmwareStart` up, so this was already safe — it is asserted
 *     here so it stays that way. The ESC enforces it too:
 *     `checkAddressWritable()` in the AM32 bootloader is
 *     `address >= APPLICATION_ADDRESS`, so reaching the bootloader takes two
 *     independent failures.
 *   - AT `eepromOffset` is the settings page. Nothing guarded it. The
 *     application region on an STM32F051 is 27648 bytes and the official AM32
 *     image fills it exactly, so a correct flash misses the settings page by
 *     ONE BYTE — and an image a byte longer would page-erase motor direction,
 *     timing and bidirectional mode. On a helicopter's tail motor a reversed
 *     direction is a crash.
 *
 * The 32-byte name block just below `eepromOffset` is deliberately NOT
 * protected: it is part of the firmware image. `AM32_GOOSKY_3S_F421_2.20.hex`
 * has exactly two segments — the code and that block — so AM32 erases and
 * rewrites it on every flash. Guarding it here refused the official image,
 * which is how this was found.
 */

import { AM32_NAME_SIZE, AM32_WRITE_BLOCK, type Am32McuVariant } from './am32.js';

export class Am32PlanError extends Error {
  constructor(detail: string) {
    super(`AM32 flash plan: ${detail}`);
    this.name = 'Am32PlanError';
  }
}

export interface Am32FlashPlan {
  readonly startAddress: number;
  /** First address the flash must not touch: the settings page. */
  readonly protectedFrom: number;
  /** Where the image's own name block lands, when it is long enough to carry one. */
  readonly nameBlockAt: number;
  /**
   * Page addresses that get erased, in order.
   *
   * These are NOT produced by the explicit erase command — that is a no-op on
   * ARM AM32 parts. They are the pages a page-aligned WRITE will implicitly
   * erase, which is the same set because `AM32_WRITE_BLOCK` divides every
   * page size and blocks ascend.
   */
  readonly erasePages: readonly number[];
  /** Highest address the erase reaches (inclusive). */
  readonly eraseEnd: number;
  readonly imageBytes: number;
  readonly writeBlocks: number;
  /** Bytes of application region left unwritten after the image. */
  readonly slackBytes: number;
}

/**
 * Work out the erase and write footprint, refusing anything unsafe.
 *
 * Pure — no client, no I/O. That is the point: it can be shown to an operator,
 * and asserted over exhaustively in tests, without a single byte reaching an
 * ESC.
 */
export function planAm32Flash(input: {
  readonly variant: Am32McuVariant;
  readonly imageBytes: number;
  /** Override the application start; defaults to the variant's. */
  readonly startAddress?: number;
}): Am32FlashPlan {
  const { variant, imageBytes } = input;
  const startAddress = input.startAddress ?? variant.firmwareStart;
  const pageSize = variant.pageSize;

  if (imageBytes <= 0) throw new Am32PlanError('image is empty');
  if (startAddress < variant.firmwareStart) {
    throw new Am32PlanError(
      `start address 0x${startAddress.toString(16)} is below the application start ` +
        `0x${variant.firmwareStart.toString(16)} — that region is the ESC's bootloader, ` +
        'and erasing it means a solder station',
    );
  }

  // Only the settings page is off limits. The name block below it belongs to
  // the image being written.
  const protectedFrom = variant.eepromOffset;
  const available = protectedFrom - startAddress;
  if (imageBytes > available) {
    throw new Am32PlanError(
      `image is ${imageBytes} bytes but only ${available} are available between ` +
        `0x${startAddress.toString(16)} and the settings page at 0x${protectedFrom.toString(16)} — ` +
        'flashing it would erase the ESC settings (motor direction, timing, ' +
        'bidirectional mode)',
    );
  }

  const erasePages: number[] = [];
  const lastByte = startAddress + imageBytes - 1;
  for (let page = startAddress; page <= lastByte; page += pageSize) erasePages.push(page);
  const eraseEnd = (erasePages.at(-1) ?? startAddress) + pageSize - 1;

  // A page erase clears the WHOLE page, so the last one can reach past the
  // image. That is the boundary the byte-count check above cannot see.
  if (eraseEnd >= protectedFrom) {
    throw new Am32PlanError(
      `the final page erase would reach 0x${eraseEnd.toString(16)}, into the settings page ` +
        `at 0x${protectedFrom.toString(16)} — refusing`,
    );
  }

  return {
    startAddress,
    protectedFrom,
    nameBlockAt: variant.eepromOffset - AM32_NAME_SIZE,
    erasePages,
    eraseEnd,
    imageBytes,
    writeBlocks: Math.ceil(imageBytes / AM32_WRITE_BLOCK),
    slackBytes: available - imageBytes,
  };
}

/** The plan as lines an operator can read before agreeing to it. */
export function describeAm32Plan(plan: Am32FlashPlan, variant: Am32McuVariant): string[] {
  const hex = (value: number): string => `0x${value.toString(16)}`;
  return [
    `MCU ${variant.name}, application starts at ${hex(plan.startAddress)}`,
    `erase ${plan.erasePages.length} page(s) of ${variant.pageSize} bytes: ` +
      `${hex(plan.startAddress)}–${hex(plan.eraseEnd)}`,
    `write ${plan.imageBytes} bytes in ${plan.writeBlocks} block(s) of ${AM32_WRITE_BLOCK}`,
    `NOT touched: bootloader below ${hex(variant.firmwareStart)}, ` +
      `settings page at ${hex(variant.eepromOffset)}`,
    `rewritten from the image: name block at ${hex(plan.nameBlockAt)}`,
    `${plan.slackBytes} byte(s) of headroom before the settings page`,
  ];
}
