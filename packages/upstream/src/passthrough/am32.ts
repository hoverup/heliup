// SPDX-License-Identifier: GPL-3.0-only

import { FourWayClient } from '@heliup/core';
import type { Am32Info, Am32Settings } from '@heliup/core';
import {
  DEFAULT_AM32_EEPROM_SCHEMA,
  type Am32EepromFieldSpec,
  type Am32EepromFormat,
  type Am32EepromSchema,
} from '@heliup/manifest';
import { describeAm32Plan, planAm32Flash, type Am32FlashPlan } from './am32Plan.js';

/**
 * AM32 ESC specifics on top of the 4-way interface.
 *
 * The constants and the read sequence here were established by reading the
 * AM32 configurator (`am32-firmware/am32-configurator`, `src/mcu.ts`,
 * `src/eeprom.ts`, `src/communication/four_way.ts`) after heliup's first
 * spec-derived attempt failed on a real FC. That attempt got every one of
 * these wrong — the retry behaviour, the read command, the address, the
 * length, and where the firmware name lives — which is exactly what
 * `docs/m5-hardware-validation.md` warned would happen if the layout was
 * trusted before confirmation. That project publishes no licence, so record
 * facts from it and never copy its code. Change these only against a checked
 * source, never by inference.
 *
 * The key structural point: AM32 targets ARM MCUs with no EEPROM
 * peripheral. What it calls the "EEPROM" is a flash page, so it is read with
 * `DeviceRead`, NOT `DeviceReadEEprom` (which is for the 8-bit SiLabs/Atmel
 * parts the 4-way protocol also serves).
 */

/**
 * Settings block size — AM32's own `eeprom_t` union.
 *
 * **192, not 184.** This read `0xb8` and cited `Mcu.LAYOUT_SIZE` from the AM32
 * CONFIGURATOR, which stops at the start of `can.reserved[8]`. AM32's own
 * `Inc/eeprom.h` (fetched from `am32-firmware/AM32@main`, 2026-08-05) declares
 * the union as `uint8_t buffer[192]`, so the block is 192 bytes and the last
 * eight were being left off. Corrected after the crsf-schema session's reading
 * was checked against the header directly.
 *
 * heliup enumerates fields only to `0x2f`; everything above is real and
 * unnamed here:
 *
 *     0x30..0xaf   tune[128]      the operator's startup melody
 *     0xb0..0xb7   can            can_node, esc_index, require_arming,
 *                                 telem_rate, require_zero_throttle,
 *                                 filter_hz, debug_rate, term_enable
 *     0xb8..0xbf   can.reserved[8]
 *
 * `can_node` and `esc_index` are the ESC's IDENTITY on a CAN bus, which is why
 * anything that erases this range without restoring it is not cosmetic.
 */
export const AM32_LAYOUT_SIZE = 0xc0;
/**
 * The firmware name is NOT inside the settings block: it is a separate
 * 32-byte string immediately BELOW the eeprom offset. That is why a real
 * configurator session shows two `DeviceRead`s per ESC.
 */
export const AM32_NAME_SIZE = 32;
/** The 4-way write command carries at most one 256-byte block. */
export const AM32_WRITE_BLOCK = 256;

export interface Am32McuVariant {
  readonly name: string;
  readonly pageSize: number;
  readonly flashSize: number;
  /** Application start; the bootloader lives below it and is never erased. */
  readonly firmwareStart: number;
  /** Where the settings page lives — per MCU, NOT a global constant. */
  readonly eepromOffset: number;
}

/**
 * Keyed by the device signature `DeviceInitFlash` returns. heliup previously
 * hard-coded STM32F051's 0x7C00 for every ESC; two of the three known
 * variants put the settings page somewhere else entirely.
 */
