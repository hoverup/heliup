// SPDX-License-Identifier: GPL-3.0-only

/**
 * Reading what is on the ESCs and the receiver, without writing anything.
 *
 * Detection is the half of ESC support that carries no risk: `initFlash`,
 * `setMode` and `readEeprom` only read. Nothing is erased, nothing is
 * written, and an ESC that answers nothing is reported as unreadable rather
 * than aborting the sweep — a four-output FC with one ESC wired is normal.
 *
 * It is also the cheapest way to test the M5 assumptions that are still only
 * spec-derived (see `docs/m5-hardware-validation.md`): if the AM32 EEPROM
 * layout is wrong, a scan says so in seconds with props off, instead of a
 * flash finding out the expensive way.
 *
 * MSP_SET_PASSTHROUGH ends MSP on this link, so the caller's transport is
 * raw for the duration and the interface is ALWAYS left with `exit` — even
 * when a read throws.
 */

import {
  CliSession,
  FourWayClient,
  LOW_CELL_VOLTAGE,
  MSP,
  MspClient,
  PassthroughError,
  SERIAL_FUNCTION,
  cellVoltage,
  enterEsc4Way,
  faultDetail,
  faultSummary,
  parseBatteryState,
  sleep as wait,
  type BatteryState,
  type CliSessionOptions,
  type FourWayClientOptions,
  type MspClientOptions,
  type SerialTransport,
} from '@heliup/core';
import { ELRS_CRSF_BAUD } from './elrs.js';
import { AM32_MCU_VARIANTS, readAm32Info, type Am32Info } from './am32.js';
import { readAm32SettingsPage } from './am32Settings.js';
import {
  CRSF_ADDRESS,
  CRSF_FRAMETYPE,
  CrsfParser,
  formatCrsfSoftwareVersion,
  isElrsDeviceInfo,
  pingElrsDevice,
  type CrsfDeviceInfo,
  type CrsfPingOptions,
} from './crsf.js';

export interface EscScanEntry {
  /** 0-based index within the motor count the FC reported. */
  readonly index: number;
  /** Present when the ESC answered with a parseable AM32 EEPROM page. */
  readonly info?: Am32Info;
  /**
   * Full flash settings page (`variant.pageSize` bytes) when
   * `includeSettingsPage` was requested and the MCU variant is known.
   * Required for safe settings restore (`restoreAm32Settings` refuses the
   * 192-byte `info.raw` block because writing at `eepromOffset` erases the
   * whole page).
   */
  readonly settingsPage?: Uint8Array;
  /** Present when this ESC could not be read (not wired, not AM32, no power). */
  readonly error?: string;
}

export interface EscScanResult {
  /** Motor outputs the FC exposes — the index space for the sweep. */
  readonly escCount: number;
  /** The FC's own 4-way interface name, e.g. "m4wFCIntf". */
  readonly interfaceName?: string;
  readonly interfaceVersion?: string;
  readonly escs: readonly EscScanEntry[];
  /** Pack state read before passthrough, while MSP still worked. */
  readonly battery?: BatteryState;
  /**
   * Whether the 4-way interface was left cleanly. False means the FC may
   * still be in passthrough: it leaves on reboot, so reconnect before
   * trusting the link.
   */
  readonly exited: boolean;
}

/**
 * Quiet time between entering passthrough and the first device command.
 *
 * Empirically derived, not from any spec: the AM32 configurator hard-codes
 * `await delay(2000)` after `MSP_SET_PASSTHROUGH` before it touches the
 * 4-way interface. Entering passthrough calls `motorDisable()` on the FC, and
 * the ESCs need time to notice their signal line has gone quiet before they
 * will answer the bootloader handshake. Without it, the interface commands
 * succeed and every `DeviceInitFlash` fails with D_GENERAL_ERROR — which is
 * exactly what heliup saw on hardware.
 */
export const PASSTHROUGH_SETTLE_MS = 2000;

export interface EscScanOptions {
  readonly msp?: MspClientOptions;
  readonly fourWay?: FourWayClientOptions;
  readonly onLog?: (message: string) => void;
  /** Override the ESC settle window; see {@link PASSTHROUGH_SETTLE_MS}. */
  readonly settleMs?: number;
  /**
   * Also read each ESC's full flash settings page (`variant.pageSize` bytes)
   * within the same 4-way session so the capture can be restored safely.
   */
  readonly includeSettingsPage?: boolean;
}

