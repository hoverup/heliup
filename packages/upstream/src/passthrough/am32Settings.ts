// SPDX-License-Identifier: GPL-3.0-only

/**
 * Writing an AM32 ESC's settings page back — the only write heliup performs
 * that changes how a motor behaves rather than what code runs.
 *
 * heliup could already READ this page and store it in a backup, and had no way
 * to put it back. A backup nothing can restore is a promise the product does
 * not keep.
 *
 * **THE UNIT OF THIS WRITE IS A PAGE, NOT A SETTINGS BLOCK, AND THAT IS THE
 * WHOLE DESIGN.** `save_flash_nolib` erases when `(add % page_size) == 0`
 * (see CLAUDE.md), and every variant's `eepromOffset` is page-aligned by
 * construction — 0x7C00 on an STM32F051 with a 1 KiB page, 0xE000 on the NXP
 * part with an 8 KiB one. So the moment a write lands on `eepromOffset` the
 * ENTIRE page is erased, all 1024 or 8192 bytes of it, and only what is
 * written afterwards survives.
 *
 * `AM32_LAYOUT_SIZE` is 0xC0 — 192 bytes, AM32's own `eeprom_t` union. Writing
 * just those would erase a whole page and rewrite a sixth of a KiB of it,
 * leaving the rest 0xFF. That may well be what the ESC's own settings save
 * does, but "probably nothing lives there" is not a basis for a write to the
 * page that holds motor direction and timing. So this module refuses anything that is not exactly one page, and
 * `readAm32SettingsPage` reads a whole one. Writing back a full page makes the
 * implicit erase harmless by construction: every byte it clears is a byte the
 * very next blocks rewrite.
 *
 * Everything else here is refusal. A settings page is what stands between a
 * helicopter's tail motor and a crash, so this writes only bytes that came off
 * an ESC of the same MCU with the same settings layout, and it proves what it
 * wrote by reading it back.
 */

import {
  AM32_EEPROM_FIELD,
  AM32_LAYOUT_SIZE,
  AM32_WRITE_BLOCK,
  type Am32DeviceInfo,
  type Am32McuVariant,
} from './am32.js';
import { type FourWayClient } from '@heliup/core';

export class Am32SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Am32SettingsError';
  }
}

/**
 * Read the WHOLE settings page, which is what a restore needs to put back.
 *
 * Not `AM32_LAYOUT_SIZE` bytes: see the module comment. A backup taken at the
 * settings-block size cannot be restored safely, because writing it back would
 * erase a page and fill a fraction of it.
 */
export async function readAm32SettingsPage(
  client: FourWayClient,
  variant: Am32McuVariant,
  retries = 0,
): Promise<Uint8Array> {
  // Chunked because a 4-way length byte cannot express more than 256 (0 means
  // 256), so a single `readFlash` for a 1024-byte page silently returns a
  // quarter of it — which is exactly what the first draft of this did, and
  // what would have made a restore verify against the wrong 256 bytes.
  const page = new Uint8Array(variant.pageSize);
  for (let at = 0; at < variant.pageSize; at += AM32_WRITE_BLOCK) {
    const length = Math.min(AM32_WRITE_BLOCK, variant.pageSize - at);
    const block = await client.readFlash(variant.eepromOffset + at, length, retries);
    page.set(block.subarray(0, length), at);
  }
  return page;
}

export interface RestoreAm32SettingsInput {
  readonly client: FourWayClient;
  /** The ESC's own report, from `DeviceInitFlash`. Must match the backup. */
  readonly device: Am32DeviceInfo;
  readonly variant: Am32McuVariant;
  /** Exactly one page, as `readAm32SettingsPage` returns. */
  readonly page: Uint8Array;
  readonly retries?: number;
  readonly onLog?: (message: string) => void;
}

export interface Am32SettingsRestoreResult {
  readonly bytesWritten: number;
  /** Read back after the write and compared byte for byte. */
  readonly verified: boolean;
  readonly layoutRevision: number;
}

/**
 * Check a page is safe to write before any of it is.
 *
 * Exported because the app must be able to say "this backup cannot be
 * restored" in a list, without opening a link to an ESC to find out.
 */