export const AM32_MCU_VARIANTS: Readonly<Record<number, Am32McuVariant>> = {
  0x1f06: {
    name: 'STM32F051',
    pageSize: 1024,
    flashSize: 65536,
    firmwareStart: 0x1000,
    eepromOffset: 0x7c00,
  },
  0x3506: {
    name: 'ARM64K',
    pageSize: 1024,
    flashSize: 65536,
    firmwareStart: 0x1000,
    eepromOffset: 0xf800,
  },
  0x1506: {
    name: 'NXP ESC_8KB_PAGE',
    // 8 KB, per AM32's own targets.h: "Flash is 128kB, sector is 8kB, we use
    // 64kB flash" (MCXA153). This said 1024 until 2026-08-04 — the entry's own
    // NAME said 8 KB and the value disagreed with it. It matters because the
    // erase is implicit on a page-aligned write (see flashAm32), so the
    // granularity decides which flash actually gets cleared.
    pageSize: 8192,
    flashSize: 65536,
    // EEPROM_START_ADD is (0x10000 - FLASH_SECTOR_SIZE) for a 64 KB NXP part.
    eepromOffset: 0xe000,
    // FIRMWARE_RELATIVE_START is 0x4000 for MCXA153, not 0x1000.
    firmwareStart: 0x4000,
  },
};

/** What `DeviceInitFlash` answers with: the ESC's identity. */
export interface Am32DeviceInfo {
  readonly signature: number;
  /** Bootloader pin, encoded port<<4 | pin. */
  readonly bootloaderInput: number;
  readonly interfaceMode: number;
  readonly variant?: Am32McuVariant;
}

export function parseAm32DeviceInfo(payload: Uint8Array): Am32DeviceInfo | undefined {
  if (payload.length < 4) return undefined;
  const signature = ((payload[1] ?? 0) << 8) | (payload[0] ?? 0);
  const variant = AM32_MCU_VARIANTS[signature];
  return {
    signature,
    bootloaderInput: payload[2] ?? 0,
    interfaceMode: payload[3] ?? 0,
    ...(variant !== undefined ? { variant } : {}),
  };
}

/**
 * Settings-block field offsets (`EepromLayout` upstream). Only the identity
 * fields are decoded here; the tuning parameters are not heliup's business.
 *
 * heliup's first attempt read the version from bytes [2].[3] — one byte
 * early, so it reported bootloaderRevision.mainRevision as the firmware
 * version.
 */
export const AM32_EEPROM_FIELD = {
  BOOT_BYTE: 0x00,
  LAYOUT_REVISION: 0x01,
  BOOT_LOADER_REVISION: 0x02,
  MAIN_REVISION: 0x03,
  SUB_REVISION: 0x04,
} as const;

interface Am32FieldSpec {
  readonly offset: number;
  readonly size: number;
  /** Absent from settings pages written by an older layout revision. */
  readonly minLayoutRevision?: number;
  /**
   * Absent before this AM32 release even where the layout revision allows it.
   * AM32 does not bump `EEPROM_VERSION` for every field it adds: `demag_comp`
   * arrived in v2.22 inside revision 4, which v2.21 already wrote — and on a
   * v2.21 page that byte is a zeroed `reserved_eeprom_3`, so naming it would
   * report a setting that ESC does not have. Compared against the version the
   * SAME page carries (`MAIN_REVISION`.`SUB_REVISION`), which only the running
   * application stamps.
   */
  readonly minFirmware?: readonly [major: number, minor: number];
}

/**
 * The whole settings page, derived from `@heliup/manifest`'s declarative
 * `am32-eeprom.json` schema. Field names and offsets are AM32's own, from
 * `Inc/eeprom.h` (GPL-3.0), checked at tags v2.20, v2.21 and v2.22.
 *
 * heliup reads these to record and display what an ESC is configured to do;
 * it does not edit them. The 128-byte startup melody and the 16-byte CAN
 * block are deliberately absent from the numeric map — they are blobs, and
 * the raw page is kept alongside for anything that needs them.
 */
export function am32EepromLayoutFromSchema(
  schema: Am32EepromSchema = DEFAULT_AM32_EEPROM_SCHEMA,
): Readonly<Record<string, Am32FieldSpec>> {
  const layout: Record<string, Am32FieldSpec> = {};
  for (const field of schema.fields) {
    layout[field.name] = {
      offset: field.offset,
      size: field.size,
      ...(field.minLayoutRevision !== undefined
        ? { minLayoutRevision: field.minLayoutRevision }
        : {}),
      ...(field.minFirmware !== undefined ? { minFirmware: field.minFirmware } : {}),
    };
  }
  return layout;
}

