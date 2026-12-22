// SPDX-License-Identifier: GPL-3.0-only

/**
 * EdgeTX USB VCP serial passthrough for internal ExpressLRS TX modules
 * (e.g. RadioMaster TX16S / TX15 internal ESP32 / ESP32-S3 modules).
 *
 * Transcribed from ExpressLRS `src/python/ETXinitPassthrough.py`:
 *
 *  1. Over the handset's USB VCP serial port (EdgeTX CLI), switch the port
 *     into internal-module passthrough:
 *       - Normal run mode (for CRSF `DEVICE_PING` / `DEVICE_INFO` scan):
 *           `set pulses 0`
 *           `set rfmod 0 power on`
 *           `serialpassthrough rfmod 0 <baud>`
 *       - Bootloader mode (for ESP32 ROM flashing, matching `ETXinitPassthrough.py`):
 *           `set pulses 0`
 *           `set rfmod 0 power off` (wait 500ms)
 *           `set rfmod 0 bootpin 1` (wait 100ms)
 *           `set rfmod 0 power on`  (wait 100ms)
 *           `set rfmod 0 bootpin 0`
 *           `serialpassthrough rfmod 0 <baud>`
 *  2. Once bridged, talk CRSF (`DEVICE_PING` / `DEVICE_INFO`) to read the
 *     module's running name and version.
 *  3. To flash, sync via SLIP and write each flash region (`bootloader.bin` at
 *     `0x1000`, `partitions.bin` at `0x8000`, `boot_app0.bin` at `0xe000`,
 *     `firmware.bin` at `0x10000`).
 *
 * Leaving EdgeTX passthrough requires rebooting or exiting USB serial on the
 * handset, just like Rotorflight CLI passthrough.
 */

import { errorMessage, sleep, type SerialTransport } from '@heliup/core';
import {
  EdgeTxCliSession,
  afterEdgeTxEcho,
} from '../radio/edgetxCliSession.js';
import type { ElrsFlashPart } from '../flash/elrsRelease.js';
import {
  CRSF_ADDRESS,
  formatCrsfSoftwareVersion,
  isElrsDeviceInfo,
  pingElrsDevice,
  type CrsfDeviceInfo,
} from './crsf.js';
import { ElrsWriteError, requestElrsBootloader } from './elrs.js';
import {
  ESP_CMD,
  ESP_FLASH_WRITE_SIZE,
  ESP_SYNC_TIMEOUT_MS,
  EspLoader,
  espChecksum,
} from './esp.js';

export const EDGETX_CLI_BAUD = 115_200;
export const EDGETX_PASSTHROUGH_BAUD = 400_000;
export const EDGETX_PASSTHROUGH_SETTLE_MS = 200;
export const HELIUP_RADIO_MARKER_DIR = 'HELIUP';
export const HELIUP_RADIO_MARKER_PATTERN = /^(radio-[0-9a-f]+)$/i;

/**
 * Extract a heliup radio ID marker (`radio-<hex>`) from EdgeTX CLI `ls /HELIUP`
 * output. Only whole lines matching `HELIUP_RADIO_MARKER_PATTERN` qualify.
 */
export function parseHeliupRadioMarker(output: string): string | undefined {
  for (const rawLine of output.split(/[\r\n]+/)) {
    const trimmed = rawLine.trim();
    const match = HELIUP_RADIO_MARKER_PATTERN.exec(trimmed);
    if (match !== null) return match[1]!.toLowerCase();
  }
  return undefined;
}

export interface EdgeTxPassthroughOptions {
  /** Target baud rate for `serialpassthrough rfmod 0 <baud>` (default `400000`). */
  readonly baud?: number;
  /** Delay between CLI lines in ms (default `50`). */
  readonly lineDelayMs?: number;
  /** Optional log callback. */
  readonly onLog?: (message: string) => void;
}

export interface EdgeTxProbeOptions {
  /** Timeout waiting for EdgeTX CLI output in ms (default `800`). */
  readonly timeoutMs?: number;
  /** Optional log callback. */
  readonly onLog?: (message: string) => void;
}