export function checkAm32SettingsPage(
  page: Uint8Array,
  variant: Am32McuVariant,
): string | undefined {
  if (page.length !== variant.pageSize) {
    return (
      `this backup holds ${page.length} bytes and ${variant.name}'s settings page is ` +
      `${variant.pageSize}. Writing it would erase the whole page and rewrite only part of it, ` +
      'so heliup will not write it at all.'
    );
  }
  if (page.length <= AM32_EEPROM_FIELD.SUB_REVISION) {
    return 'this backup is too short to contain an AM32 settings block';
  }
  // A page of 0xFF is an erased page, not settings. Restoring it would leave
  // an ESC with no configuration at all, which AM32 fills with defaults that
  // are not this helicopter's.
  const block = page.subarray(0, AM32_LAYOUT_SIZE);
  if (block.every((byte) => byte === 0xff)) {
    return 'this backup is a blank page — it was taken from an ESC with no settings written';
  }
  return undefined;
}

/**
 * Put a settings page back, byte for byte.
 *
 * Deliberately does NOT reset the ESC afterwards. The reset is what makes an
 * ESC leave its bootloader, and anything after it that opens with
 * `DeviceInitFlash` fails — heliup once shipped reset-before-verify and
 * reported a correct flash as a failure (`docs/m5-hardware-validation.md` §5b).
 * The caller resets when it has finished with the device.
 */
export async function restoreAm32Settings(
  input: RestoreAm32SettingsInput,
): Promise<Am32SettingsRestoreResult> {
  const { client, device, variant, page } = input;
  const retries = input.retries ?? 4;
  const log = input.onLog ?? ((): void => undefined);

  // The MCU the ESC reports must be the MCU the backup came from. Settings
  // offsets and the page size are per-MCU (an NXP part's page is 8 KiB against
  // an STM32F051's 1 KiB), so writing one part's page to another is writing
  // motor timing to an address that means something else.
  if (device.variant?.name !== variant.name) {
    throw new Am32SettingsError(
      `this ESC reports ${device.variant?.name ?? `signature 0x${device.signature.toString(16)}`} ` +
        `and the backup is for ${variant.name} — settings offsets differ per MCU, so heliup ` +
        'will not write it',
    );
  }
  const refusal = checkAm32SettingsPage(page, variant);
  if (refusal !== undefined) throw new Am32SettingsError(refusal);

  // The address must be page-aligned or the implicit erase lands somewhere
  // this function has not reasoned about. True for every known variant; a new
  // entry that broke it would be caught here rather than on silicon.
  if (variant.eepromOffset % variant.pageSize !== 0) {
    throw new Am32SettingsError(
      `${variant.name}'s settings page at 0x${variant.eepromOffset.toString(16)} is not aligned ` +
        `to its ${variant.pageSize}-byte page — refusing to guess where the erase would land`,
    );
  }

  const layoutRevision = page[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0;
  log(
    `restoring ${page.length} bytes to ${variant.name} settings page at ` +
      `0x${variant.eepromOffset.toString(16)} (layout revision ${layoutRevision})`,
  );

  // Ascending, and the FIRST block is the page-aligned one — so the implicit
  // erase happens once, before anything that matters is written, and every
  // byte it cleared is rewritten by the blocks that follow. Never reorder this
  // loop: a later page-aligned write would erase what the earlier ones put
  // down. (`AM32_WRITE_BLOCK` divides every known page size.)
  let written = 0;
  for (let at = 0; at < page.length; at += AM32_WRITE_BLOCK) {
    const chunk = page.subarray(at, Math.min(at + AM32_WRITE_BLOCK, page.length));
    await client.writeFlash(variant.eepromOffset + at, chunk, retries);
    written += chunk.length;
  }

  // Prove it. `save_flash_nolib`'s own memcmp compares against the buffer it
  // was handed, so it cannot catch a byte that never arrived correctly — only
  // an independent read can.
  const readBack = await readAm32SettingsPage(client, variant, retries);
  const verified = readBack.length === page.length && readBack.every((b, i) => b === page[i]);
  if (!verified) {
    throw new Am32SettingsError(
      'the settings page read back different from what was written — the ESC may now hold a ' +
        'partial configuration. Do NOT fly it; restore again over a fresh link.',
    );
  }
  log('settings page verified by an independent read');
  return { bytesWritten: written, verified, layoutRevision };
}