export const AM32_EEPROM_LAYOUT: Readonly<Record<string, Am32FieldSpec>> =
  am32EepromLayoutFromSchema(DEFAULT_AM32_EEPROM_SCHEMA);

export type { Am32EepromFieldSpec, Am32EepromFormat, Am32EepromSchema };

const trimNumber = (value: number): string => value.toFixed(2).replace(/\.?0+$/, '');

/**
 * `main.c:619-628` — the stored value has two historical encodings, and the
 * firmware picks between them by RANGE, not by eeprom layout version:
 * config tools before 1.90 wrote 0-3, later ones write 10-42. Anything else
 * is treated as 16. The result feeds `advance = (commutation_interval *
 * temp_advance) >> 6`, which `main.c:907` documents as "0.9375 degree
 * increments".
 */
export function am32TimingAdvanceDegrees(raw: number): number {
  let steps: number;
  if (raw > 42 || (raw < 10 && raw > 3)) steps = 16;
  else if (raw < 4) steps = raw << 3;
  else steps = raw - 10;
  return steps * 0.9375;
}

/** Return the highlighted fields of an AM32 schema in display order. */
export function am32HighlightFields(
  schema: Am32EepromSchema = DEFAULT_AM32_EEPROM_SCHEMA,
): readonly Am32EepromFieldSpec[] {
  return [...schema.fields]
    .filter((field) => field.format !== undefined)
    .sort(
      (a, b) =>
        (a.highlightOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.highlightOrder ?? Number.MAX_SAFE_INTEGER),
    );
}

/**
 * Format one raw AM32 EEPROM setting byte using the declarative schema.
 *
 * Unknown fields or fields without a declared `format` return their bare
 * decimal string rather than inventing a unit.
 */
export function formatAm32Setting(
  name: string,
  raw: number,
  schema: Am32EepromSchema = DEFAULT_AM32_EEPROM_SCHEMA,
): { readonly label: string; readonly value: string } {
  const field = schema.fields.find((entry) => entry.name === name);
  const label = field?.label ?? name;
  const format = field?.format;
  if (format === undefined) {
    return { label, value: String(raw) };
  }
  let value: string;
  switch (format.kind) {
    case 'bool':
      value = raw === 0 ? 'off' : 'on';
      break;
    case 'enum': {
      const mapped = format.values[String(raw)];
      value =
        mapped !== undefined
          ? mapped
          : format.fallback !== undefined
            ? format.fallback.replaceAll('{raw}', String(raw))
            : String(raw);
      break;
    }
    case 'linear': {
      if (
        (format.min !== undefined && raw < format.min) ||
        (format.max !== undefined && raw > format.max)
      ) {
        value = format.outOfRange ?? String(raw);
      } else {
        const computed = raw * format.scale + format.offset;
        const text = format.decimals !== undefined ? computed.toFixed(format.decimals) : String(computed);
        value = format.unit === '' ? text : `${text}${format.space === false ? '' : ' '}${format.unit}`;
      }
      break;
    }
    case 'unit': {
      if (
        (format.min !== undefined && raw < format.min) ||
        (format.max !== undefined && raw > format.max)
      ) {
        value = format.outOfRange ?? String(raw);
      } else {
        value = format.unit === '' ? String(raw) : `${raw}${format.space === false ? '' : ' '}${format.unit}`;
      }
      break;
    }
    case 'am32-timing-advance':
      value = `${trimNumber(am32TimingAdvanceDegrees(raw))}°`;
      break;
    case 'am32-brake-on-zero':
      // AM32 v2.21 main.c: 1 sets comp_pwm off (coast), 2 sets it on (brake),
      // 3..9 counts (value - 2) one-second ticks then stops tracking. The
      // release notes number 1 and 2 the other way round; the code is what
      // the motor does. loadEEpromSettings() forces >9 to 0.
      value =
        raw === 1
          ? 'coast'
          : raw === 2
            ? 'brake'
            : raw >= 3 && raw <= 9
              ? `brake after ${raw - 2} s`
              : 'off';
      break;
    case 'am32-demag-comp':
      // AM32 v2.22 eeprom.h: 0 off, 1 coast only, 2/3/4 a 1/32, 1/16, 1/8
      // power cut after demag recovery; loadEEpromSettings() forces >4 to 0.
      value =
        raw === 1 ? 'coast only' : raw >= 2 && raw <= 4 ? `cut power to 1/${1 << (7 - raw)}` : 'off';
      break;
  }
  return { label, value };
}