/**
 * Enter the ESC 4-way interface, read every ESC's AM32 identity, and leave.
 * Read-only. The transport is left open and back under the FC's control; the
 * caller should re-detect over MSP to confirm the link recovered.
 */
export async function scanEscs(
  transport: SerialTransport,
  options: EscScanOptions = {},
): Promise<EscScanResult> {
  const log = options.onLog ?? ((): void => undefined);
  const msp = new MspClient(transport, options.msp);
  await msp.open();
  let escCount: number;
  let battery: BatteryState | undefined;
  try {
    // Read the pack BEFORE passthrough, while MSP still works: ESC work needs
    // a flight battery connected and a bench session can run long enough to
    // drag one down. This is the last chance to look.
    try {
      battery = parseBatteryState(await msp.request(MSP.BATTERY_STATE));
      // ALWAYS say what came back, including a zero-cell answer.
      //
      // This used to log only when `cellCount > 0`, so on an aircraft whose FC
      // reports BATTERY_NOT_PRESENT — every Goosky S2 Ultra, which senses vbat
      // through ESC telemetry rather than a divider — the scan took a reading
      // and said NOTHING about it. That silence is why a broken ESC battery
      // gate took three bench attempts to pin down: there was no way to tell
      // "no reading was taken" from "a reading was taken and it says no pack",
      // and those need completely different fixes. A scan that samples the
      // pack must report what it sampled.
      if (battery === undefined) {
        log('battery: the FC answered MSP_BATTERY_STATE with a payload heliup could not parse');
      } else if (battery.cellCount === 0) {
        log(
          `battery: reading TAKEN and stored, but the FC reports NO PACK PRESENT ` +
            `(0 cells, ${battery.voltage.toFixed(2)}V). An ESC write will ask you to ` +
            'confirm the pack rather than refuse — heliup cannot measure it.',
        );
      } else {
        const perCell = cellVoltage(battery);
        log(
          `battery: ${battery.voltage.toFixed(2)}V over ${battery.cellCount}S` +
            (perCell !== undefined ? ` (${perCell.toFixed(2)}V/cell)` : '') +
            (battery.drawn > 0 ? `, ${battery.drawn}mAh drawn` : ''),
        );
        if (perCell !== undefined && perCell < LOW_CELL_VOLTAGE) {
          log(
            `WARNING: ${perCell.toFixed(2)}V/cell is below ${LOW_CELL_VOLTAGE}V — charge before any ESC write`,
          );
        }
      }
    } catch {
      // Not every FC answers MSP_BATTERY_STATE; a scan is read-only, so a
      // missing reading is worth noting but never worth refusing over.
      log('battery state unavailable (FC did not answer MSP_BATTERY_STATE)');
    }
    escCount = await enterEsc4Way(msp);
  } finally {
    // Whatever happened, MSP is over on this link the moment the FC accepted
    // the command — never leave a client parsing 4-way bytes as MSP frames.
    msp.detach();
  }
  log(`FC exposes ${escCount} motor output(s); entering the 4-way interface`);

  // Motor outputs have just been disabled; give the ESCs time to notice
  // before asking them to drop into their bootloaders.
  const settleMs = options.settleMs ?? PASSTHROUGH_SETTLE_MS;
  if (settleMs > 0) {
    log(`waiting ${settleMs}ms for the ESCs to settle`);
    await wait(settleMs);
  }

  const client = new FourWayClient(transport, options.fourWay);
  client.attach();
  const escs: EscScanEntry[] = [];
  let interfaceName: string | undefined;
  let interfaceVersion: string | undefined;
  let exited = false;
  try {
    await client.testAlive();
    interfaceName = await client.interfaceName();
    interfaceVersion = await client.interfaceVersion();
    log(`4-way interface: ${interfaceName} v${interfaceVersion}`);

    const scannedIndices: number[] = [];
    for (let index = 0; index < escCount; index++) {
      try {
        const info = await readAm32Info(client, index);
        scannedIndices.push(index);
        if (info === undefined) {
          escs.push({ index, error: 'EEPROM page too short to identify' });
          log(`ESC ${index}: unreadable EEPROM page`);
        } else {
          let settingsPage: Uint8Array | undefined;
          if (options.includeSettingsPage === true) {
            const variant = AM32_MCU_VARIANTS[info.signature];
            if (variant !== undefined) {
              settingsPage = await readAm32SettingsPage(client, variant, 4);
            } else {
              log(
                `ESC ${index}: unknown signature 0x${info.signature.toString(16)} — full settings page not read`,
              );
            }
          }
          escs.push({
            index,
            info,
            ...(settingsPage !== undefined ? { settingsPage } : {}),
          });
          log(`ESC ${index}: ${info.name} ${info.version}`);
        }
      } catch (error) {
        // One dead output must not cost the readings from the others.
        //
        // THE FAULT IS STORED SHORT AND LOGGED IN FULL, which is the whole of
        // `view/fault.ts`. `error.message` carries the remediation — "POWER THE
        // HANDSET OFF and try again" — which is advice about THIS OPERATION and
        // not a fact about the ESC; stored on the reading it became the device's
        // `summary`, and `nowText` printed it where a version belongs, on two
        // rows in two columns, ellipsised mid-word.
        const message = faultDetail(error);
        const short = faultSummary(error);
        escs.push({ index, ...(short !== undefined ? { error: short } : {}) });
        log(`ESC ${index}: no answer (${message})`);
      }
    }

    // Exit each scanned ESC's bootloader back into application firmware once
    // the read sweep is complete so ESC telemetry resumes cleanly when the
    // 4-way interface closes (otherwise an ESC can stay parked in bootloader
    // until a flight-battery replug).
    for (const index of scannedIndices) {
      try {
        await client.resetDevice(index, 2);
      } catch (resetError) {
        const detail = resetError instanceof Error ? resetError.message : String(resetError);
        log(`ESC ${index}: did not acknowledge bootloader exit (${detail})`);
      }
    }
  } finally {
    try {
      await client.exit();
      exited = true;
      log('left the 4-way interface');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`WARNING: could not leave the 4-way interface (${message}) — reconnect the FC`);
    }
    client.detach();
  }

  return {
    escCount,
    ...(battery !== undefined ? { battery } : {}),
    ...(interfaceName !== undefined ? { interfaceName } : {}),
    ...(interfaceVersion !== undefined ? { interfaceVersion } : {}),
    escs,
    exited,
  };
}

