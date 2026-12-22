// SPDX-License-Identifier: GPL-3.0-only

import type { SerialTransport, Unsubscribe } from '../transport/serial.js';
import {
  MspStreamParser,
  asciiFromBytes,
  encodeMspFrame,
  readU32LE,
  type MspFrame,
} from './frame.js';

/** MSP command ids used for detection (Betaflight-derived, shared by Rotorflight). */
export const MSP = {
  API_VERSION: 1,
  FC_VARIANT: 2,
  FC_VERSION: 3,
  BOARD_INFO: 4,
  BUILD_INFO: 5,
  /** How the pack is configured to be measured — not what it currently reads. */
  BATTERY_CONFIG: 32,
  VOLTAGE_METER_CONFIG: 56,
  ANALOG: 110,
  /** Every voltage meter the FC has, with its own reading. */
  VOLTAGE_METERS: 128,
  CURRENT_METERS: 129,
  BATTERY_STATE: 130,
  /** Per-motor RPM, ESC voltage, current, consumption and temperature. */
  MOTOR_TELEMETRY: 139,
  UID: 160,
} as const;

export class MspTimeoutError extends Error {
  constructor(readonly command: number, timeoutMs: number) {
    super(`MSP command ${command} timed out after ${timeoutMs}ms`);
    this.name = 'MspTimeoutError';
  }
}

export class MspCommandError extends Error {
  constructor(readonly command: number) {
    super(`MSP command ${command} rejected by device`);
    this.name = 'MspCommandError';
  }
}

export interface MspClientOptions {
  readonly timeoutMs?: number;
}

interface PendingRequest {
  readonly command: number;
  resolve(payload: Uint8Array): void;
  reject(error: Error): void;
}

/**
 * Request/response MSP client over a serial transport. Requests are
 * serialized (MSP is strictly in-order); responses are matched by command id.
 */
export class MspClient {
  private readonly parser = new MspStreamParser();
  private readonly timeoutMs: number;
  private unsubscribe: Unsubscribe | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private pending: PendingRequest | undefined;

  constructor(
    private readonly transport: SerialTransport,
    options: MspClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 1000;
  }

  async open(): Promise<void> {
    await this.transport.open();
    this.unsubscribe ??= this.transport.onData((chunk) => this.handleChunk(chunk));
  }

  async close(): Promise<void> {
    this.detach();
    await this.transport.close();
  }

  /**
   * Stop consuming transport data without closing the transport, so another
   * protocol (the Rotorflight CLI) can take over the same link. `open()`
   * re-attaches.
   */
  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  request(command: number, payload?: Uint8Array): Promise<Uint8Array> {
    const result = this.queue.then(() => this.performRequest(command, payload));
    // Keep the queue alive after failures; each caller still sees its own error.
    this.queue = result.catch(() => undefined);
    return result;
  }