/**
 * The decoded settings page and one ESC's reading.
 *
 * DECLARED IN `@heliup/core` and re-exported here. Both are data shapes rather
 * than transcribed protocol, and core's view models judge an ESC against a
 * baseline from them — core may not import this package, so the
 * shape lives there and the parsers stay here. Re-exported so this module's
 * public surface is unchanged.
 */
export type { Am32Info, Am32Settings } from '@heliup/core';

/**
 * Decode the settings page into named values.
 *
 * `layoutRevision` gates the fields AM32 only started writing at a later
 * revision (3, then 4): on an older page those bytes hold something else
 * entirely, so reporting them as settings would be inventing configuration
 * that is not there. `minFirmware` gates the fields that arrived WITHOUT a
 * revision bump, against the version stamped in the same page.
 */
export function parseAm32SettingsMap(
  bytes: Uint8Array,
  layoutRevision: number,
  schema: Am32EepromSchema = DEFAULT_AM32_EEPROM_SCHEMA,
): Am32Settings {
  const settings: Record<string, number> = {};
  const major = bytes[AM32_EEPROM_FIELD.MAIN_REVISION] ?? 0;
  const minor = bytes[AM32_EEPROM_FIELD.SUB_REVISION] ?? 0;
  for (const spec of schema.fields) {
    if (spec.minLayoutRevision !== undefined && layoutRevision < spec.minLayoutRevision) continue;
    if (spec.minFirmware !== undefined) {
      const [needMajor, needMinor] = spec.minFirmware;
      if (major < needMajor || (major === needMajor && minor < needMinor)) continue;
    }
    const value = bytes[spec.offset];
    if (value !== undefined) settings[spec.name] = value;
  }
  return settings;
}


/**
 * The firmware version a settings page carries, and NOTHING else.
 *
 * Split out of {@link parseAm32Settings} because a stored BACKUP has settings
 * bytes but no live `Am32DeviceInfo` to parse them against, and the one thing
 * it needs from them is the version. The bytes are authoritative in the exact
 * way that matters for a backup: only a RUNNING application stamps this page,
 * so the version here is the version of the application that was in flash when
 * the page was read — which is precisely what a backup of that application
 * should be labelled with.
 */
export function am32VersionFromSettings(bytes: Uint8Array): string | undefined {
  if (bytes.length <= AM32_EEPROM_FIELD.SUB_REVISION) return undefined;
  return `${bytes[AM32_EEPROM_FIELD.MAIN_REVISION]}.${bytes[AM32_EEPROM_FIELD.SUB_REVISION]}`;
}

