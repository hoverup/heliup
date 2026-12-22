// SPDX-License-Identifier: GPL-3.0-only

import type { SerialTransport, Unsubscribe } from '../transport/serial.js';
import { sleep as wait } from '../util.js';

/**
 * BLHeli "4-way interface" — the protocol the FC speaks after
 * MSP_SET_PASSTHROUGH selects ESC 4-way. The FC relays these commands to one
 * ESC at a time over its signal line, which is how every AM32/BLHeli
 * configurator flashes ESCs without extra wiring.
 *
 * Frame layout (host → FC):
 *   0x2F cmd addrHi addrLo len [payload…] crcHi crcLo
 * and back (FC → host):
 *   0x2E cmd addrHi addrLo len [payload…] ack crcHi crcLo
 *
 * `len` is 0 for a 256-byte payload. The CRC is CRC16-XMODEM over every
 * preceding byte of the frame, including the start byte, transmitted
 * high byte first.
 *
 * Byte-level behaviour is written from the published protocol and validated
 * against `MockFourWayDevice`; the M5 hardware pass confirms it on a real
 * AM32 ESC (`docs/m5-hardware-validation.md`).
 */

const HOST_START = 0x2f;
const DEVICE_START = 0x2e;

export const FOURWAY_CMD = {
  InterfaceTestAlive: 0x30,
  ProtocolGetVersion: 0x31,
  InterfaceGetName: 0x32,
  InterfaceGetVersion: 0x33,
  InterfaceExit: 0x34,
  DeviceReset: 0x35,
  DeviceInitFlash: 0x37,
  DeviceEraseAll: 0x38,
  DevicePageErase: 0x39,
  DeviceRead: 0x3a,
  DeviceWrite: 0x3b,
  DeviceC2CKLow: 0x3c,
  DeviceReadEEprom: 0x3d,
  DeviceWriteEEprom: 0x3e,
  InterfaceSetMode: 0x3f,
} as const;

/** Interface modes; AM32 runs on ARM MCUs, so ARM_BLB. */
export const FOURWAY_MODE = {
  SiL_BLB: 0,
  SiL_C2: 1,
  Atm_BLB: 2,
  Atm_SK: 3,
  ARM_BLB: 4,
} as const;

/** Retry backoff, in ms. See `FourWayClient.retryDelays` for why these numbers. */
export const FOURWAY_RETRY_DELAYS_MS: readonly number[] = [3, 7, 17, 41];

/** The delay before attempt N (1-based); the last entry repeats. */
function retryDelayMs(attempt: number, schedule: readonly number[]): number {
  return schedule[Math.min(attempt, schedule.length) - 1] ?? 0;
}

export const FOURWAY_ACK = {
  OK: 0x00,
  I_UNKNOWN_ERROR: 0x01,
  I_INVALID_CMD: 0x02,
  I_INVALID_CRC: 0x03,
  I_VERIFY_ERROR: 0x04,
  D_INVALID_COMMAND: 0x05,
  D_COMMAND_FAILED: 0x06,
  D_UNKNOWN_ERROR: 0x07,
  I_INVALID_CHANNEL: 0x08,
  I_INVALID_PARAM: 0x09,
  D_GENERAL_ERROR: 0x0f,
} as const;

const ACK_NAMES = new Map<number, string>(
  Object.entries(FOURWAY_ACK).map(([name, value]) => [value, name]),
);

/**
 * The commonest cause on a helicopter, and one nothing in the protocol hints
 * at: the FC bit-bangs 4-way on the motor signal wire, so a transmitting
 * handset raises its interrupt load and it starts missing edges. Confirmed on a
 * Goosky S2 Ultra 2026-08-05 — whole-image reads failed repeatedly with the
 * handset on and completed with it off.
 */
const HANDSET_REMEDY =
  'If this keeps happening part-way through a long read or write, POWER THE HANDSET OFF ' +
  'and try again — the flight controller bit-bangs this link and RC traffic makes it miss edges.';

/**
 * WHAT FAILED, AND WHAT TO DO ABOUT IT, IN TWO FIELDS — because they belong on
 * two different surfaces and one string put both in the wrong one.
 *
 * `message` is unchanged and still carries everything, so the activity log — the
 * one place a whole session is read back from — loses nothing. What is new is
 * that a caller which has to STORE this on a device can take {@link summary}
 * alone.
 *
 * That distinction is a bench defect, not a tidy-up. `escScan` wrote
 * `error.message` into `EscScanEntry.error`, `buildDeviceTree` used it as the
 * ESC's `summary`, and `nowText` falls back to the summary — so the full
 * sentence, remediation included, was rendered WHERE A VERSION BELONGS, on the
 * rail row and again in the middle column, ellipsised mid-word, on both ESCs.
 * A paragraph written for a log had become the device's identity, re-printed on
 * every repaint.
 *
 * **Remediation is advice about the OPERATION that failed, never a fact about
 * the ESC.** It belongs at the moment of the failure — the log line, or a note
 * under the act — so it is separated here rather than trimmed downstream: a
 * caller cannot accidentally persist what it never received.
 */