  private performRequest(command: number, payload?: Uint8Array): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        reject(new MspTimeoutError(command, this.timeoutMs));
      }, this.timeoutMs);
      this.pending = {
        command,
        resolve: (data) => {
          clearTimeout(timer);
          this.pending = undefined;
          resolve(data);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.pending = undefined;
          reject(error);
        },
      };
      this.transport.write(encodeMspFrame({ direction: 'request', command, payload })).catch((error) => {
        this.pending?.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private handleChunk(chunk: Uint8Array): void {
    for (const frame of this.parser.push(chunk)) this.handleFrame(frame);
  }

  private handleFrame(frame: MspFrame): void {
    const pending = this.pending;
    if (!pending || frame.command !== pending.command) return;
    if (frame.direction === 'error') {
      pending.reject(new MspCommandError(frame.command));
    } else if (frame.direction === 'response') {
      pending.resolve(frame.payload);
    }
  }
}

export interface FcBoardInfo {
  /** Four-character MCU target identifier, e.g. "S405". */
  readonly boardId: string;
  /** MCU target name, e.g. "STM32F405". */
  readonly targetName?: string;
  /** Board (flash target) name, e.g. "GOOSKY_F4MINI" — the artifact key. */
  readonly boardName?: string;
  /** Firmware design the board was built for, e.g. "RTFL". */
  readonly boardDesign?: string;
  /** Four-character manufacturer id, e.g. "GSKY". */
  readonly manufacturerId?: string;
}

export interface FcBuildInfo {
  /** Compile date, e.g. "Jul 25 2025". */
  readonly date: string;
  /** Compile time, e.g. "06:36:57". */
  readonly time: string;
  /** Short git revision, e.g. "e69823a". */
  readonly gitRevision: string;
  /** Firmware's own version string when appended, e.g. "4.5.1". */
  readonly version?: string;
}

/**
 * MSP_BOARD_INFO, Rotorflight layout (validated on a Goosky S2 Ultra; field
 * names confirmed by the matching `board_name` / `board_design` /
 * `manufacturer_id` lines in `diff all` output):
 *
 *   ident[4] hwRev:u16 fcType:u8 capabilities:u8
 *   then length-prefixed strings: targetName, boardName, boardDesign,
 *   manufacturerId; then signature[32], mcuTypeId:u8, … (ignored here)
 *
 * Reads stop cleanly on short or truncated payloads, so older firmware that
 * sends less still yields the plain board identifier.
 */
export function parseBoardInfo(payload: Uint8Array): FcBoardInfo | undefined {
  if (payload.length < 4) return undefined;
  const boardId = asciiFromBytes(payload.subarray(0, 4)).trim();
  let offset = 8; // skip hardwareRevision(2), fcType(1), targetCapabilities(1)
  const readString = (): string | undefined => {
    if (offset >= payload.length) return undefined;
    const length = payload[offset]!;
    const end = offset + 1 + length;
    if (end > payload.length) return undefined;
    const text = asciiFromBytes(payload.subarray(offset + 1, end)).trim();
    offset = end;
    return text === '' ? undefined : text;
  };
  const targetName = readString();
  const boardName = readString();
  const boardDesign = readString();
  const manufacturerId = readString();
  return {
    boardId,
    ...(targetName !== undefined ? { targetName } : {}),
    ...(boardName !== undefined ? { boardName } : {}),
    ...(boardDesign !== undefined ? { boardDesign } : {}),
    ...(manufacturerId !== undefined ? { manufacturerId } : {}),
  };
}

/**
 * MSP_BUILD_INFO: date[11] time[8] gitRevision[7], then (Rotorflight) a
 * length-prefixed firmware version string.
 */
export function parseBuildInfo(payload: Uint8Array): FcBuildInfo | undefined {
  if (payload.length < 26) return undefined;
  const date = asciiFromBytes(payload.subarray(0, 11)).trim();
  const time = asciiFromBytes(payload.subarray(11, 19)).trim();
  const gitRevision = asciiFromBytes(payload.subarray(19, 26)).trim();
  let version: string | undefined;
  if (payload.length > 26) {
    const length = payload[26]!;
    if (27 + length <= payload.length) {
      const text = asciiFromBytes(payload.subarray(27, 27 + length)).trim();
      if (text !== '') version = text;
    }
  }
  return { date, time, gitRevision, ...(version !== undefined ? { version } : {}) };
}

/**
 * The FC's own verdict about the pack (`batteryState_e`, `sensors/battery.h`).
 *
 * Read straight off the wire rather than inferred. heliup used to deduce
 * "no pack" from a zero cell count, which was a reasonable reading of
 * Betaflight's payload and is unnecessary here: Rotorflight puts its verdict in
 * the first byte.
 */
export const BATTERY_STATE = {
  0: 'ok',
  1: 'warning',
  2: 'critical',
  3: 'not-present',
  4: 'init',
} as const;

export type BatteryStateName = (typeof BATTERY_STATE)[keyof typeof BATTERY_STATE];

export interface BatteryState {
  readonly cellCount: number;
  /** Pack capacity in mAh, as configured on the FC (0 when unset). */
  readonly capacity: number;
  /** Pack voltage in volts. */
  readonly voltage: number;
  /** Consumed capacity in mAh. */
  readonly drawn: number;
  readonly amps: number;
  /** The FC's own verdict. `undefined` only for a value it has not defined. */
  readonly state?: BatteryStateName;
  /** Remaining charge as the FC estimates it, 0-100. */
  readonly chargeLevel?: number;
}

/**
 * MSP_BATTERY_STATE, transcribed from rotorflight-firmware `src/main/msp/msp.c`:
 *
 *   u8  batteryState        (batteryState_e)
 *   u8  cellCount
 *   u16 capacity            mAh
 *   u16 capacityUsed        mAh
 *   u16 voltage             10mV steps
 *   u16 current             10mA steps
 *   u8  chargeLevel         %
 *   u8  batteryProfile
 *
 * **ROTORFLIGHT'S LAYOUT IS NOT BETAFLIGHT'S**, and this was wrong until
 * 2026-08-05 because it was transcribed from the AM32 configurator — a
 * Betaflight-lineage tool, whose payload starts with the cell count and carries
 * a legacy decivolt byte Rotorflight does not send at all. Every field landed
 * on the wrong bytes:
 *
 *   - `cellCount` read the STATE byte, so a healthy pack (BATTERY_OK = 0) came
 *     back as zero cells — which the app reads as "the FC cannot see a pack".
 *     That is the whole reason heliup believed the reference aircraft had no
 *     working vbat sensing, and why it grew an attestation path to work around
 *     a fault that was its own.
 *   - `voltage` read the CURRENT field, so a bench pack at 12.36 V and 3S
 *     rendered as 0.04 V — 4 × 10 mA of idle draw, printed as volts.
 *
 * Reported from the bench against a Rotorflight configurator showing the true
 * values side by side. NO TEST CAUGHT IT: the fixture was a hand-built payload
 * in the same wrong layout, so the mock and the parser agreed with each other
 * and neither agreed with the firmware. The fixtures below are now built from
 * the field order above.
 *
 * The 10 mV / 10 mA units are the firmware's comments, not an inference:
 * `getBatteryVoltage()` returns 10mV steps, so /100 gives volts.
 */
export function parseBatteryState(payload: Uint8Array): BatteryState | undefined {
  // Through `current`. The trailing chargeLevel and profile bytes are newer and
  // read only when present, so an older FC still yields a usable reading.
  if (payload.length < 10) return undefined;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const state = BATTERY_STATE[payload[0]! as keyof typeof BATTERY_STATE];
  return {
    cellCount: payload[1]!,
    capacity: view.getUint16(2, true),
    drawn: view.getUint16(4, true),
    voltage: view.getUint16(6, true) / 100,
    amps: view.getUint16(8, true) / 100,
    ...(state !== undefined ? { state } : {}),
    ...(payload.length >= 11 ? { chargeLevel: payload[10]! } : {}),
  };
}

/** Per-cell voltage, the number that actually says how tired a pack is. */
export function cellVoltage(battery: BatteryState): number | undefined {
  return battery.cellCount > 0 ? battery.voltage / battery.cellCount : undefined;
}

/**
 * Below this per-cell voltage heliup refuses to START battery-powered work.
 * Refusing to begin is safe; aborting a half-written ESC is not, which is
 * why the guard lives at the entry point rather than in the write loop.
 */
export const LOW_CELL_VOLTAGE = 3.5;

export interface AnalogState {
  /** Pack voltage in volts, from the wide field rather than the legacy byte. */
  readonly voltage: number;
  /** Consumed capacity in mAh. */
  readonly drawn: number;
  readonly rssi: number;
  readonly amps: number;
}

/**
 * MSP_ANALOG. Field order transcribed from rotorflight-firmware
 * `src/main/msp/msp.c` (`case MSP_ANALOG`):
 *
 *   u8  legacy battery voltage (decivolts, saturates at 25.5V)
 *   u16 battery capacity used (mAh)
 *   u16 rssi
 *   u16 battery current
 *   u16 battery voltage
 *
 * The trailing 16-bit voltage is the one to use for the same reason as in
 * MSP_BATTERY_STATE: a 6S pack overflows the legacy byte.
 */
export function parseAnalog(payload: Uint8Array): AnalogState | undefined {
  if (payload.length < 9) return undefined;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    drawn: view.getUint16(1, true),
    rssi: view.getUint16(3, true),
    amps: view.getUint16(5, true) / 100,
    voltage: view.getUint16(7, true) / 100,
  };
}

