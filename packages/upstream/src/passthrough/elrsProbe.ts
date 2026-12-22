// SPDX-License-Identifier: GPL-3.0-only

/**
 * The smallest real-hardware test of the ELRS receiver flash path: get into
 * the ROM bootloader, prove the link works in BOTH directions, ask the ROM who
 * it is, and leave. Nothing is written and nothing is erased.
 *
 * This is the ELRS counterpart of `probeEscWrite`, and it exists for the same
 * reason: the receiver flash path has NEVER run on hardware, and the first
 * attempt should not be an operator's only receiver taking a whole firmware
 * image. `probeEscWrite` earned the ESC write path its first confirmation
 * because failing it cost nothing. This one is cheaper still — it cannot
 * modify the receiver's flash at all, because it never sends a command that
 * could.
 *
 * What it does, in order:
 *
 *   1. hand the receiver's UART over with the CLI's `serialpassthrough`
 *      (NOT MSP — see below)
 *   2. send `ESP_ROM_TRAINING_SEQUENCE`, settle, send `elrsBootloaderFrame()`
 *   3. read back the target name the firmware prints on its way down
 *   4. SLIP `SYNC` until the ROM answers, counting attempts
 *   5. `READ_REG` the chip-detect magic and the efuse block
 *   6. stop
 *
 * Every one of those steps is a step a real flash takes, and steps 1–4 are
 * exactly the steps that have never been proven. A flash adds `FLASH_BEGIN`,
 * `FLASH_DATA` and `FLASH_END` on top; this probe sends none of them, and
 * `elrsProbe.test.ts` asserts that by inspecting the bytes that actually went
 * out.
 *
 * TWO CONSEQUENCES THE CALLER MUST HANDLE — neither is a fault, and neither is
 * buried in a log line; both come back in the result:
 *
 * - **The receiver ends up in its ROM bootloader and needs a POWER CYCLE.**
 *   `reset_into_bootloader()` (`ExpressLRS/src/src/rx_main.cpp`) calls
 *   `ESP.rebootIntoUartDownloadMode()` on an ESP8285. UART download mode
 *   persists until the chip is reset; it does not time out back into the
 *   firmware. heliup deliberately does not send the one command that WOULD
 *   reboot it (`FLASH_END`), because that is a flash command. So the aircraft
 *   will not fly until the receiver has been powered off and on again, and
 *   `powerCycleRequired` says so whether or not the probe succeeded — heliup
 *   cannot tell "the frame was ignored" from "the frame worked and the ROM is
 *   quiet", so it assumes the receiver moved.
 * - **MSP does not come back.** Serial passthrough is a `while (1)` byte pump
 *   with no exit (`rotorflight-firmware src/main/io/serial.c`); the FC leaves
 *   it by rebooting. Same contract as `scanElrsViaCli`: `reconnectRequired` is
 *   always true and the operator must replug.
 *
 * WHY THE CLI ROUTE. Over MSP passthrough heliup can write to a CRSF receiver
 * and can never hear it — the CRSF driver owns the UART's rx callback, so the
 * ISR hands bytes to the driver instead of the buffer `serialPassthrough`
 * reads. `cliSerialPassthrough` clears that callback first. Detection proved
 * this on hardware (`docs/m5-hardware-validation.md` §3), and a probe that
 * cannot hear the ROM's SYNC answer would prove nothing at all.
 */

import {
  CliSession,
  PassthroughError,
  sleep as wait,
  type CliSessionOptions,
  type SerialTransport,
} from '@heliup/core';
import { ELRS_CRSF_BAUD, requestElrsBootloader } from './elrs.js';
import { ESP_SYNC_TIMEOUT_MS, EspLoader } from './esp.js';
import { SERIAL_PASSTHROUGH_SETTLE_MS, parseSerialRxPort } from './scan.js';

/**
 * `ESPLoader.CHIP_DETECT_MAGIC_REG_ADDR` — esptool `esptool/loader.py`, whose
 * own comment is "This ROM address has a different value on each chip model".
 * It is how esptool identifies an ESP8266/ESP32/ESP32-S2 that cannot answer
 * `GET_SECURITY_INFO`, which is every ESP8285.
 */
export const ESP_CHIP_DETECT_MAGIC_REG = 0x40001000;