export function parseAm32Settings(
  bytes: Uint8Array,
  device: Am32DeviceInfo,
  name?: string,
): Am32Info | undefined {
  if (bytes.length <= AM32_EEPROM_FIELD.SUB_REVISION) return undefined;
  const layoutRevision = bytes[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0;
  return {
    version: `${bytes[AM32_EEPROM_FIELD.MAIN_REVISION]}.${bytes[AM32_EEPROM_FIELD.SUB_REVISION]}`,
    ...(name !== undefined && name !== '' ? { name } : {}),
    settings: parseAm32SettingsMap(bytes, layoutRevision),
    raw: bytes,
    ...(device.variant !== undefined ? { mcu: device.variant.name } : {}),
    signature: device.signature,
    eepromLayout: bytes[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0,
    bootloaderRevision: bytes[AM32_EEPROM_FIELD.BOOT_LOADER_REVISION] ?? 0,
    bootloaderMarker: bytes[AM32_EEPROM_FIELD.BOOT_BYTE] === 0x01,
  };
}

/** Decode the fixed-width name block: ASCII up to the first NUL. */
export function parseAm32Name(bytes: Uint8Array): string | undefined {
  const end = bytes.indexOf(0);
  const text = String.fromCharCode(...bytes.subarray(0, end === -1 ? bytes.length : end)).trim();
  // Upstream only accepts a name that looks like one; a page of 0xFF does not.
  return /^[A-Z0-9_]+$/i.test(text) ? text : undefined;
}

export interface Am32ReadOptions {
  /**
   * Extra `DeviceInitFlash` attempts. The bit-banged bootloader handshake
   * fails intermittently in normal operation — upstream retries it, and a
   * single attempt reports a healthy ESC as absent.
   */
  readonly initRetries?: number;
  readonly readRetries?: number;
}

/** Read the AM32 identity of one ESC; assumes 4-way mode is already entered. */
export async function readAm32Info(
  client: FourWayClient,
  escIndex: number,
  options: Am32ReadOptions = {},
): Promise<Am32Info | undefined> {
  const initRetries = options.initRetries ?? 4;
  const readRetries = options.readRetries ?? 4;

  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, initRetries));
  if (device === undefined) return undefined;
  // An unknown signature means heliup does not know where this ESC keeps its
  // settings. Guessing an offset would read arbitrary flash and report it as
  // a version, so stop and say the signature instead.
  if (device.variant === undefined) {
    return {
      version: 'unknown',
      signature: device.signature,
      eepromLayout: 0,
      bootloaderRevision: 0,
      bootloaderMarker: false,
    };
  }

  const { eepromOffset } = device.variant;
  const name = parseAm32Name(
    await client.readFlash(eepromOffset - AM32_NAME_SIZE, AM32_NAME_SIZE, readRetries),
  );
  const settings = await client.readFlash(eepromOffset, AM32_LAYOUT_SIZE, readRetries);
  return parseAm32Settings(settings, device, name);
}

export interface Am32ReadProgress {
  readonly bytesRead: number;
  readonly totalBytes: number;
}

/**
 * Read the ESC's application region back out. Writes nothing.
 *
 * This is the read half of {@link verifyAm32} exercised on its own: the same
 * addressing, block size and 256-byte length-byte convention a post-flash
 * verify depends on, provable against a real ESC without erasing anything.
 * Hash the result to fingerprint what an ESC is actually running, or diff it
 * against an official AM32 build to find out whether a vendor shipped a
 * modified one.
 *
 * The region runs from the variant's application start up to its settings
 * page — the bootloader below and the settings above are not touched.
 */
export async function readAm32Firmware(
  client: FourWayClient,
  escIndex: number,
  options: { onProgress?: (progress: Am32ReadProgress) => void; readRetries?: number } = {},
): Promise<{ bytes: Uint8Array; startAddress: number }> {
  const retries = options.readRetries ?? 4;
  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, retries));
  const variant = device?.variant;
  if (variant === undefined) {
    throw new Error(
      `unknown AM32 device signature 0x${(device?.signature ?? 0).toString(16)} — cannot tell where its firmware lives`,
    );
  }
  const startAddress = variant.firmwareStart;
  const totalBytes = variant.eepromOffset - startAddress;
  const bytes = new Uint8Array(totalBytes);
  for (let offset = 0; offset < totalBytes; offset += AM32_WRITE_BLOCK) {
    const length = Math.min(AM32_WRITE_BLOCK, totalBytes - offset);
    const block = await client.readFlash(startAddress + offset, length, retries);
    bytes.set(block.subarray(0, length), offset);
    options.onProgress?.({ bytesRead: offset + length, totalBytes });
  }
  return { bytes, startAddress };
}

export interface Am32FlashProgress {
  readonly bytesWritten: number;
  readonly totalBytes: number;
}

export interface Am32FlashOptions {
  readonly startAddress?: number;
  readonly onProgress?: (progress: Am32FlashProgress) => void;
  /**
   * Retries for EVERY 4-way command in the flash, not just the handshake.
   * Defaults to 4. See `FourWayClient.writeFlash` for why a write must be
   * retried and why retrying one is safe.
   */
  readonly retries?: number;
  readonly onLog?: (message: string) => void;
  /**
   * Skip reading the settings page back after the write to prove it survived.
   * Only for tests — an operator should never want this.
   */
  readonly skipSettingsCheck?: boolean;
  /**
   * Leave the ESC in its bootloader instead of restarting it.
   *
   * The reset is what makes the ESC stop talking 4-way and start running what
   * was written, so ANYTHING that still needs the bootloader has to happen
   * first. `verifyAm32` needs it — its first act is `DeviceInitFlash`. A caller
   * that verifies afterwards must set this and reset once it is done, or the
   * verify talks to a bootloader that is no longer there and reports a
   * perfectly good flash as `D_GENERAL_ERROR`.
   */
  readonly skipReset?: boolean;
  /**
   * Log the plan. Off for a caller that has already shown it — otherwise the
   * operator reads the same six lines twice and has to work out whether that
   * means two flashes.
   */
  readonly logPlan?: boolean;
}