export interface FcIdentity {
  /** Four-character firmware variant, e.g. "RTFL" for Rotorflight. */
  readonly variant: string;
  /**
   * Version reported by MSP_FC_VERSION. This is the firmware's SELF-DECLARED
   * version: vendor factory builds (e.g. Goosky's S2 firmware, "4.5.1") use
   * their own numbering that is not comparable to official Rotorflight
   * releases. Provenance lives in `build` and the board fields.
   */
  readonly fcVersion: string;
  /** MSP API version, e.g. "12.8" (Rotorflight's own numbering). */
  readonly apiVersion: string;
  /** Four-character MCU target identifier, e.g. "S405". */
  readonly boardId?: string;
  /**
   * MCU target name, e.g. "STM32F405" — the key for Rotorflight's per-MCU
   * unified firmware images (and therefore for manifest artifacts).
   */
  readonly targetName?: string;
  /** Board (flash target) name, e.g. "GOOSKY_F4MINI". */
  readonly boardName?: string;
  /** Firmware design the board was built for, e.g. "RTFL". */
  readonly boardDesign?: string;
  /** Manufacturer id, e.g. "GSKY". */
  readonly manufacturerId?: string;
  /** Build date/time/revision, when the FC answers MSP_BUILD_INFO. */
  readonly build?: FcBuildInfo;
  /**
   * STM32 96-bit unique id as 24 hex characters (three little-endian 32-bit
   * words — hardware-validated against the firmware's own `mcu_id` rendering).
   * Survives reflashes, so it anchors aircraft identity.
   */
  readonly uid: string;
}