/**
 * `ESP8266ROM.MAGIC_VALUE` — esptool `esptool/targets/esp8266.py`. An ESP8285
 * is an ESP8266 core with embedded flash and reports the same magic; the two
 * are told apart by efuse bits, not by this value (see
 * {@link esp8266ChipDescription}).
 */
export const ESP8266_CHIP_MAGIC = 0xfff0c101;

/**
 * The 128-bit efuse block, low word first.
 *
 * `ESP8266ROM` names three of these — `ESP_OTP_MAC0 = 0x3FF00050`,
 * `ESP_OTP_MAC1 = 0x3FF00054`, `ESP_OTP_MAC3 = 0x3FF0005C`. The fourth,
 * `0x3FF00058`, has no name upstream but is read literally in
 * `ESP8266ROM.get_efuses()`:
 *
 *     result  = self.read_reg(0x3FF0005C) << 96
 *     result |= self.read_reg(0x3FF00058) << 64
 *     result |= self.read_reg(0x3FF00054) << 32
 *     result |= self.read_reg(0x3FF00050)
 *
 * That expression is also where the bit numbering used below comes from: bit
 * N of the 128-bit value is bit (N % 32) of word (N / 32) in this array.
 */
export const ESP8266_EFUSE_REGS = [0x3ff00050, 0x3ff00054, 0x3ff00058, 0x3ff0005c] as const;

/** Bit N of the 128-bit efuse value, given the four words in register order. */
function efuseBit(words: readonly number[], bit: number): boolean {
  const word = words[bit >>> 5];
  if (word === undefined) return false;
  return ((word >>> (bit & 31)) & 1) === 1;
}

/**
 * Flash size in MB from the efuse bits, or -1.
 *
 * Transcribed from `ESP8266ROM._get_flash_size()`; the `rX_Y` comments are
 * upstream's own ("rX_Y = EFUSE_DATA_OUTX[Y]").
 */
function esp8266FlashSizeMb(efuses: readonly number[]): number {
  const r0_4 = efuseBit(efuses, 4);
  const r3_25 = efuseBit(efuses, 121);
  const r3_26 = efuseBit(efuses, 122);
  const r3_27 = efuseBit(efuses, 123);

  if (r0_4 && !r3_25) {
    if (!r3_27 && !r3_26) return 1;
    if (!r3_27 && r3_26) return 2;
  }
  if (!r0_4 && r3_25) {
    if (!r3_27 && !r3_26) return 2;
    if (!r3_27 && r3_26) return 4;
  }
  return -1;
}

/**
 * "ESP8285H08", "ESP8285N16", "ESP8285", or "ESP8266EX".
 *
 * Transcribed from `ESP8266ROM.get_chip_description()`. The ESP8285 test is
 * `efuses & ((1 << 4) | (1 << 80)) != 0` — "One or the other efuse bit is set
 * for ESP8285" — and bit 5 is the max-flash-temperature part grade.
 *
 * Worth having on an ELRS probe specifically: every constant in heliup's ELRS
 * flash path assumes an ESP8285 (`esp8266EraseSize`, the 1 MB layout, the
 * ROM's inability to read flash back). A receiver that answers "ESP8266EX", or
 * whose magic is not {@link ESP8266_CHIP_MAGIC} at all, is a different chip
 * and the flash path does not apply to it.
 */
export function esp8266ChipDescription(efuses: readonly number[]): string {
  const isEsp8285 = efuseBit(efuses, 4) || efuseBit(efuses, 80);
  if (!isEsp8285) return 'ESP8266EX';
  const maxTemp = efuseBit(efuses, 5);
  switch (esp8266FlashSizeMb(efuses)) {
    case 1:
      return maxTemp ? 'ESP8285H08' : 'ESP8285N08';
    case 2:
      return maxTemp ? 'ESP8285H16' : 'ESP8285N16';
    default:
      return 'ESP8285';
  }
}

/**
 * The base MAC, exactly as `ESP8266ROM.read_mac()` derives it.
 *
 * Note it is NOT six bytes read out of six byte-sized fields: the OUI comes
 * from `mac3` when that word is non-zero, and otherwise from a two-entry table
 * keyed on `(mac1 >> 16) & 0xFF` — 0 is Espressif's `18:FE:34`, 1 is
 * `AC:D0:74`. Upstream raises `FatalError("Unknown OUI")` for anything else;
 * this returns undefined instead, because a probe must never turn an
 * unrecognised chip into an exception that hides the rest of the reading.
 */