/** What a flash preserved, read back afterwards to prove it. */
export interface Am32FlashResult {
  readonly plan: Am32FlashPlan;
  /** The settings page as it was before the write. */
  readonly settingsBefore: Uint8Array;
  /** The same page after — identical, or the flash damaged it. */
  readonly settingsAfter?: Uint8Array;
  readonly settingsIntact: boolean;
  /**
   * The ESC was told to leave the bootloader and run what was written. False
   * means only that the reset command did not ACK — the image is already in
   * flash by then, and a power cycle does the same job.
   */
  readonly reset: boolean;
}

/**
 * Write a firmware image to one ESC.
 *
 * **The erase is implicit, not explicit.** Verified against the AM32
 * bootloader (`am32-firmware/AM32-bootloader@master`) on 2026-08-04:
 * `CMD_ERASE_FLASH` on an ARM part checks the CRC, checks the address is
 * writable, ACKs, and RETURNS — it erases nothing. The erase happens inside
 * `save_flash_nolib()` on a page-aligned write:
 *
 *     // erase page if address even divisable by 1024
 *     if ((add % page_size) == 0) { ...FLASH_CR_PER... }
 *
 * The page-erase loop below is therefore a no-op on every MCU heliup
 * supports. It is kept because it is what the protocol says and costs
 * nothing but round trips, and because the 8-bit SiLabs/Atmel parts the
 * 4-way protocol also serves DO implement it.
 *
 * That makes the write order load bearing: blocks are written in ascending
 * address order and `AM32_WRITE_BLOCK` (256) divides every page size, so each
 * implicit erase clears a page that has not been written yet. Write
 * descending, or with a block size that does not divide the page, and a page
 * erase would wipe bytes already placed.
 *
 * The bootloader will not be damaged whatever heliup asks for:
 * `checkAddressWritable()` is `address >= APPLICATION_ADDRESS`, enforced on
 * the ESC. `planAm32Flash` refuses the same thing on this side, so it takes
 * two independent failures to reach it.
 */
