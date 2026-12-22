// SPDX-License-Identifier: GPL-3.0-only

/**
 * From an ExpressLRS RELEASE BUNDLE to the bytes one receiver needs.
 *
 * ExpressLRS publishes no per-receiver binary. CI builds every PlatformIO env
 * into one whole-fleet `firmware.zip` per commit (`.github/workflows/build.yml`
 * at 4.1.0 — `s3://expresslrs/ExpressLRS/$GITHUB_SHA/firmware.zip`), with each
 * 2.4 GHz env built twice: `firmware/FCC/<env>/` and `firmware/LBT/<env>/`. The
 * same zip carries `firmware/hardware/targets.json` and every hardware layout
 * at that commit. What distinguishes one ESP8285 receiver from another is
 * entirely the block `appendToFirmware()` puts after the firmware: product
 * name, lua name, the options JSON, and the layout with the target's overlay
 * merged in (`src/python/UnifiedConfiguration.py`, 4.1.0). This module is that
 * step, transcribed: the Configurator's `BinaryFlashingStrategy` and the web
 * flasher's `configure.js` do the same thing in the same order.
 *
 * TWO THINGS ARE REFUSED HERE RATHER THAN GUESSED, because both are the
 * difference between a receiver that answers its handset and one that does not:
 *
 *  - **The target.** It is resolved from the name the receiver itself reported
 *    over CRSF (`device_name`, which IS the last flash's `lua_name`), and only
 *    when exactly ONE receiver entry carries that name. Of the 301 named
 *    entries at 4.1.0, 15 names are shared and 14 of those differ in layout,
 *    overlay or even firmware (`GEPRC Nano RX` is both a 900 MHz and a 2.4 GHz
 *    build). Never the first match.
 *  - **The regulatory domain.** FCC and LBT are different binaries and an LBT
 *    transmitter will not link with an FCC receiver. It is the operator's to
 *    state; there is no default, because a default would ship a regulatory
 *    decision.
 *
 * Only `esp8285` targets are built here. heliup's writer is the ESP8266 ROM
 * loader over FC passthrough, flashing one file at 0x0; an ESP32 receiver needs
 * a bootloader and partition table written beside the app and is a different
 * writer.
 */

import type { ZipEntry } from '@heliup/core';
import {
  appendElrsOptions,
  carryElrsOptions,
  deriveElrsUid,
  type ElrsOptions,
} from './elrsOptions.js';

export type ElrsRegulatoryDomain = 'FCC' | 'LBT';

/** One entry of `targets.json`, as far as heliup reads it. */
export interface ElrsTargetEntry {
  readonly product_name: string;
  readonly lua_name?: string;
  readonly layout_file?: string;
  readonly overlay?: Readonly<Record<string, unknown>>;
  readonly upload_methods?: readonly string[];
  readonly platform?: string;
  readonly firmware?: string;
  readonly prior_target_name?: string;
  readonly min_version?: string;
}

export interface ElrsTargetMatch {
  /** `vendor.category.id`, e.g. `betafpv.rx_2400.nano`. */
  readonly key: string;
  readonly entry: ElrsTargetEntry;
}

export class ElrsReleaseError extends Error {
  constructor(detail: string) {
    super(`ExpressLRS release: ${detail}`);
    this.name = 'ElrsReleaseError';
  }
}

/** The bundle's own `targets.json`, which describes the release it ships in. */
export function elrsReleaseTargets(entries: readonly ZipEntry[]): unknown {
  const found = entries.filter((entry) => /(^|\/)hardware\/targets\.json$/.test(entry.name));
  if (found.length !== 1) {
    throw new ElrsReleaseError(`expected one hardware/targets.json in the bundle, found ${found.length}`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(found[0]!.data));
  } catch (error) {
    throw new ElrsReleaseError(`targets.json is not JSON (${String(error)})`);
  }
}

/**
 * Every RECEIVER entry whose `lua_name` is exactly `luaName`.
 *
 * `targets.json` is vendor → category → id → entry; receiver categories are
 * the ones named `rx_*`. Matching is exact — the CRSF name is copied verbatim
 * out of the image the last flash appended, so a fuzzy match would only ever
 * find a DIFFERENT receiver.
 */
export function elrsReceiverTargetsNamed(targets: unknown, luaName: string): ElrsTargetMatch[] {
  const matches: ElrsTargetMatch[] = [];
  if (typeof targets !== 'object' || targets === null) return matches;
  for (const [vendor, categories] of Object.entries(targets as Record<string, unknown>)) {
    if (typeof categories !== 'object' || categories === null) continue;
    for (const [category, devices] of Object.entries(categories as Record<string, unknown>)) {
      if (!category.startsWith('rx_') || typeof devices !== 'object' || devices === null) continue;
      for (const [id, entry] of Object.entries(devices as Record<string, unknown>)) {
        if (typeof entry !== 'object' || entry === null) continue;
        const candidate = entry as ElrsTargetEntry;
        if (candidate.lua_name === luaName) {
          matches.push({ key: `${vendor}.${category}.${id}`, entry: candidate });
        }
      }
    }
  }
  return matches;
}

