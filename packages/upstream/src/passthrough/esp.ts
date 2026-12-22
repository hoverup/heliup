// SPDX-License-Identifier: GPL-3.0-only

import { type SerialTransport, type Unsubscribe } from '@heliup/core';

/**
 * ESP8285/ESP32 ROM bootloader ("esptool") protocol — how an ExpressLRS
 * receiver is flashed once the FC is bridging its UART.
 *
 * Framing is SLIP: every packet is delimited by 0xC0, with 0xC0 → 0xDB 0xDC
 * and 0xDB → 0xDB 0xDD inside. A command packet is
 *   0x00 op size(2 LE) checksum(4 LE) [data…]
 * and a response
 *   0x01 op size(2 LE) value(4 LE) [data…]
 * where the last bytes of the response body carry the status.
 *
 * Written from the published protocol and exercised against
 * `MockEspDevice`; hardware confirmation is an M5 checklist item.
 */

const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;

export const ESP_CMD = {
  FLASH_BEGIN: 0x02,
  FLASH_DATA: 0x03,
  FLASH_END: 0x04,
  SYNC: 0x08,
  READ_REG: 0x0a,
  SPI_SET_PARAMS: 0x0b,
  CHANGE_BAUDRATE: 0x0f,
  SPI_FLASH_MD5: 0x13,
} as const;

/** The ROM loader's fixed sync payload. */
const SYNC_PAYLOAD = Uint8Array.from([0x07, 0x07, 0x12, 0x20, ...new Array<number>(32).fill(0x55)]);

/** FLASH_DATA checksum seed, per the protocol. */
const CHECKSUM_SEED = 0xef;

/** `ESPLoader.FLASH_WRITE_SIZE` for the ROM loader (the stub uses 0x4000). */
export const ESP_FLASH_WRITE_SIZE = 0x400;

/** `ESPLoader.FLASH_SECTOR_SIZE`. */
export const ESP_FLASH_SECTOR_SIZE = 0x1000;

/**
 * Per-attempt SYNC window. Deliberately more generous than esptool's
 * `SYNC_TIMEOUT` (0.1 s), because heliup's link runs through the FC.
 */
export const ESP_SYNC_TIMEOUT_MS = 500;

/**
 * How much flash to tell an ESP8266/8285 ROM loader to erase.
 *
 * NOT the same as the image size. The ROM's erase has a bug that esptool works
 * around by asking for an adjusted size — transcribed from
 * `esptool/targets/esp8266.py: ESP8266ROM.get_erase_size()`, which carries the
 * comment "Provides a workaround for the bootloader erase bug". The stub
 * loader returns `size` unchanged, which is what heliup used to send.
 *
 * This matters more here than it would elsewhere: an over-long erase runs past
 * the application partition into the LittleFS partition, and LittleFS is where
 * an ExpressLRS receiver keeps `/options.json` — its binding. Getting this
 * wrong is how an update that should preserve the bind destroys it.
 */
export function esp8266EraseSize(offset: number, size: number): number {
  const sectorsPerBlock = 16;
  const sectorSize = ESP_FLASH_SECTOR_SIZE;
  const numSectors = Math.floor((size + sectorSize - 1) / sectorSize);
  const startSector = Math.floor(offset / sectorSize);

  let headSectors = sectorsPerBlock - (startSector % sectorsPerBlock);
  if (numSectors < headSectors) headSectors = numSectors;

  return numSectors < 2 * headSectors
    ? Math.floor((numSectors + 1) / 2) * sectorSize
    : (numSectors - headSectors) * sectorSize;
}

export class EspError extends Error {
  constructor(operation: string, detail: string) {
    super(`ESP ${operation}: ${detail}`);
    this.name = 'EspError';
  }
}