/**
 * The single AM32 version to record for the aircraft, plus whether the ESCs
 * disagree. Mixed versions across a set of ESCs is a real fleet condition and
 * the operator should be told rather than have one of them silently win.
 */
export function summariseEscVersions(result: EscScanResult): {
  version?: string;
  mixed: boolean;
  readCount: number;
} {
  const versions = result.escs
    .map((esc) => esc.info?.version)
    .filter((version): version is string => version !== undefined);
  const distinct = [...new Set(versions)];
  return {
    ...(distinct[0] !== undefined ? { version: distinct[0] } : {}),
    mixed: distinct.length > 1,
    readCount: versions.length,
  };
}

/**
 * Settle time between the FC accepting serial passthrough and the first CRSF
 * byte.
 *
 * Weaker provenance than {@link PASSTHROUGH_SETTLE_MS}: the ELRS tooling waits
 * `time.sleep(.2)` after asking for passthrough before it closes the port
 * (`ExpressLRS src/python/BFinitPassthrough.py`, `bf_passthrough_init`), but
 * that is the CLI route, not the MSP one. UNVALIDATED for `MSP_SET_PASSTHROUGH`
 * — the ping retries exist so that getting it wrong costs a second, not a
 * failed detection.
 */
export const SERIAL_PASSTHROUGH_SETTLE_MS = 200;

/**
 * How long to listen before pinging. A receiver at any ELRS packet rate sends
 * far more than one frame in this window, so silence here is conclusive.
 */
export const SERIAL_LISTEN_MS = 600;

export interface ElrsScanResult {
  /** Present when the receiver answered DEVICE_PING with DEVICE_INFO. */
  readonly info?: CrsfDeviceInfo;
  /** `softwareVersion` rendered as "3.5.6"; only meaningful for ELRS devices. */
  readonly version?: string;
  /** True when the serial number is 'ELRS' — i.e. genuinely ExpressLRS. */
  readonly isElrs?: boolean;
  /** Which CRSF address answered (0xEC for a receiver). */
  readonly deviceAddress?: number;
  /** Why the receiver could not be read, when it could not. */
  readonly error?: string;
  /**
   * CRSF frame types heard during the listen window, before any ping. A
   * non-empty list means the receiver is alive and talking regardless of
   * whether it answered.
   */
  readonly heardTypes?: readonly number[];
  /** UARTs the FC reported for the requested passthrough selector. */
  readonly portCount: number;
  /**
   * CRSF frames seen on the link, DEVICE_INFO included. A non-zero count with
   * no `info` is the useful middle case: the wire works and the receiver is
   * talking, it just did not answer the ping.
   */
  readonly frameCount: number;
  /**
   * Always true. Unlike the 4-way interface, MSP serial passthrough has no
   * exit: `serialPassthrough` (rotorflight-firmware `src/main/io/serial.c`)
   * is a `while (1)` byte pump, so the FC cannot speak MSP again on this link
   * until it reboots. The caller must reconnect — never present a scan as
   * having handed the link back.
   */
  readonly reconnectRequired: boolean;
}