/**
 * Every TRANSMITTER entry whose `lua_name` or `product_name` is exactly `query`.
 *
 * `targets.json` is vendor → category → id → entry; transmitter categories are
 * the ones named `tx_*` (e.g. `tx_2400`, `tx_900`). Matching is exact and
 * case-sensitive — a near match could flash the wrong radio module hardware.
 * Returns every match so the caller refuses anything other than a unique hit.
 */
export function elrsTxTargetsNamed(targets: unknown, query: string): ElrsTargetMatch[] {
  const matches: ElrsTargetMatch[] = [];
  if (typeof targets !== 'object' || targets === null || query === '') return matches;
  for (const [vendor, categories] of Object.entries(targets as Record<string, unknown>)) {
    if (typeof categories !== 'object' || categories === null) continue;
    for (const [category, devices] of Object.entries(categories as Record<string, unknown>)) {
      if (!category.startsWith('tx_') || typeof devices !== 'object' || devices === null) continue;
      for (const [id, entry] of Object.entries(devices as Record<string, unknown>)) {
        if (typeof entry !== 'object' || entry === null) continue;
        const candidate = entry as ElrsTargetEntry;
        if (candidate.lua_name === query || candidate.product_name === query) {
          matches.push({ key: `${vendor}.${category}.${id}`, entry: candidate });
        }
      }
    }
  }
  return matches;
}

const TX_SUPPORTED_PLATFORMS = new Set(['esp32', 'esp32-s3', 'esp8285']);

export interface ElrsTxImageInput {
  readonly entries: readonly ZipEntry[];
  readonly target: ElrsTargetMatch;
  readonly domain: ElrsRegulatoryDomain;
  /**
   * The binding phrase to write, or undefined to write NO `uid` — leaving the
   * TX module's stored binding untouched.
   */
  readonly phrase?: string;
  /** Fresh per flash, never copied forward — see `carryElrsOptions`. */
  readonly flashDiscriminator: number;
  /** Optional WiFi auto-on interval in seconds. */
  readonly wifiOnIntervalSeconds?: number;
}

export interface ElrsTxImage {
  readonly image: Uint8Array;
  /** The bundle entry the firmware came from, e.g. `firmware/LBT/Unified_ESP32_2400_TX/firmware.bin`. */
  readonly firmwarePath: string;
  readonly layoutPath: string;
  readonly options: ElrsOptions;
}

interface UnifiedElrsImageInput {
  readonly entries: readonly ZipEntry[];
  readonly target: ElrsTargetMatch;
  readonly domain: ElrsRegulatoryDomain;
  readonly layoutDir: 'RX' | 'TX';
  readonly phrase?: string;
  readonly flashDiscriminator: number;
  readonly wifiOnIntervalSeconds?: number;
}

interface UnifiedElrsImage {
  readonly image: Uint8Array;
  readonly firmwarePath: string;
  readonly layoutPath: string;
  readonly options: ElrsOptions;
}

function buildUnifiedElrsImage(input: UnifiedElrsImageInput): UnifiedElrsImage {
  const { entry, key } = input.target;
  if (entry.firmware === undefined || entry.layout_file === undefined) {
    throw new ElrsReleaseError(`${key} names no firmware or no layout file`);
  }
  if (input.phrase !== undefined && input.phrase === '') {
    // `deriveElrsUid('')` is a valid MD5 and would bind the device to it.
    throw new ElrsReleaseError('the binding phrase is empty');
  }

  const firmwareSuffix = `${input.domain}/${entry.firmware}/firmware.bin`;
  const firmware = single(
    input.entries,
    (name) => name.endsWith(`/${firmwareSuffix}`) || name === firmwareSuffix,
    firmwareSuffix,
  );
  const layoutSuffix = `hardware/${input.layoutDir}/${entry.layout_file}`;
  const layoutEntry = single(
    input.entries,
    (name) => name.endsWith(`/${layoutSuffix}`) || name === layoutSuffix,
    layoutSuffix,
  );

  let hardware: Record<string, unknown>;
  try {
    hardware = JSON.parse(new TextDecoder().decode(layoutEntry.data)) as Record<string, unknown>;
  } catch (error) {
    throw new ElrsReleaseError(`${layoutSuffix} is not JSON (${String(error)})`);
  }
  // `hardware.update(config['overlay'])` — a shallow merge, overlay wins —
  // then `json.JSONEncoder().encode(hardware)`, whose separators are ', ' and
  // ': '. Encoded the same way so the image is byte-identical to the
  // Configurator's; the receiver would parse either, but "identical" is a
  // claim a test can check and "equivalent" is not.
  const layout = pythonJsonEncode({ ...hardware, ...(entry.overlay ?? {}) });

  const options: ElrsOptions = {
    ...carryElrsOptions({
      ...(input.phrase !== undefined ? { uid: deriveElrsUid(input.phrase) } : {}),
      flashDiscriminator: input.flashDiscriminator,
    }),
    ...(input.wifiOnIntervalSeconds !== undefined
      ? { 'wifi-on-interval': input.wifiOnIntervalSeconds }
      : {}),
  };
  const image = appendElrsOptions({
    image: firmware.data,
    options,
    productName: entry.product_name,
    ...(entry.lua_name !== undefined ? { luaName: entry.lua_name } : {}),
    layout,
    ...(entry.prior_target_name !== undefined ? { priorTargetName: entry.prior_target_name } : {}),
  });
  return { image, firmwarePath: firmware.name, layoutPath: layoutEntry.name, options };
}