export function slipEncode(payload: Uint8Array): Uint8Array {
  const out: number[] = [SLIP_END];
  for (const byte of payload) {
    if (byte === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (byte === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(byte);
  }
  out.push(SLIP_END);
  return Uint8Array.from(out);
}

/** Incremental SLIP de-framer; yields complete packets. */
export class SlipParser {
  private current: number[] | undefined;
  private escaped = false;

  push(chunk: Uint8Array): Uint8Array[] {
    const packets: Uint8Array[] = [];
    for (const byte of chunk) {
      if (byte === SLIP_END) {
        if (this.current !== undefined && this.current.length > 0) {
          packets.push(Uint8Array.from(this.current));
        }
        this.current = [];
        this.escaped = false;
        continue;
      }
      if (this.current === undefined) continue; // garbage before the first delimiter
      if (this.escaped) {
        this.current.push(byte === SLIP_ESC_END ? SLIP_END : byte === SLIP_ESC_ESC ? SLIP_ESC : byte);
        this.escaped = false;
      } else if (byte === SLIP_ESC) {
        this.escaped = true;
      } else {
        this.current.push(byte);
      }
    }
    return packets;
  }
}

export function espChecksum(data: Uint8Array): number {
  let checksum = CHECKSUM_SEED;
  for (const byte of data) checksum ^= byte;
  return checksum & 0xff;
}

function encodeCommand(op: number, data: Uint8Array, checksum = 0): Uint8Array {
  const packet = new Uint8Array(8 + data.length);
  packet[0] = 0x00; // direction: request
  packet[1] = op;
  packet[2] = data.length & 0xff;
  packet[3] = (data.length >> 8) & 0xff;
  packet[4] = checksum & 0xff;
  packet.set(data, 8);
  return slipEncode(packet);
}

export interface EspResponse {
  readonly op: number;
  readonly value: number;
  readonly data: Uint8Array;
}

function decodeResponse(packet: Uint8Array): EspResponse | undefined {
  if (packet.length < 8 || packet[0] !== 0x01) return undefined;
  const size = packet[2]! | (packet[3]! << 8);
  const value =
    (packet[4]! | (packet[5]! << 8) | (packet[6]! << 16) | (packet[7]! * 0x1000000)) >>> 0;
  return { op: packet[1]!, value, data: packet.subarray(8, 8 + size) };
}

export interface EspLoaderOptions {
  readonly timeoutMs?: number;
  /** Flash writes are slow; erase-on-begin slower still. */
  readonly flashTimeoutMs?: number;
  /**
   * True when talking to the ROM loader rather than an uploaded stub, which
   * is what heliup does — it never uploads a stub. Controls the erase-size
   * workaround; a stub would want the size unchanged.
   */
  readonly rom?: boolean;
}

/**
 * Minimal ESP ROM loader: sync, flash begin/data/end. Enough to write an
 * ExpressLRS receiver image; the stub loader and compression that esptool
 * uses for speed are deliberately out of scope.
 */
export class EspLoader {
  private readonly parser = new SlipParser();
  private readonly timeoutMs: number;
  private readonly flashTimeoutMs: number;
  private readonly rom: boolean;
  private unsubscribe: Unsubscribe | undefined;
  private pending: ((response: EspResponse) => void) | undefined;

  constructor(
    private readonly transport: SerialTransport,
    options: EspLoaderOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.flashTimeoutMs = options.flashTimeoutMs ?? 30_000;
    this.rom = options.rom ?? true;
  }

  attach(): void {
    this.unsubscribe ??= this.transport.onData((chunk) => {
      if (this.heard.length < 4096) this.heard.push(...chunk.subarray(0, 4096 - this.heard.length));
      for (const packet of this.parser.push(chunk)) {
        const response = decodeResponse(packet);
        if (response !== undefined) this.pending?.(response);
      }
    });
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private command(
    op: number,
    data: Uint8Array,
    checksum = 0,
    timeoutMs = this.timeoutMs,
  ): Promise<EspResponse> {
    return new Promise<EspResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        reject(new EspError(`command 0x${op.toString(16)}`, `timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending = (response) => {
        if (response.op !== op) return;
        clearTimeout(timer);
        this.pending = undefined;
        // Status trails the body: 2 bytes on the ROM loader, 4 on some stubs.
        const status = response.data;
        const failed = status.length >= 2 && status[status.length - 2] !== 0;
        if (failed) {
          reject(
            new EspError(
              `command 0x${op.toString(16)}`,
              `device error 0x${(status[status.length - 1] ?? 0).toString(16)}`,
            ),
          );
          return;
        }
        resolve(response);
      };
      this.transport.write(encodeCommand(op, data, checksum)).catch((error: unknown) => {
        clearTimeout(timer);
        this.pending = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /**
   * Handshake with the ROM loader; retried because the first attempts often
   * land mid-boot. esptool's own `SYNC_TIMEOUT` is 100 ms and it sends seven
   * per connect attempt, across several attempts — one silent SYNC means
   * nothing at all.
   */
  async sync(attempts = 7, timeoutMs = ESP_SYNC_TIMEOUT_MS): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        await this.command(ESP_CMD.SYNC, SYNC_PAYLOAD, 0, timeoutMs);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    // What DID arrive is the diagnosis: nothing at all is a link problem, bytes
    // that are not SLIP frames are the ROM talking at another speed (it boots
    // at 74880 baud), frames for the wrong op are a protocol problem.
    const heard = this.heardBytes;
    throw new EspError(
      'sync',
      `no response after ${attempts} attempts (${
        lastError instanceof Error ? lastError.message : String(lastError)
      }); heard ${heard.length} byte(s)${
        heard.length > 0
          ? `: ${[...heard.subarray(0, 24)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}${heard.length > 24 ? ' …' : ''}`
          : ''
      }`,
    );
  }

  /** Raw bytes received since attach, capped — the evidence a failed sync reports. */
  private heard: number[] = [];
  private get heardBytes(): Uint8Array {
    return Uint8Array.from(this.heard);
  }

  private static u32(value: number): number[] {
    return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
  }

  /**
   * Read one 32-bit register. READ-ONLY, and the only thing besides SYNC that
   * an ESP8285 ROM will tell heliup about itself.
   *
   * Transcribed from `esptool/loader.py: read_reg()`, which packs the address
   * little-endian and takes the answer from the response's VALUE field — not
   * from its body, which on the ROM carries only the two status bytes. That is
   * why this returns `response.value` and ignores `response.data`.
   *
   * It is NOT a way to read flash: `ESP8266ROM` has no `read_flash_slow`
   * override, so the ROM cannot dump flash at all (see CLAUDE.md). This reads
   * memory-mapped registers — the chip-detect magic and the efuse block — and
   * nothing else.
   */
  async readRegister(address: number): Promise<number> {
    const response = await this.command(
      ESP_CMD.READ_REG,
      Uint8Array.from(EspLoader.u32(address)),
    );
    return response.value >>> 0;
  }

  /**
   * Enter flash download mode. The FIRST field is the ERASE size, not the
   * image size — `esptool/loader.py: flash_begin()` packs
   * `<IIII erase_size, num_blocks, FLASH_WRITE_SIZE, offset`, and the ROM
   * loader erases up front. See `esp8266EraseSize`.
   */
  async flashBegin(
    totalBytes: number,
    offset: number,
    blockSize = ESP_FLASH_WRITE_SIZE,
  ): Promise<number> {
    const blocks = Math.ceil(totalBytes / blockSize);
    const eraseSize = this.rom ? esp8266EraseSize(offset, totalBytes) : totalBytes;
    const data = Uint8Array.from([
      ...EspLoader.u32(eraseSize),
      ...EspLoader.u32(blocks),
      ...EspLoader.u32(blockSize),
      ...EspLoader.u32(offset),
    ]);
    await this.command(ESP_CMD.FLASH_BEGIN, data, 0, this.flashTimeoutMs);
    return blocks;
  }

  async flashData(block: Uint8Array, sequence: number): Promise<void> {
    const data = new Uint8Array(16 + block.length);
    data.set(EspLoader.u32(block.length), 0);
    data.set(EspLoader.u32(sequence), 4);
    data.set(block, 16);
    await this.command(ESP_CMD.FLASH_DATA, data, espChecksum(block), this.flashTimeoutMs);
  }

  /** `reboot` false leaves the loader running (for a follow-up verify). */
  async flashEnd(reboot = true): Promise<void> {
    await this.command(ESP_CMD.FLASH_END, Uint8Array.from(EspLoader.u32(reboot ? 0 : 1)));
  }

  /**
   * Leave the ROM loader and run the firmware — esptool's ESP8266 ROM
   * `soft_reset(stay_in_bootloader=False)`: a fake FLASH_BEGIN of zero bytes,
   * then FLASH_END asking to run user code (`flash_finish(False)` packs 1).
   * esptool's own comment: "'run user code' is as close to a soft reset as we
   * can do" on the ROM.
   */
  async runUserCode(): Promise<void> {
    await this.flashBegin(0, 0);
    await this.flashEnd(false);
  }

  /**
   * Write a whole image: begin, then blocks. **NO FLASH_END on the ROM.**
   *
   * esptool's `write_flash` sends `flash_finish` only to its STUB, and says why
   * (`esptool/cmds.py`, v4.8.1): "skip sending flash_finish to ROM loader here,
   * as it causes the loader to exit and run user code". heliup sent it
   * straight after the data with the reboot flag, and on a real ESP8285
   * (bench, 2026-12-19) the ROM answered `device error 0x6` — after
   * acknowledging every one of 539 data blocks, so the image was complete and
   * the write was reported as a failure. Leaving the loader is a SEPARATE,
   * last step ({@link runUserCode}), and its failure means "power-cycle to run
   * it", never "partial image".
   */
  async writeImage(
    image: Uint8Array,
    options: {
      offset?: number;
      blockSize?: number;
      onProgress?: (written: number, total: number) => void;
    } = {},
  ): Promise<void> {
    const blockSize = options.blockSize ?? ESP_FLASH_WRITE_SIZE;
    const offset = options.offset ?? 0;
    await this.flashBegin(image.length, offset, blockSize);
    for (let index = 0, written = 0; written < image.length; index++) {
      const chunk = image.subarray(written, Math.min(written + blockSize, image.length));
      // The ROM loader expects full blocks; pad the tail with 0xff.
      const block =
        chunk.length === blockSize
          ? chunk
          : (() => {
              const padded = new Uint8Array(blockSize).fill(0xff);
              padded.set(chunk);
              return padded;
            })();
      await this.flashData(block, index);
      written += chunk.length;
      options.onProgress?.(written, image.length);
    }
    if (!this.rom) await this.flashEnd(true);
  }
}