export async function readFcIdentity(client: MspClient): Promise<FcIdentity> {
  const api = await client.request(MSP.API_VERSION);
  const variant = await client.request(MSP.FC_VARIANT);
  const version = await client.request(MSP.FC_VERSION);
  const uid = await client.request(MSP.UID);
  if (version.length < 3) throw new Error('MSP_FC_VERSION payload too short');
  if (uid.length < 12) throw new Error('MSP_UID payload too short');

  const optional = async (command: number): Promise<Uint8Array | undefined> => {
    try {
      return await client.request(command);
    } catch (error) {
      if (!(error instanceof MspCommandError)) throw error;
      return undefined;
    }
  };
  const boardPayload = await optional(MSP.BOARD_INFO);
  const board = boardPayload === undefined ? undefined : parseBoardInfo(boardPayload);
  const buildPayload = await optional(MSP.BUILD_INFO);
  const build = buildPayload === undefined ? undefined : parseBuildInfo(buildPayload);

  const words = [readU32LE(uid, 0), readU32LE(uid, 4), readU32LE(uid, 8)];
  return {
    variant: asciiFromBytes(variant.subarray(0, 4)).trim(),
    fcVersion: `${version[0]}.${version[1]}.${version[2]}`,
    apiVersion: api.length >= 3 ? `${api[1]}.${api[2]}` : 'unknown',
    ...(board !== undefined ? { boardId: board.boardId } : {}),
    ...(board?.targetName !== undefined ? { targetName: board.targetName } : {}),
    ...(board?.boardName !== undefined ? { boardName: board.boardName } : {}),
    ...(board?.boardDesign !== undefined ? { boardDesign: board.boardDesign } : {}),
    ...(board?.manufacturerId !== undefined ? { manufacturerId: board.manufacturerId } : {}),
    ...(build !== undefined ? { build } : {}),
    uid: words.map((w) => w.toString(16).padStart(8, '0')).join(''),
  };
}