export async function flashAm32(
  client: FourWayClient,
  escIndex: number,
  image: Uint8Array,
  options: Am32FlashOptions = {},
): Promise<Am32FlashResult> {
  const retries = options.retries ?? 4;
  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, retries));
  const variant = device?.variant;
  if (variant === undefined) {
    throw new Error(
      `unknown AM32 device signature 0x${(device?.signature ?? 0).toString(16)} — refusing to erase without a known flash map`,
    );
  }

  // Work the whole footprint out BEFORE erasing anything. planAm32Flash
  // refuses an image that would reach the name block or settings page, which
  // the old byte-count-free loop would have erased without a word.
  const plan = planAm32Flash({
    variant,
    imageBytes: image.length,
    ...(options.startAddress !== undefined ? { startAddress: options.startAddress } : {}),
  });
  if (options.logPlan !== false) {
    for (const line of describeAm32Plan(plan, variant)) options.onLog?.(line);
  }

  // Keep a copy of the settings page. It is not in the erase range, so this is
  // evidence rather than a restore path — but "we read it before and after and
  // they match" is the difference between believing the ESC is fine and
  // knowing it.
  const settingsBefore = await client.readFlash(
    variant.eepromOffset,
    AM32_LAYOUT_SIZE,
    retries,
  );

  // NO explicit page erase. `plan.erasePages` is a PREDICTION — the footprint
  // the implicit erases will cover, used for the bound and for the plan shown
  // to the operator — not a list of commands to send.
  //
  // heliup used to send `DevicePageErase` for each of them "because it is what
  // the protocol says and costs nothing but round trips". It cost a flash. On
  // 2026-08-04 a real S2 Ultra BAD_ACKed the very first one and the update
  // aborted, having erased nothing, because on an ARM AM32 part the command
  // erases nothing (`AM32-bootloader bootloader/main.c`: check CRC, check the
  // address, `send_ACK()`, return). Sending it could only ever fail or do
  // nothing, and it did the first.
  //
  // The erase that matters happens inside `save_flash_nolib` on a page-aligned
  // write, which is why `probeEscWrite` — which sends no erase command at all —
  // erased and wrote page 0x7400 on that same hardware.
  options.onLog?.(
    `erasing implicitly: each page-aligned write clears its own page (no erase command is sent)`,
  );

  for (let offset = 0; offset < image.length; offset += AM32_WRITE_BLOCK) {
    const block = image.subarray(offset, Math.min(offset + AM32_WRITE_BLOCK, image.length));
    await client.writeFlash(plan.startAddress + offset, block, retries);
    options.onProgress?.({ bytesWritten: offset + block.length, totalBytes: image.length });
  }

  let settingsAfter: Uint8Array | undefined;
  let settingsIntact = true;
  if (options.skipSettingsCheck !== true) {
    settingsAfter = await client.readFlash(variant.eepromOffset, AM32_LAYOUT_SIZE, retries);
    settingsIntact =
      settingsAfter.length === settingsBefore.length &&
      settingsAfter.every((byte, index) => byte === settingsBefore[index]);
    options.onLog?.(
      settingsIntact
        ? 'settings page unchanged by the flash (read back and compared)'
        : 'WARNING: the settings page CHANGED across the flash — do not fly until you check motor direction and timing',
    );
  }

  // Last, because it ends the bootloader session. Not fatal: everything that
  // could damage the ESC has already happened and succeeded by this point, so
  // throwing here would report a completed flash as a failure and send an
  // operator round again for nothing.
  let reset = false;
  if (options.skipReset !== true) {
    reset = await resetAm32(client, escIndex, retries, options.onLog);
  }
  return {
    plan,
    settingsBefore,
    ...(settingsAfter !== undefined ? { settingsAfter } : {}),
    settingsIntact,
    reset,
  };
}

/**
 * Restart the ESC out of its bootloader, into whatever is now in flash.
 *
 * Returns false rather than throwing, and says so: by the time this is called
 * the image is written and read back, so a failure here is a restart that did
 * not happen, not a flash that did not work. A power cycle does the same job.
 *
 * MUST be the last thing done to the ESC — afterwards it no longer answers
 * 4-way, so a read, a verify or another write would all fail.
 */
export async function resetAm32(
  client: FourWayClient,
  escIndex: number,
  retries = 4,
  onLog?: (message: string) => void,
): Promise<boolean> {
  try {
    await client.resetDevice(escIndex, retries);
    return true;
  } catch (error) {
    onLog?.(
      'the image is written, but the ESC did not acknowledge the restart ' +
        `(${error instanceof Error ? error.message : String(error)}) — power-cycle the ` +
        'helicopter to run it',
    );
    return false;
  }
}

/**
 * Read back and compare — the ESC equivalent of the FC's post-flash verify.
 *
 * Needs the ESC to still be IN its bootloader: the first thing this does is
 * `DeviceInitFlash`. Run it before any reset, never after.
 *
 * `retries` defaults to 4 and is not decoration: this runs immediately after a
 * flash, and a single dropped read frame would report a correctly written ESC
 * as "does not match the image. Do not fly." An operator who believes that
 * flashes again, which is the one thing more dangerous than not flashing.
 */
export async function verifyAm32(
  client: FourWayClient,
  escIndex: number,
  image: Uint8Array,
  startAddress?: number,
  retries = 4,
): Promise<boolean> {
  const device = parseAm32DeviceInfo(await client.initFlash(escIndex, retries));
  const start = startAddress ?? device?.variant?.firmwareStart;
  if (start === undefined) return false;
  for (let offset = 0; offset < image.length; offset += AM32_WRITE_BLOCK) {
    const expected = image.subarray(offset, Math.min(offset + AM32_WRITE_BLOCK, image.length));
    const actual = await client.readFlash(start + offset, expected.length, retries);
    if (actual.length < expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) return false;
    }
  }
  return true;
}