/** Build the WiFi OTA image for one transmitter module. Pure: nothing here touches a device. */
export function elrsTxImageFromRelease(input: ElrsTxImageInput): ElrsTxImage {
  const { entry, key } = input.target;
  if (entry.platform === undefined || !TX_SUPPORTED_PLATFORMS.has(entry.platform)) {
    throw new ElrsReleaseError(
      `${key} is a ${entry.platform ?? 'unknown'} transmitter; heliup builds esp32, esp32-s3, and esp8285 TX images`,
    );
  }
  return buildUnifiedElrsImage({
    entries: input.entries,
    target: input.target,
    domain: input.domain,
    layoutDir: 'TX',
    ...(input.phrase !== undefined ? { phrase: input.phrase } : {}),
    flashDiscriminator: input.flashDiscriminator,
    ...(input.wifiOnIntervalSeconds !== undefined
      ? { wifiOnIntervalSeconds: input.wifiOnIntervalSeconds }
      : {}),
  });
}

/**
 * Standard ESP32 flash partition offsets used by ExpressLRS / Arduino-ESP32 /
 * PlatformIO (`UnifiedConfiguration.py` & `esptool` write_flash layout):
 *
 *  - `0x1000`  — `bootloader.bin` (second-stage bootloader)
 *  - `0x8000`  — `partitions.bin` (partition table)
 *  - `0xe000`  — `boot_app0.bin`  (OTA data initial selector)
 *  - `0x10000` — `firmware.bin`   (configured application image + options block)
 */
export const ESP32_FLASH_OFFSETS = {
  bootloader: 0x1000,
  partitions: 0x8000,
  bootApp0: 0xe000,
  app: 0x10000,
} as const;

export interface ElrsFlashPart {
  readonly name: string;
  readonly offset: number;
  readonly data: Uint8Array;
}

export interface ElrsTxParts extends ElrsTxImage {
  /** Ordered flash segments to write via ESP ROM loader over passthrough. */
  readonly parts: readonly ElrsFlashPart[];
}