export class FourWayError extends Error {
  /** The fault itself, short enough to sit on a row: `4-way 0x37: D_GENERAL_ERROR`. */
  readonly summary: string;
  /** What to try, when there is something to try. Never stored on a device. */
  readonly remedy?: string;

  constructor(
    readonly command: number,
    readonly ack: number,
  ) {
    const summary =
      `4-way 0x${command.toString(16)}: ` +
      `${ACK_NAMES.get(ack) ?? `ack 0x${ack.toString(16)}`}`;
    const remedy = ack === FOURWAY_ACK.D_GENERAL_ERROR ? HANDSET_REMEDY : undefined;
    super(remedy === undefined ? summary : `${summary}. ${remedy}`);
    this.name = 'FourWayError';
    this.summary = summary;
    if (remedy !== undefined) this.remedy = remedy;
  }
}

export class FourWayTimeoutError extends Error {
  constructor(command: number, timeoutMs: number) {
    super(`4-way command 0x${command.toString(16)} timed out after ${timeoutMs}ms`);
    this.name = 'FourWayTimeoutError';
  }
}

export function crc16Xmodem(bytes: Uint8Array, seed = 0): number {
  let crc = seed;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

export interface FourWayFrame {
  readonly command: number;
  readonly address: number;
  readonly payload: Uint8Array;
  readonly ack: number;
}

export function encodeFourWayFrame(
  command: number,
  address: number,
  body: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (body.length > 256) throw new Error('4-way payload exceeds 256 bytes');
  // The length byte cannot express "empty" — 0 means 256 — so commands that
  // carry no data still send a single dummy byte, as every 4-way host does.
  const payload = body.length === 0 ? Uint8Array.of(0) : body;
  const frame = new Uint8Array(5 + payload.length + 2);
  frame[0] = HOST_START;
  frame[1] = command;
  frame[2] = (address >> 8) & 0xff;
  frame[3] = address & 0xff;
  frame[4] = payload.length & 0xff; // 256 wraps to 0, as the protocol expects
  frame.set(payload, 5);
  const crc = crc16Xmodem(frame.subarray(0, 5 + payload.length));
  frame[5 + payload.length] = (crc >> 8) & 0xff;
  frame[6 + payload.length] = crc & 0xff;
  return frame;
}

/**
 * Incremental parser for device→host frames. Responses carry a trailing ACK
 * byte that host frames do not.
 */
export class FourWayParser {
  private buffer: number[] = [];

  push(chunk: Uint8Array): FourWayFrame[] {
    const frames: FourWayFrame[] = [];
    for (const byte of chunk) {
      if (this.buffer.length === 0 && byte !== DEVICE_START) continue; // resync
      this.buffer.push(byte);
      const frame = this.tryTake();
      if (frame !== undefined) frames.push(frame);
    }
    return frames;
  }

  private tryTake(): FourWayFrame | undefined {
    if (this.buffer.length < 5) return undefined;
    const length = this.buffer[4] === 0 ? 256 : this.buffer[4]!;
    const total = 5 + length + 3; // + ack + crc16
    if (this.buffer.length < total) return undefined;
    const bytes = Uint8Array.from(this.buffer.slice(0, total));
    this.buffer = this.buffer.slice(total);
    const crc = (bytes[total - 2]! << 8) | bytes[total - 1]!;
    if (crc16Xmodem(bytes.subarray(0, total - 2)) !== crc) return undefined; // drop corrupt
    return {
      command: bytes[1]!,
      address: (bytes[2]! << 8) | bytes[3]!,
      payload: bytes.subarray(5, 5 + length),
      ack: bytes[total - 3]!,
    };
  }
}

export interface FourWayHostFrame {
  readonly command: number;
  readonly address: number;
  readonly payload: Uint8Array;
}

/**
 * Parses HOST→device frames (start 0x2F, no ACK byte). The client reads the
 * device direction; this is the mirror image, used by mock devices and by
 * anything inspecting what heliup sent.
 */
export class FourWayHostParser {
  private buffer: number[] = [];

  push(chunk: Uint8Array): FourWayHostFrame[] {
    const frames: FourWayHostFrame[] = [];
    for (const byte of chunk) {
      if (this.buffer.length === 0 && byte !== HOST_START) continue; // resync
      this.buffer.push(byte);
      if (this.buffer.length < 5) continue;
      const length = this.buffer[4] === 0 ? 256 : this.buffer[4]!;
      const total = 5 + length + 2;
      if (this.buffer.length < total) continue;
      const bytes = Uint8Array.from(this.buffer.slice(0, total));
      this.buffer = this.buffer.slice(total);
      const crc = (bytes[total - 2]! << 8) | bytes[total - 1]!;
      if (crc16Xmodem(bytes.subarray(0, total - 2)) !== crc) continue; // drop corrupt
      frames.push({
        command: bytes[1]!,
        address: (bytes[2]! << 8) | bytes[3]!,
        payload: bytes.subarray(5, 5 + length),
      });
    }
    return frames;
  }
}

export interface FourWayClientOptions {
  /** Erase and write operations are slow on real ESCs. */
  readonly timeoutMs?: number;
  /** Override the retry backoff. See {@link FOURWAY_RETRY_DELAYS_MS}. */
  readonly retryDelaysMs?: readonly number[];
}

/**
 * Request/response client for the 4-way interface. Commands are serialized;
 * a non-OK ACK rejects with a {@link FourWayError}.
 */
export class FourWayClient {
  private readonly parser = new FourWayParser();
  private readonly timeoutMs: number;
  private unsubscribe: Unsubscribe | undefined;
  private pending: ((frame: FourWayFrame) => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly transport: SerialTransport,
    options: FourWayClientOptions = {},
  ) {
    this.retryDelays = options.retryDelaysMs ?? FOURWAY_RETRY_DELAYS_MS;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  attach(): void {
    this.unsubscribe ??= this.transport.onData((chunk) => {
      for (const frame of this.parser.push(chunk)) this.pending?.(frame);
    });
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * How long to wait before each retry, in milliseconds.
   *
   * **BACKING OFF IS THE POINT, NOT POLITENESS.** Retries used to fire
   * back-to-back with no delay at all, which is worthless against a PERIODIC
   * interferer: the flight controller bit-bangs 4-way on the motor signal
   * wire, and when a handset is transmitting the FC is also servicing CRSF
   * frames every 2-4 ms. Four immediate retries all land inside the same busy
   * window, so `retries: 4` behaved as one attempt. Observed on a Goosky S2
   * Ultra 2026-08-05: whole-image reads failed repeatedly with the handset on
   * and completed cleanly with it powered off.
   *
   * The schedule steps ACROSS that period rather than sitting inside it — 3 ms
   * is longer than a 500 Hz frame gap, 7 and 17 are not multiples of it, and
   * 41 is long enough to outlast a burst. Deliberately not a doubling: an
   * exact doubling can stay phase-locked to a periodic source, which is the
   * failure being fixed.
   */
  private readonly retryDelays: readonly number[];

  /**
   * Send one command and await its ACK.
   *
   * `retries` matters more than it looks: the ESC bootloader handshake is
   * bit-banged over the signal wire and fails intermittently in normal
   * operation — the AM32 configurator retries `DeviceInitFlash` up to ten
   * times by default. A single attempt reports a working ESC as absent.
   */
  send(
    command: number,
    address = 0,
    payload?: Uint8Array,
    retries = 0,
  ): Promise<FourWayFrame> {
    const result = this.queue.then(() => this.performWithRetries(command, address, payload, retries));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async performWithRetries(
    command: number,
    address: number,
    payload: Uint8Array | undefined,
    retries: number,
  ): Promise<FourWayFrame> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await wait(retryDelayMs(attempt, this.retryDelays));
      try {
        return await this.perform(command, address, payload);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private perform(command: number, address: number, payload?: Uint8Array): Promise<FourWayFrame> {
    return new Promise<FourWayFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        reject(new FourWayTimeoutError(command, this.timeoutMs));
      }, this.timeoutMs);
      this.pending = (frame) => {
        if (frame.command !== command) return;
        clearTimeout(timer);
        this.pending = undefined;
        if (frame.ack !== FOURWAY_ACK.OK) reject(new FourWayError(command, frame.ack));
        else resolve(frame);
      };
      this.transport.write(encodeFourWayFrame(command, address, payload)).catch((error: unknown) => {
        clearTimeout(timer);
        this.pending = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Handshake: confirms the FC is actually in 4-way mode. */
  async testAlive(): Promise<void> {
    await this.send(FOURWAY_CMD.InterfaceTestAlive);
  }

  async interfaceName(): Promise<string> {
    const frame = await this.send(FOURWAY_CMD.InterfaceGetName);
    return String.fromCharCode(...frame.payload).trim();
  }

  /**
   * The interface version, decoded the way the firmware encodes it.
   *
   * `serial_4way.c` packs it as MAIN*1000 + SUB_1*100 + SUB_2 into a uint16,
   * then sends it as two bytes: HI = version/100, LO = version%100. So a
   * Rotorflight FC (MAIN 20, SUB_1 0, SUB_2 6) sends [200, 6] and means
   * 20.0.6 — reading those bytes as major.minor renders a nonsense "200.6",
   * which is exactly what the first hardware run printed.
   */
  async interfaceVersion(): Promise<string> {
    const frame = await this.send(FOURWAY_CMD.InterfaceGetVersion);
    if (frame.payload.length < 2) return String(frame.payload[0] ?? 0);
    const packed = (frame.payload[0] ?? 0) * 100 + (frame.payload[1] ?? 0);
    return `${Math.floor(packed / 1000)}.${Math.floor((packed % 1000) / 100)}.${packed % 100}`;
  }

  /**
   * Select an ESC and start its bootloader. `escIndex` is 0-based within the
   * motor count MSP reported. The response payload is the device signature.
   */
  async initFlash(escIndex: number, retries = 0): Promise<Uint8Array> {
    const frame = await this.send(FOURWAY_CMD.DeviceInitFlash, 0, Uint8Array.of(escIndex), retries);
    return frame.payload;
  }

  async setMode(mode: number): Promise<void> {
    await this.send(FOURWAY_CMD.InterfaceSetMode, 0, Uint8Array.of(mode));
  }

  /** Read up to 256 bytes of ESC flash at an absolute address. */
  async readFlash(address: number, length: number, retries = 0): Promise<Uint8Array> {
    const frame = await this.send(
      FOURWAY_CMD.DeviceRead,
      address,
      Uint8Array.of(length & 0xff),
      retries,
    );
    return frame.payload;
  }

  async readEeprom(address: number, length: number): Promise<Uint8Array> {
    const frame = await this.send(
      FOURWAY_CMD.DeviceReadEEprom,
      address,
      Uint8Array.of(length & 0xff),
    );
    return frame.payload;
  }

  /**
   * Erase one page. The parameter is a PAGE NUMBER, not an address.
   *
   * `serial_4way.c` documents it as `PARAM: uint8_t APageNumber` and the FC
   * scales it itself — `ADDR_H = page << 2` for ARM (page × 1024), `page << 1`
   * for SiLabs (page × 512). heliup passed `address >> 8` here until
   * 2026-08-04, which asked the FC for four times the intended address.
   *
   * NOT used by the AM32 path, and must not be: on an ARM part the ESC's
   * bootloader ACKs this and erases nothing, so the only thing it can do is
   * fail. It is kept because the 4-way protocol also serves the 8-bit
   * SiLabs/Atmel parts, where the erase is real.
   */
  async pageErase(pageNumber: number, retries = 0): Promise<void> {
    await this.send(
      FOURWAY_CMD.DevicePageErase,
      0,
      Uint8Array.of(pageNumber & 0xff),
      retries,
    );
  }

  /**
   * Write up to 256 bytes at an absolute address.
   *
   * `retries` is not optional in practice for a real flash. The link to the
   * ESC is bit-banged over the signal wire and drops frames; a full AM32 image
   * is over a hundred of these, and without a retry ONE dropped frame aborts
   * the sweep with the ESC half programmed — which is the single worst outcome
   * this code can produce.
   *
   * Retrying is safe because the command is idempotent, and that is a property
   * of the ESC side rather than a hope. If the write landed and only the ACK
   * was lost, `save_flash_nolib` re-runs with identical data: on a
   * page-aligned address it erases and rewrites the same bytes; elsewhere it
   * reprograms half-words to the values they already hold, and its closing
   * `memcmp` still passes. If the command never arrived, the retry is the
   * whole point. Either way the bytes at `address` afterwards are the bytes in
   * `data`.
   */
  async writeFlash(address: number, data: Uint8Array, retries = 0): Promise<void> {
    await this.send(FOURWAY_CMD.DeviceWrite, address, data, retries);
  }

  async resetDevice(escIndex: number, retries = 0): Promise<void> {
    await this.send(FOURWAY_CMD.DeviceReset, 0, Uint8Array.of(escIndex), retries);
  }

  /** Leave the 4-way interface; the FC returns to normal operation. */
  async exit(): Promise<void> {
    await this.send(FOURWAY_CMD.InterfaceExit);
  }
}