export interface ElrsScanOptions {
  readonly msp?: MspClientOptions;
  readonly crsf?: CrsfPingOptions;
  /** Serial function whose UART carries the receiver. */
  readonly functionId?: number;
  /** Explicit port id, when the function lookup is not wanted. */
  readonly portId?: number;
  readonly onLog?: (message: string) => void;
  /** Override the settle window; see {@link SERIAL_PASSTHROUGH_SETTLE_MS}. */
  readonly settleMs?: number;
  /**
   * Quiet listen before pinging. A linked ELRS receiver sends RC and link
   * statistics continuously, so hearing nothing at all is a different fault
   * from hearing traffic that ignores the ping — and worth telling apart
   * before blaming the ping.
   */
  readonly listenMs?: number;
}

/**
 * Read the receiver over a link the CLI's `serialpassthrough` has ALREADY
 * handed over — the second half of {@link scanElrsViaCli}, exported so a
 * receiver FLASH can read what it is about to write to in the same session,
 * rather than costing the operator a second replug for a second passthrough.
 *
 * Listen, ping, and report. The transport must already be raw, with the FC
 * bridging the receiver UART.
 */
export async function readElrsOverRawLink(
  transport: SerialTransport,
  options: ElrsScanOptions = {},
): Promise<ElrsScanResult> {
  return pingOverRawLink(transport, options, options.onLog ?? ((): void => undefined), 1);
}