/**
 * Probe whether a serial port is an EdgeTX handset CLI by sending
 * `help serialpassthrough\n` and checking for EdgeTX CLI output
 * (`serialpassthrough` or the `> ` prompt).
 */
export async function probeEdgeTxCli(
  transport: SerialTransport,
  options: EdgeTxProbeOptions = {},
): Promise<boolean> {
  const session = new EdgeTxCliSession(transport, {
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  });
  return session.runProbe<boolean>('help serialpassthrough', {
    timeoutMs: options.timeoutMs ?? 800,
    logLabel: 'EdgeTX CLI probe> help serialpassthrough',
    onOutput: (output) =>
      output.includes('serialpassthrough') || output.includes('> ')
        ? { done: true, value: true }
        : { done: false },
    onTimeout: () => false,
    onError: () => false,
  });
}

/**
 * Ask EdgeTX's USB Serial CLI whether `reboot dfu` is supported and, if so,
 * trigger the reboot into STM32 DFU mode.
 *
 * Returns `true` when `reboot dfu` was sent, or `false` cleanly (never throws)
 * when the running EdgeTX build (such as 2.12.x) does not support `dfu` or the
 * link does not respond in time so the caller can fall back to power-off DFU.
 */
export async function rebootEdgeTxToDfu(
  transport: SerialTransport,
  options: EdgeTxProbeOptions = {},
): Promise<boolean> {
  const log = options.onLog ?? ((): void => undefined);
  const session = new EdgeTxCliSession(transport, { onLog: log });
  const supported = await session.runProbe('help reboot', {
    timeoutMs: options.timeoutMs ?? 500,
    logLabel: 'EdgeTX CLI> help reboot',
    onOutput: (output) => {
      if (/\bdfu\b/i.test(output)) return { done: true, value: true };
      if (afterEdgeTxEcho(output).includes('> ')) return { done: true, value: false };
      return { done: false };
    },
    onTimeout: (output) => /\bdfu\b/i.test(output),
    onError: () => false,
  });

  if (!supported) {
    log('EdgeTX CLI does not advertise reboot dfu — manual DFU mode required');
    return false;
  }

  try {
    log('EdgeTX CLI> reboot dfu');
    await session.writeLine('reboot dfu');
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the `/HELIUP/<radio-id>` marker filename over an EdgeTX CLI link by
 * sending `ls /HELIUP\n`. Returns the matched radio ID (e.g. `radio-a1b2c3d4`)
 * or `undefined` when absent, when the directory does not exist, or on timeout.
 */
export async function readEdgeTxRadioMarker(
  transport: SerialTransport,
  options: EdgeTxProbeOptions = {},
): Promise<string | undefined> {
  const log = options.onLog ?? ((): void => undefined);
  const session = new EdgeTxCliSession(transport, { onLog: log });
  return session.runProbe(`ls /${HELIUP_RADIO_MARKER_DIR}`, {
    timeoutMs: options.timeoutMs ?? 500,
    logLabel: `EdgeTX CLI> ls /${HELIUP_RADIO_MARKER_DIR}`,
    onOutput: (output) => {
      const completeEnd = Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r'));
      if (completeEnd >= 0) {
        const found = parseHeliupRadioMarker(output.slice(0, completeEnd));
        if (found !== undefined) {
          log(`EdgeTX CLI< radio marker ${found}`);
          return { done: true, value: found };
        }
      }
      if (output.includes('Invalid directory')) {
        return { done: true, value: undefined };
      }
      if (afterEdgeTxEcho(output).includes('> ')) {
        const found = parseHeliupRadioMarker(output);
        if (found !== undefined) log(`EdgeTX CLI< radio marker ${found}`);
        return { done: true, value: found };
      }
      return { done: false };
    },
    onTimeout: (output) => {
      const found = parseHeliupRadioMarker(output);
      if (found !== undefined) log(`EdgeTX CLI< radio marker ${found}`);
      return found;
    },
    onError: () => undefined,
  });
}

/**
 * Put an EdgeTX handset's USB VCP port into serial passthrough to its internal
 * RF module (`rfmod 0`) in normal run mode (powered on) for CRSF `DEVICE_INFO`.
 */
export async function enterEdgeTxPassthrough(
  transport: SerialTransport,
  options: EdgeTxPassthroughOptions = {},
): Promise<void> {
  const baud = options.baud ?? EDGETX_PASSTHROUGH_BAUD;
  const log = options.onLog ?? ((): void => undefined);
  const session = new EdgeTxCliSession(transport, { onLog: log });
  const reply = await session.runSequence(
    ['set pulses 0', 'set rfmod 0 power on', `serialpassthrough rfmod 0 ${baud}`],
    { ...(options.lineDelayMs !== undefined ? { lineDelayMs: options.lineDelayMs } : {}) },
  );
  const trimmed = reply.replace(/\r/g, '').trim();
  if (trimmed !== '') {
    for (const line of trimmed.split('\n')) {
      const clean = line.trim();
      if (clean !== '') log(`EdgeTX CLI< ${clean}`);
    }
  }
}

export interface ElrsTxScanResult {
  readonly info: CrsfDeviceInfo | undefined;
  readonly isElrs: boolean;
  readonly version: string | undefined;
}

/**
 * Ping an internal ELRS TX module over an already-bridged EdgeTX passthrough
 * link and decode its `DEVICE_INFO`.
 */
export async function readElrsTxOverPassthrough(
  transport: SerialTransport,
  options: {
    readonly timeoutMs?: number;
    readonly attempts?: number;
    readonly onLog?: (message: string) => void;
  } = {},
): Promise<ElrsTxScanResult> {
  const log = options.onLog ?? ((): void => undefined);
  const attempts = options.attempts ?? 5;
  const timeoutMs = options.timeoutMs ?? 800;

  let rxBytes = 0;
  const tap = transport.onData((chunk) => {
    rxBytes += chunk.length;
  });
  let info: CrsfDeviceInfo | undefined;
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        info = await pingElrsDevice(transport, {
          syncByte: CRSF_ADDRESS.CRSF_TRANSMITTER,
          destination: CRSF_ADDRESS.CRSF_TRANSMITTER,
          origin: CRSF_ADDRESS.RADIO_TRANSMITTER,
          timeoutMs,
        });
        break;
      } catch {
        log(`TX CRSF ping attempt ${attempt}/${attempts} timed out (${rxBytes} rx bytes so far)`);
      }
    }
  } finally {
    tap();
  }

  if (info === undefined) {
    return { info: undefined, isElrs: false, version: undefined };
  }
  const isElrs = isElrsDeviceInfo(info);
  const version =
    info.softwareVersion !== 0 ? formatCrsfSoftwareVersion(info.softwareVersion) : undefined;
  return { info, isElrs, version };
}