function findOptionalEntry(
  entries: readonly ZipEntry[],
  candidates: readonly string[],
): ZipEntry | undefined {
  for (const suffix of candidates) {
    const found = entries.find(
      (entry) => !entry.directory && (entry.name.endsWith(`/${suffix}`) || entry.name === suffix),
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Build the multi-part flash plan for a TX module from a pinned ExpressLRS
 * release bundle.
 *
 * For `esp32` / `esp32-s3`, emits `bootloader.bin` (`0x1000`),
 * `partitions.bin` (`0x8000`), and `boot_app0.bin` (`0xe000`) when present in
 * the bundle, followed by the configured `firmware.bin` (`0x10000`).
 * For `esp8285`, emits the single configured image at `0x0`.
 */
export function elrsTxPartsFromRelease(input: ElrsTxImageInput): ElrsTxParts {
  const built = elrsTxImageFromRelease(input);
  const { entry } = input.target;
  if (entry.platform === 'esp8285') {
    return {
      ...built,
      parts: [{ name: 'firmware.bin', offset: 0x0, data: built.image }],
    };
  }

  const envPrefix = `${input.domain}/${entry.firmware!}`;
  const parts: ElrsFlashPart[] = [];

  const bootloader = findOptionalEntry(input.entries, [
    `${envPrefix}/bootloader.bin`,
    'bootloader.bin',
  ]);
  if (bootloader !== undefined) {
    parts.push({ name: 'bootloader.bin', offset: ESP32_FLASH_OFFSETS.bootloader, data: bootloader.data });
  }

  const partitions = findOptionalEntry(input.entries, [
    `${envPrefix}/partitions.bin`,
    'partitions.bin',
  ]);
  if (partitions !== undefined) {
    parts.push({ name: 'partitions.bin', offset: ESP32_FLASH_OFFSETS.partitions, data: partitions.data });
  }

  const bootApp0 = findOptionalEntry(input.entries, [
    `${envPrefix}/boot_app0.bin`,
    'boot_app0.bin',
  ]);
  if (bootApp0 !== undefined) {
    parts.push({ name: 'boot_app0.bin', offset: ESP32_FLASH_OFFSETS.bootApp0, data: bootApp0.data });
  }

  parts.push({ name: 'firmware.bin', offset: ESP32_FLASH_OFFSETS.app, data: built.image });
  return { ...built, parts };
}

export interface ElrsReceiverImageInput {
  readonly entries: readonly ZipEntry[];
  readonly target: ElrsTargetMatch;
  readonly domain: ElrsRegulatoryDomain;
  /**
   * The binding phrase to write, or undefined to write NO `uid` — which leaves
   * the receiver's stored binding alone (`CheckUpdateFlashedUid()` returns when
   * `hasUID` is false). A phrase OVERWRITES the stored binding on the next boot;
   * see `prepareElrsImage`.
   */
  readonly phrase?: string;
  /** Fresh per flash, never copied forward — see `carryElrsOptions`. */
  readonly flashDiscriminator: number;
  /**
   * Seconds without a link before the receiver starts its own WiFi for
   * updates. ABSENT IN THE OPTIONS MEANS NEVER (`options.cpp`:
   * `doc["wifi-on-interval"] | -1`), so heliup writes the Configurator's
   * default of 60 — which keeps the WiFi recovery route open if this flash, or
   * a later one, goes wrong.
   */
  readonly wifiOnIntervalSeconds?: number;
}

export interface ElrsReceiverImage {
  readonly image: Uint8Array;
  /** The bundle entry the firmware came from, e.g. `firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin`. */
  readonly firmwarePath: string;
  readonly layoutPath: string;
  readonly options: ElrsOptions;
}

/** Build the image for one receiver. Pure: nothing here touches a device. */
export function elrsReceiverImageFromRelease(input: ElrsReceiverImageInput): ElrsReceiverImage {
  const { entry, key } = input.target;
  if (entry.platform !== 'esp8285') {
    throw new ElrsReleaseError(
      `${key} is a ${entry.platform ?? 'unknown'} receiver; heliup writes ESP8285 receivers only`,
    );
  }
  if (!(entry.upload_methods ?? []).includes('betaflight')) {
    throw new ElrsReleaseError(`${key} does not support flashing through the flight controller`);
  }
  return buildUnifiedElrsImage({
    entries: input.entries,
    target: input.target,
    domain: input.domain,
    layoutDir: 'RX',
    ...(input.phrase !== undefined ? { phrase: input.phrase } : {}),
    flashDiscriminator: input.flashDiscriminator,
    wifiOnIntervalSeconds: input.wifiOnIntervalSeconds ?? 60,
  });
}

/**
 * `json.JSONEncoder().encode(value)` with Python's defaults: `', '` and `': '`
 * separators, insertion order kept, non-ASCII escaped as `\\uXXXX`. Covers the
 * JSON a hardware layout contains (objects, arrays, strings, integers, floats,
 * booleans, null).
 */
export function pythonJsonEncode(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ElrsReleaseError('a layout holds a non-finite number');
    return Number.isInteger(value) ? String(value) : pythonFloat(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(
      /[\u007f-\uffff]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  }
  if (Array.isArray(value)) return `[${value.map(pythonJsonEncode).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${pythonJsonEncode(k)}: ${pythonJsonEncode(v)}`)
      .join(', ')}}`;
  }
  throw new ElrsReleaseError(`a layout holds a ${typeof value}`);
}

/** `repr(float)`: shortest round-trip, with Python's exponent spelling. */
function pythonFloat(value: number): string {
  const text = String(value);
  return text.includes('e') ? text.replace(/e([+-])(\d)$/, 'e$10$2') : text;
}

function single(
  entries: readonly ZipEntry[],
  matches: (name: string) => boolean,
  label: string,
): ZipEntry {
  const found = entries.filter((entry) => !entry.directory && matches(entry.name));
  if (found.length !== 1) {
    throw new ElrsReleaseError(`expected one ${label} in the bundle, found ${found.length}`);
  }
  return found[0]!;
}