async function pingOverRawLink(
  transport: SerialTransport,
  options: ElrsScanOptions,
  log: (message: string) => void,
  portCount: number,
): Promise<ElrsScanResult> {
  // Listen before asking. A receiver that says nothing at all is silent for
  // a reason heliup can name (no link and dropped into WiFi mode, unpowered,
  // or bridged to the wrong UART); one that chatters but ignores the ping is
  // an addressing problem. The two deserve different advice.
  const heard = new Set<number>();
  const listenMs = options.listenMs ?? SERIAL_LISTEN_MS;
  if (listenMs > 0) {
    const listener = new CrsfParser();
    const stop = transport.onData((chunk) => {
      for (const frame of listener.push(chunk)) heard.add(frame.type);
    });
    await wait(listenMs);
    stop();
    log(
      heard.size > 0
        ? `receiver is talking: ${[...heard].map((t) => `0x${t.toString(16)}`).join(', ')}`
        : `nothing heard in ${listenMs}ms — the receiver is silent, not merely unresponsive`,
    );
  }

  let frameCount = 0;
  let deviceAddress: number | undefined;
  const ping: CrsfPingOptions = {
    ...options.crsf,
    onFrame: (frame) => {
      frameCount++;
      if (frame.type === CRSF_FRAMETYPE.DEVICE_INFO) deviceAddress = frame.origin;
      options.crsf?.onFrame?.(frame);
    },
  };

  try {
    const info = await pingElrsDevice(transport, ping);
    const version = formatCrsfSoftwareVersion(info.softwareVersion);
    const isElrs = isElrsDeviceInfo(info);
    log(
      `receiver: ${info.displayName} ${version}` +
        (isElrs ? '' : ' (serial number is not "ELRS" — not an ExpressLRS device?)'),
    );
    return {
      info,
      version,
      isElrs,
      deviceAddress: deviceAddress ?? options.crsf?.destination ?? CRSF_ADDRESS.CRSF_RECEIVER,
      portCount,
      frameCount,
      heardTypes: [...heard],
      reconnectRequired: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A receiver that says nothing is a normal outcome, not an exception: it
    // may be unpowered, on another UART, or behind a half-duplex link. Report
    // it with the frame count, which says whether the wire works at all.
    log(
      frameCount > 0
        ? `no DEVICE_INFO, but ${frameCount} CRSF frame(s) arrived — the link works (${message})`
        : `nothing on the link at all (${message})`,
    );
    if (heard.size === 0) {
      log(
        'the wire carried nothing at all. An ELRS receiver drops into WiFi ' +
          'mode after a spell with no link and stops speaking CRSF entirely — ' +
          'switch the handset on, power-cycle the FC, and scan again.',
      );
    }
    // SHORT ON THE READING, FULL IN THE LOG — see the ESC sweep above and
    // `core view/fault.ts`. This one is stored on `RxReading.error` and reaches
    // the receiver's row the same way.
    const short = faultSummary(error);
    return {
      ...(short !== undefined ? { error: short } : {}),
      portCount,
      frameCount,
      heardTypes: [...heard],
      reconnectRequired: true,
    };
  }
}

/**
 * Find the UART carrying the serial receiver in `serial` CLI output.
 *
 * The line is `serial <id> <functionMask> <msp> <gps> <telemetry> <blackbox>`
 * and the second field is a BITMASK — unlike the MSP passthrough argument,
 * which is a bit INDEX. So RX_SERIAL is 1<<6 = 64 here. ExpressLRS's own
 * `BFinitPassthrough.py` matches identically: `int(group(2)) & 64 == 64`.
 */
export function parseSerialRxPort(serialOutput: string): string | undefined {
  for (const raw of serialOutput.split(/\r?\n/)) {
    const match = /^serial\s+((?:UART)?\d+)\s+(\d+)\s/.exec(raw.trim());
    if (match && (Number(match[2]) & (1 << SERIAL_FUNCTION.RX_SERIAL)) !== 0) return match[1];
  }
  return undefined;
}

/**
 * Read the receiver through the CLI's `serialpassthrough`, NOT through MSP.
 *
 * This distinction is the whole reason a healthy receiver looks silent over
 * the MSP route, and it is not a configuration problem — it is structural.
 *
 * The CRSF driver opens its UART with a receive CALLBACK (`rx/crsf.c`:
 * `openSerialPort(..., crsfDataReceive, ...)`), and the UART interrupt hands
 * a byte to the callback INSTEAD of buffering it
 * (`drivers/serial_uart_stm32f4xx.c`):
 *
 *     if (s->port.rxCallback) { s->port.rxCallback(...); }
 *     else { s->port.rxBuffer[...] = ...; }
 *
 * `serialPassthrough` reads with `serialRxBytesWaiting()`, which counts that
 * buffer. Over MSP the bytes are consumed by the RX driver and never reach
 * it, so heliup can write to the receiver and can NEVER hear it, however
 * healthy the link is. `mspSerialPassthroughFn` does nothing about the
 * callback.
 *
 * `cliSerialPassthrough` does: it clears the callback outright
 * (`cli/cli.c`: `if ((*port)->rxCallback) { (*port)->rxCallback = NULL; }`)
 * before pumping bytes. That is why ExpressLRS's own tooling drives the CLI
 * route, and why heliup must too.
 *
 * The sequence follows `ExpressLRS/src/python/BFinitPassthrough.py`: enter
 * the CLI, read `serial`, find the port whose mask carries the RX_SERIAL bit,
 * then `serialpassthrough <id> <baud>`.
 */
export async function scanElrsViaCli(
  transport: SerialTransport,
  options: ElrsScanOptions & { baud?: number; cli?: CliSessionOptions } = {},
): Promise<ElrsScanResult> {
  const log = options.onLog ?? ((): void => undefined);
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
    await session.sendFinalCommand(
      `serialpassthrough ${portId} ${options.baud ?? ELRS_CRSF_BAUD} rxtx reset`,
    );
  } catch (error) {
    // Leave the CLI, do not merely stop listening to it.
    //
    // `dispose()` drops heliup's parser and walks away, which leaves the FC
    // sitting at a `# ` prompt with MSP silent — so a scan that failed BEFORE
    // handing any link over still costs the operator a full replug, for
    // nothing. That is the common case here: an FC with no UART carrying the
    // serial-RX function fails on the line above, having done nothing at all.
    //
    // `exit` reboots the FC (see CliSession.exit), which drops the link too —
    // but a reboot is the path heliup's auto-reconnect already handles, and a
    // CLI prompt is not. Its own failure must not replace the error being
    // reported, so it falls back to dispose.
    await session.exit().catch(() => {
      session.dispose();
    });
    throw error;
  }

  await wait(options.settleMs ?? SERIAL_PASSTHROUGH_SETTLE_MS);
  return pingOverRawLink(transport, options, log, 1);
}