/**
 * Enter EdgeTX USB passthrough, settle, and read the internal TX module's CRSF
 * `DEVICE_INFO`.
 */
export async function scanElrsTxOverPassthrough(
  transport: SerialTransport,
  options: EdgeTxPassthroughOptions & {
    readonly settleMs?: number;
    readonly pingTimeoutMs?: number;
    readonly pingAttempts?: number;
  } = {},
): Promise<ElrsTxScanResult> {
  await enterEdgeTxPassthrough(transport, options);
  const settleMs = options.settleMs ?? EDGETX_PASSTHROUGH_SETTLE_MS;
  if (settleMs > 0) await sleep(settleMs);
  return readElrsTxOverPassthrough(transport, {
    ...(options.pingTimeoutMs !== undefined ? { timeoutMs: options.pingTimeoutMs } : {}),
    ...(options.pingAttempts !== undefined ? { attempts: options.pingAttempts } : {}),
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  });
}

/**
 * Ask the internal ExpressLRS TX module to reboot into its ESP32 ROM UART
 * download mode over the bridged CRSF link.
 */
export async function enterElrsTxBootloader(
  transport: SerialTransport,
  options: { readonly onLog?: (message: string) => void } = {},
): Promise<void> {
  const log = options.onLog ?? ((): void => undefined);
  log('requesting TX module bootloader over CRSF');
  await requestElrsBootloader(transport);
}