export function esp8266MacFromEfuses(
  mac0: number,
  mac1: number,
  mac3: number,
): Uint8Array | undefined {
  let oui: [number, number, number];
  if (mac3 !== 0) {
    oui = [(mac3 >>> 16) & 0xff, (mac3 >>> 8) & 0xff, mac3 & 0xff];
  } else if (((mac1 >>> 16) & 0xff) === 0) {
    oui = [0x18, 0xfe, 0x34];
  } else if (((mac1 >>> 16) & 0xff) === 1) {
    oui = [0xac, 0xd0, 0x74];
  } else {
    return undefined; // upstream's "Unknown OUI"
  }
  return Uint8Array.from([...oui, (mac1 >>> 8) & 0xff, mac1 & 0xff, (mac0 >>> 24) & 0xff]);
}

export function formatMac(mac: Uint8Array): string {
  return [...mac].map((byte) => byte.toString(16).padStart(2, '0')).join(':');
}

export interface ElrsProbeResult {
  /** The UART id the CLI's `serial` listing said carries the serial receiver. */
  readonly portId: string;
  /** The target the receiver printed on its way into the bootloader, if any. */
  readonly target?: string;
  /**
   * The reboot frame went out on the wire. True in every returned result: the
   * probe throws instead of returning if it never gets that far, precisely so
   * a result that exists always carries the side effect with it.
   */
  readonly bootloaderRequested: boolean;
  /** The ROM answered SYNC. */
  readonly synced: boolean;
  /** SYNC attempts made — 1 means it answered first time. */
  readonly syncAttempts: number;
  /** `CHIP_DETECT_MAGIC_REG_ADDR`, when it could be read. */
  readonly chipMagic?: number;
  /** `chipMagic === ESP8266_CHIP_MAGIC`. False means heliup's ELRS flash path does not apply. */
  readonly isEsp8266Family?: boolean;
  /** The four efuse words, low first — the raw reading, kept for the record. */
  readonly efuses?: readonly number[];
  /** "ESP8285N08" and friends; see {@link esp8266ChipDescription}. */
  readonly chipDescription?: string;
  /** Base MAC as "aa:bb:cc:dd:ee:ff", when the OUI was recognised. */
  readonly mac?: string;
  /** Why the ROM could not be read, when it could not. Not thrown — reported. */
  readonly error?: string;
  /**
   * ALWAYS TRUE. The receiver has been asked to reboot into its ROM
   * bootloader, and the ROM does not leave that mode on its own — it is
   * `ESP.rebootIntoUartDownloadMode()`, which persists until the chip is
   * reset. The probe sends no `FLASH_END`, which is the only command that
   * would bring it back, so the operator must power-cycle the receiver before
   * the aircraft can fly. This stays true even when `synced` is false: heliup
   * cannot tell a receiver that ignored the frame from one that took it and
   * then failed to answer, and the safe assumption is that it moved.
   */
  readonly powerCycleRequired: boolean;
  /**
   * ALWAYS TRUE. `serialPassthrough` is a `while (1)` byte pump with no exit
   * (`rotorflight-firmware src/main/io/serial.c`), so the FC will not speak
   * MSP on this link again until it reboots. Same contract as
   * `ElrsScanResult.reconnectRequired`; the operator must replug.
   */
  readonly reconnectRequired: boolean;
}

