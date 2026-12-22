// SPDX-License-Identifier: GPL-3.0-only

import { MspClient } from '../msp/client.js';

/**
 * MSP_SET_PASSTHROUGH — the FC stops speaking MSP on this link and becomes a
 * transparent bridge to another device (Betaflight lineage, shared by
 * Rotorflight).
 *
 * Two shapes matter for heliup:
 * - ESC 4-way: the FC runs the BLHeli 4-way interface itself and bit-bangs
 *   the ESC signal lines. Used for AM32.
 * - Serial: the FC bridges one of its UARTs byte-for-byte. Used to reach an
 *   ELRS receiver's bootloader.
 *
 * After a successful call the link is NO LONGER MSP: detach the MspClient
 * and drive the raw transport. The FC leaves passthrough on reboot, or when
 * the 4-way interface is told to exit.
 */

export const MSP_SET_PASSTHROUGH = 245;

/** Passthrough selector values (the first payload byte). */
export const PASSTHROUGH = {
  /** Bridge the UART with this serial port identifier. */
  SERIAL_ID: 0xfd,
  /** Bridge the UART assigned this serial function (e.g. serial RX). */
  SERIAL_FUNCTION_ID: 0xfe,
  /** Run the BLHeli 4-way interface against the ESC signal lines. */
  ESC_4WAY: 0xff,
} as const;

/**
 * Serial function identifiers used with `SERIAL_FUNCTION_ID`.
 *
 * These are BIT INDEXES, not the function mask values. The firmware looks the
 * port up with `findSerialPortConfig(1 << mspPassthroughArgument)`
 * (rotorflight-firmware `src/main/msp/msp.c`, `mspFindPassthroughSerialPort`),
 * so the argument is the position of the bit in `serialPortFunction_e`
 * (`src/main/io/serial.h`):
 *
 *   FUNCTION_MSP = (1 << 0), FUNCTION_GPS = (1 << 1), … ,
 *   FUNCTION_RX_SERIAL = (1 << 6), FUNCTION_BLACKBOX = (1 << 7), … ,
 *   FUNCTION_ESC_SENSOR = (1 << 10)
 *
 * CORRECTED 2026-08-04 against that source. heliup previously carried
 * `RX_SERIAL: 1` and `ESC_SENSOR: 7`, which are the indexes of FUNCTION_GPS
 * and FUNCTION_BLACKBOX — a passthrough request that would have bridged the
 * GPS UART, or found no port at all, and looked exactly like "no receiver
 * fitted". Neither value had ever run against hardware.
 */
export const SERIAL_FUNCTION = {
  MSP: 0,
  GPS: 1,
  /** The UART the serial receiver (CRSF/ELRS) is wired to. */
  RX_SERIAL: 6,
  BLACKBOX: 7,
  ESC_SENSOR: 10,
} as const;

export class PassthroughError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PassthroughError';
  }
}

/**
 * Enter the ESC 4-way interface. Returns the number of ESC outputs the FC
 * will expose (motor count), which is the index space for later 4-way
 * device commands.
 */
export async function enterEsc4Way(client: MspClient): Promise<number> {
  const response = await client.request(
    MSP_SET_PASSTHROUGH,
    Uint8Array.of(PASSTHROUGH.ESC_4WAY, 0),
  );
  if (response.length < 1) {
    throw new PassthroughError('MSP_SET_PASSTHROUGH returned no ESC count');
  }
  const escCount = response[0]!;
  if (escCount === 0) {
    throw new PassthroughError(
      'FC reports 0 ESC outputs for 4-way passthrough — check motor outputs are configured',
    );
  }
  return escCount;
}

/**
 * Bridge the UART carrying a given serial function (default: the serial RX
 * port, i.e. the ELRS receiver). Returns the port count the FC reports.
 */
export async function enterSerialPassthrough(
  client: MspClient,
  options: { functionId?: number; portId?: number } = {},
): Promise<number> {
  const payload =
    options.portId !== undefined
      ? Uint8Array.of(PASSTHROUGH.SERIAL_ID, options.portId)
      : Uint8Array.of(PASSTHROUGH.SERIAL_FUNCTION_ID, options.functionId ?? SERIAL_FUNCTION.RX_SERIAL);
  const response = await client.request(MSP_SET_PASSTHROUGH, payload);
  if (response.length < 1) {
    throw new PassthroughError('MSP_SET_PASSTHROUGH returned no port count');
  }
  if (response[0] === 0) {
    throw new PassthroughError(
      'FC reports no matching UART — is the receiver assigned to a serial port?',
    );
  }
  return response[0]!;
}