export interface FlashEsp32PartsOptions {
  readonly syncAttempts?: number;
  readonly syncTimeoutMs?: number;
  readonly flashTimeoutMs?: number;
  readonly blockSize?: number;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (written: number, total: number) => void;
}

export interface FlashEsp32PartsOutcome {
  readonly partsWritten: number;
  readonly bytesWritten: number;
  readonly ran: boolean;
}

/**
 * Write one or more flash segments (`{ offset, data }`) to an ESP32/ESP32-S3
 * (or single-part ESP8285) ROM loader over an already-bridged serial link.
 *
 * Uses `rom: false` on ESP32 so `FLASH_BEGIN` sends the true region size rather
 * than the ESP8266 ROM erase-bug adjustment, and avoids sending `FLASH_END`
 * between segments. Throws `ElrsWriteError` with `erased: false` if the loader
 * never synced or failed before the first `FLASH_BEGIN`, and `erased: true`
 * once any erase/write has started.
 */
export async function flashEsp32Parts(
  transport: SerialTransport,
  parts: readonly ElrsFlashPart[],
  options: FlashEsp32PartsOptions = {},
): Promise<FlashEsp32PartsOutcome> {
  if (parts.length === 0) {
    throw new ElrsWriteError('no flash parts to write', false);
  }
  const log = options.onLog ?? ((): void => undefined);
  const blockSize = options.blockSize ?? ESP_FLASH_WRITE_SIZE;
  const totalBytes = parts.reduce((sum, part) => sum + part.data.byteLength, 0);

  // Use raw size in FLASH_BEGIN (`rom: false`) — ESP32 ROM does not have the
  // ESP8266 erase-size bug.
  const loader = new EspLoader(transport, {
    rom: false,
    ...(options.flashTimeoutMs !== undefined ? { flashTimeoutMs: options.flashTimeoutMs } : {}),
  });
  loader.attach();

  let erased = false;
  let overallWritten = 0;

  try {
    try {
      await loader.sync(
        options.syncAttempts ?? 7,
        options.syncTimeoutMs ?? ESP_SYNC_TIMEOUT_MS,
      );
    } catch (error) {
      throw new ElrsWriteError(`ROM loader sync failed (${errorMessage(error)})`, false);
    }

    for (const part of parts) {
      log(
        `writing ${part.name} (${part.data.byteLength} bytes) at 0x${part.offset.toString(16)}`,
      );
      try {
        await loader.flashBegin(part.data.byteLength, part.offset, blockSize);
        erased = true;
      } catch (error) {
        throw new ElrsWriteError(
          `FLASH_BEGIN failed for ${part.name} at 0x${part.offset.toString(16)} (${errorMessage(error)})`,
          erased,
        );
      }

      try {
        for (let seq = 0, localWritten = 0; localWritten < part.data.byteLength; seq++) {
          const chunk = part.data.subarray(
            localWritten,
            Math.min(localWritten + blockSize, part.data.byteLength),
          );
          const block =
            chunk.byteLength === blockSize
              ? chunk
              : (() => {
                  const padded = new Uint8Array(blockSize).fill(0xff);
                  padded.set(chunk);
                  return padded;
                })();
          await loader.flashData(block, seq);
          localWritten += chunk.byteLength;
          overallWritten += chunk.byteLength;
          options.onProgress?.(overallWritten, totalBytes);
        }
      } catch (error) {
        throw new ElrsWriteError(`FLASH_DATA failed for ${part.name} (${errorMessage(error)})`, true);
      }
    }

    let ran = false;
    try {
      await loader.flashEnd(true);
      ran = true;
    } catch {
      // All segments were acknowledged; a failed final reboot is not a partial image.
      log('note: ROM loader did not acknowledge reboot; power-cycle the radio to start the new firmware');
    }

    return {
      partsWritten: parts.length,
      bytesWritten: overallWritten,
      ran,
    };
  } finally {
    loader.detach();
  }
}

// Keep unused-import lint happy if needed in future protocol extensions
void ESP_CMD;
void espChecksum;