export interface ElrsProbeOptions {
  readonly cli?: CliSessionOptions;
  /**
   * Baud for `serialpassthrough`. Defaults to {@link ELRS_CRSF_BAUD} (420000),
   * which is what upstream uses for the WHOLE passthrough flash flow: ELRS's
   * `build_env_setup.py` sets `UPLOAD_SPEED = 420000` for every
   * `_BETAFLIGHTPASSTHROUGH` target, and `BFinitPassthrough.py` passes that
   * one number to `serialpassthrough`, to the CRSF reboot frame AND to
   * esptool.
   *
   * `ELRS_BOOTLOADER_BAUD` is the SAME number, and it is the same number for
   * that reason. It read 115200 until 2026-08-05, which was a transcription of
   * the rate `bf_passthrough_init()` opens the FC's **CLI** at — not the rate
   * anything speaks to the ESP ROM loader at. An earlier version of this
   * comment explained the 115200 away as "a directly-wired ESP"; that was wrong
   * too, since the `_UART` env in the same upstream file uses 460800.
   */
  readonly baud?: number;
  /** Quiet time after the FC hands the UART over. */
  readonly settleMs?: number;
  /** Between the training pattern and the reboot frame; upstream sleeps 200 ms. */
  readonly trainingSettleMs?: number;
  /** How long to listen for the target name the receiver prints. */
  readonly bootDelayMs?: number;
  /**
   * SYNC attempts. esptool's own connect loop is 7 syncs per reset attempt
   * across several attempts; a single failure means nothing.
   */
  readonly syncAttempts?: number;
  /** Per-attempt SYNC window; see {@link ESP_SYNC_TIMEOUT_MS}. */
  readonly syncTimeoutMs?: number;
  /** Window for the register reads, which answer immediately or not at all. */
  readonly commandTimeoutMs?: number;
  readonly onLog?: (message: string) => void;
}

/**
 * Enter the receiver's ROM bootloader and read its identity. WRITES NOTHING.
 *
 * The only ESP commands it issues are `SYNC` (0x08) and `READ_REG` (0x0a),
 * both read-only; there is no `FLASH_BEGIN`, no `FLASH_DATA`, no `FLASH_END`,
 * no `ERASE_FLASH` and no `WRITE_REG` anywhere in this file, and a test
 * asserts it against the bytes that were actually written to the transport.
 *
 * It DOES leave the receiver sitting in its ROM bootloader, needing a power
 * cycle, and it DOES end MSP on this link. Both come back in the result; see
 * {@link ElrsProbeResult.powerCycleRequired} and
 * {@link ElrsProbeResult.reconnectRequired}.
 *
 * Throws only for failures that happen BEFORE the reboot frame goes out —
 * i.e. the ones that cost the operator nothing. After that point every outcome
 * is a returned result, because "your receiver is now in its bootloader" is
 * information the caller needs more than it needs an exception.
 */
