// SPDX-License-Identifier: GPL-3.0-only

/**
 * The accelerometer "calibrated" mark, which Rotorflight 4.6 TIED TO THE BOARD.
 *
 * `acc_calibration` is four numbers: the three axis offsets and a
 * `calibrationCompleted` field. In 4.5 that field was a flag —
 * `accHasBeenCalibrated()` returned it as a bool and a calibration wrote `1`
 * (`src/main/sensors/acceleration_init.c`, release/4.5.1). In 4.6.0 it is a KEY
 * (`acceleration_init.c`, release/4.6.0):
 *
 *     accelerationRuntime.calibrationKey =
 *         (crc16_ccitt_update(0, (void *)UID_BASE, 12) % 65521) + 2;
 *     bool accHasBeenCalibrated(void) {
 *         return accZero.values.calibrationCompleted == calibrationKey;
 *     }
 *
 * — "Valid key can't be 0 or 1". And `accNeedsCalibration()` in `fc/core.c` is
 * `#if 1 // Always require ACC calibration`, so a mismatch sets
 * ARMING_DISABLED_ACC_CALIBRATION unconditionally.
 *
 * So a 4.5 dump restored onto 4.6 carries `…,1`, the CLI accepts the line (no
 * rejection, nothing for the migration rules to see), and the aircraft can
 * never arm. Every heli heliup moved from 4.5 to 4.6 came out exactly like
 * that, and the first one was found at a flying field (2026-12-19). The
 * OFFSETS are still right — same board, same sensor — only the mark is in the
 * old format, and the key exists precisely so a calibration cannot be carried
 * to a DIFFERENT board. That is what {@link rekeyAccCalibration} honours: it
 * re-marks only a dump whose `mcu_id` is this board's.
 *
 * Going back down needs nothing: 4.5 treats any non-zero value as calibrated,
 * and a key is never 0.
 */

import { satisfies } from '../version/range.js';
import { parseDumpMetadata } from './dump.js';

/** CRC-16/CCITT as Rotorflight's `crc16_calc` (poly 0x1021, MSB first, no reflection). */
function crc16Ccitt(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/**
 * The 12 UID bytes in MEMORY order, as `UID_BASE` reads them, from heliup's
 * aircraft id — three 32-bit words each written most-significant first (the
 * firmware's own `mcu_id` rendering, and the `MSP_UID` payload reversed per
 * word).
 */
export function uidMemoryBytes(stm32Uid: string): Uint8Array {
  if (!/^[0-9a-f]{24}$/i.test(stm32Uid)) {
    throw new Error(`not a 96-bit STM32 uid: "${stm32Uid}"`);
  }
  const bytes = new Uint8Array(12);
  for (let word = 0; word < 3; word++) {
    for (let index = 0; index < 4; index++) {
      const at = word * 8 + (3 - index) * 2;
      bytes[word * 4 + index] = parseInt(stm32Uid.slice(at, at + 2), 16);
    }
  }
  return bytes;
}

/**
 * The value Rotorflight 4.6+ requires in `acc_calibration`'s fourth field on
 * this board — AS AN int16, because that is what the firmware holds:
 * `int16_t calibrationKey` (`sensors/acceleration_init.h`) and an int16 field.
 * `(crc % 65521) + 2` above 32767 wraps negative there, so a board whose raw
 * key is 56456 shows `-9080` in `get acc_calibration` and in `diff all`
 * (confirmed on hardware: the CLI read the value back negative and ACC CALIB
 * cleared). Returning the raw number would make every
 * correct 4.6 dump look wrong and be rewritten on each restore.
 */
export function accCalibrationKey(stm32Uid: string): number {
  const raw = (crc16Ccitt(uidMemoryBytes(stm32Uid)) % 65521) + 2;
  return raw > 0x7fff ? raw - 0x10000 : raw;
}

/** Firmware that checks the key rather than a flag. */
export function usesAccCalibrationKey(firmwareVersion: string): boolean {
  return satisfies(firmwareVersion, '>=4.6');
}

export interface AccRekeyResult {
  readonly dump: string;
  /** Present when a line was rewritten. */
  readonly change?: { readonly from: string; readonly to: string };
  /** Why nothing was rewritten, when the dump carries a calibration that will not arm. */
  readonly notRekeyed?: string;
}

const ACC_LINE = /^(\s*set\s+acc_calibration\s*=\s*)(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*$/;

/**
 * Re-mark a dump's accelerometer calibration for the firmware it is about to be
 * restored onto. Pure: returns the dump to replay.
 *
 *  - Firmware below 4.6, or no `acc_calibration` line, or a field of `0` (never
 *    calibrated): unchanged.
 *  - The dump's `mcu_id` is not this board's, or is absent: UNCHANGED, with
 *    `notRekeyed` saying why — another board's offsets are not this board's
 *    calibration, and marking them good is the one thing the key forbids. That
 *    aircraft will need calibrating, and the caller must say so.
 *  - Otherwise the fourth field becomes this board's key.
 */
export function rekeyAccCalibration(
  dump: string,
  target: { readonly stm32Uid: string; readonly firmwareVersion: string },
): AccRekeyResult {
  if (!usesAccCalibrationKey(target.firmwareVersion)) return { dump };
  const lines = dump.split('\n');
  const index = lines.findIndex((line) => ACC_LINE.test(line.replace(/\r$/, '')));
  if (index < 0) return { dump };
  const line = lines[index]!.replace(/\r$/, '');
  const match = ACC_LINE.exec(line)!;
  const completed = Number(match[5]);
  if (completed === 0) return { dump };
  const key = accCalibrationKey(target.stm32Uid);
  if (completed === key) return { dump };

  let mcuId: string | undefined;
  try {
    mcuId = parseDumpMetadata(dump).mcuId;
  } catch {
    mcuId = undefined;
  }
  if (mcuId === undefined || mcuId.toLowerCase() !== target.stm32Uid.toLowerCase()) {
    return {
      dump,
      notRekeyed:
        mcuId === undefined
          ? 'the dump names no mcu_id, so heliup cannot tell its calibration is this board’s'
          : `the dump came off board ${mcuId}, not this one — its calibration is not this board’s`,
    };
  }

  const rewritten = `${match[1]}${match[2]},${match[3]},${match[4]},${key}`;
  const carriage = lines[index]!.endsWith('\r') ? '\r' : '';
  lines[index] = rewritten + carriage;
  return { dump: lines.join('\n'), change: { from: line.trim(), to: rewritten.trim() } };
}