export async function probeElrsBootloader(
  transport: SerialTransport,
  options: ElrsProbeOptions = {},
): Promise<ElrsProbeResult> {
  const log = options.onLog ?? ((): void => undefined);

  // 1. Hand the UART over through the CLI. The MSP route cannot hear a CRSF
  //    receiver at all (CLAUDE.md), and a probe that cannot listen is useless.
  const portId = await enterElrsPassthroughViaCli(transport, options, log);

  await wait(options.settleMs ?? SERIAL_PASSTHROUGH_SETTLE_MS);

  // 2 + 3. Training pattern, settle, reboot frame, target readback — the same
  //        function the flash path uses, so the bytes cannot drift apart.
  const entry = await requestElrsBootloader(transport, {
    ...(options.trainingSettleMs !== undefined
      ? { trainingSettleMs: options.trainingSettleMs }
      : {}),
    ...(options.bootDelayMs !== undefined ? { bootDelayMs: options.bootDelayMs } : {}),
    onLog: log,
  });
  // From here on nothing throws: the receiver has been asked to move.
  const base = {
    portId,
    ...(entry.target !== undefined ? { target: entry.target } : {}),
    bootloaderRequested: true,
    powerCycleRequired: true,
    reconnectRequired: true,
  } as const;

  const syncTimeoutMs = options.syncTimeoutMs ?? ESP_SYNC_TIMEOUT_MS;
  const loader = new EspLoader(transport, { timeoutMs: options.commandTimeoutMs ?? 3000 });
  loader.attach();
  let syncAttempts = 0;
  try {
    // 4. SYNC until it answers. Counted rather than swallowed: "it took six
    //    tries" and "it answered first time" are different findings, and the
    //    second is the one that says the training pattern did its job.
    const maxAttempts = options.syncAttempts ?? 10;
    let synced = false;
    let lastError = '';
    while (syncAttempts < maxAttempts && !synced) {
      syncAttempts++;
      try {
        await loader.sync(1, syncTimeoutMs);
        synced = true;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (!synced) {
      log(
        `the ROM loader did not answer SYNC in ${syncAttempts} attempts (${lastError}). ` +
          'The receiver may still be in its bootloader — power-cycle it.',
      );
      return { ...base, synced: false, syncAttempts, error: lastError };
    }
    log(`ROM loader answered SYNC on attempt ${syncAttempts}`);

    // 5. Identity, read-only. Every address here is transcribed from esptool;
    //    see the constants above.
    const chipMagic = await loader.readRegister(ESP_CHIP_DETECT_MAGIC_REG);
    const isEsp8266Family = chipMagic === ESP8266_CHIP_MAGIC;
    log(
      `chip-detect magic 0x${chipMagic.toString(16).padStart(8, '0')}` +
        (isEsp8266Family
          ? ' — an ESP8266-family part, as an ELRS receiver should be'
          : ` — NOT ${'0x' + ESP8266_CHIP_MAGIC.toString(16)}; heliup's ELRS flash path assumes an ESP8285 and does not apply`),
    );

    const efuses: number[] = [];
    for (const register of ESP8266_EFUSE_REGS) efuses.push(await loader.readRegister(register));
    const chipDescription = esp8266ChipDescription(efuses);
    const mac = esp8266MacFromEfuses(efuses[0] ?? 0, efuses[1] ?? 0, efuses[3] ?? 0);
    log(
      `chip reports ${chipDescription}` +
        (mac !== undefined ? `, MAC ${formatMac(mac)}` : ', MAC OUI not recognised'),
    );
    log(
      'nothing was written and nothing was erased — but the receiver is in its ' +
        'ROM bootloader now and needs a power cycle, and the FC needs a replug.',
    );

    return {
      ...base,
      synced: true,
      syncAttempts,
      chipMagic,
      isEsp8266Family,
      efuses,
      chipDescription,
      ...(mac !== undefined ? { mac: formatMac(mac) } : {}),
    };
  } catch (error) {
    // A register read that fails after a successful sync is a real finding,
    // not a crash: the link works, the ROM is there, READ_REG did not answer.
    const message = error instanceof Error ? error.message : String(error);
    log(`the ROM loader stopped answering (${message})`);
    return { ...base, synced: true, syncAttempts, error: message };
  } finally {
    loader.detach();
  }
}

/**
 * `#` → `serial` → `serialpassthrough <id> <baud>`, the sequence
 * `ExpressLRS/src/python/BFinitPassthrough.py` performs.
 *
 * Exported because `flashElrsReceiver` needs it too. It used to hand the link
 * over with `MSP_SET_PASSTHROUGH`, which CANNOT HEAR a CRSF receiver — the
 * driver's rx callback swallows every byte before the buffer `serialPassthrough`
 * reads from ever sees it (CLAUDE.md). A flash that cannot listen cannot
 * `sync()` with the ESP ROM, so the write could never have started. The probe
 * had the right route and the flash did not, which is precisely the kind of
 * drift that having two copies produces.
 */
export async function enterElrsPassthroughViaCli(
  transport: SerialTransport,
  options: { readonly cli?: CliSessionOptions; readonly baud?: number },
  log: (message: string) => void = () => undefined,
): Promise<string> {
  const session = await CliSession.enter(transport, options.cli ?? {});
  try {
    const listing = await session.run('serial');
    const portId = parseSerialRxPort(listing);
    if (portId === undefined) {
      throw new PassthroughError(
        'no UART carries the serial-RX function — check `serial` and serialrx_provider',
      );
    }
    log(`serial RX is on ${portId}; handing it over with the CLI's serialpassthrough`);
    // No prompt ever comes back: like MSP passthrough this is a one-way pump.
    // `rxtx reset` enables replug-free DTR exit on Rotorflight builds with PR #639
    // while remaining compatible with stock Rotorflight.
    await session.sendFinalCommand(`serialpassthrough ${portId} ${options.baud ?? ELRS_CRSF_BAUD} rxtx reset`);
    return portId;
  } catch (error) {
    // Nothing has been handed over yet, so this failure is free — but only if
    // the FC is left somewhere heliup can find it again. `dispose()` alone
    // walks away with the FC sitting at a `# ` prompt and MSP silent, which
    // costs a replug for a probe that never started. `exit` reboots it back
    // into MSP instead.
    try {
      await session.exit();
    } catch {
      session.dispose();
    }
    throw error;
  }
}
