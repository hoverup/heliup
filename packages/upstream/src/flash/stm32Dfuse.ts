// SPDX-License-Identifier: GPL-3.0-only

/**
 * STM32 DfuSe flashing engine, TRANSCRIBED from the Rotorflight Configurator's
 * `src/js/protocols/stm32usbdfu.js` (Betaflight lineage) — the implementation
 * that demonstrably flashes this silicon over this cable.
 *
 * ## Why a transcription and not a fix
 *
 * heliup's first DfuSe driver was written from AN3156 and dfu-util's notes. It
 * issued the DfuSe MASS ERASE command (DNLOAD `0x41` with no address) and then
 * trusted the device's reported `bwPollTimeout` to say when to poll again. On
 * the bench (Goosky S2 Ultra, 2026-08-06) that produced
 *
 *     14:25:25  mass erase + write of 584026 bytes starting…
 *     14:25:41  ERROR: Failed to execute 'controlTransferIn' on 'USBDevice':
 *               The device was disconnected.
 *
 * — a GETSTATUS landing on a bootloader still busy erasing (validated mass
 * erase on this board is ~15 s), which knocked the device off the bus. The
 * same code had passed the M2 validation at 505 KiB months earlier, unchanged,
 * so the margin was always luck: whether a poll issued during the erase gets
 * NAKed until completion or kills the link is a race heliup does not control.
 * The Rotorflight Configurator then flashed the same board over the same cable
 * — so, exactly as with `passthrough/am32.ts`, the working tool is transcribed
 * and the spec-derived code is retired.
 *
 * ## What the configurator actually does differently
 *
 * **It never issues the mass-erase command at all.** Its `upload_procedure`
 * case 2 erases SECTOR BY SECTOR — `DNLOAD [0x41, addr…]` per page — even for
 * its "full chip erase" option, which simply lists every page. Each erase's
 * busy window is one sector long, the bootloader's reported `bwPollTimeout`
 * for a single sector is honest, and the host's next GETSTATUS therefore
 * lands on a device that is ready for it. The sector list comes from the
 * device's own DfuSe interface-descriptor string (`getChipInfo` /
 * `parseDescriptor`), not from a table. Everything here keeps the
 * configurator's exact two-GETSTATUS dance: DNLOAD → GETSTATUS (expect
 * `dfuDNBUSY`, take the device's delay) → wait EXACTLY that delay → GETSTATUS
 * (expect `dfuDNLOAD_IDLE`). There is no host-side poll interval anywhere.
 *
 * Function-by-function provenance (all from `stm32usbdfu.js`):
 *  - {@link parseDfuseDescriptor}  ← `getChipInfo`'s `parseDescriptor`
 *  - {@link Stm32Dfuse.clearStatus} ← `STM32DFU_protocol.prototype.clearStatus`
 *  - {@link Stm32Dfuse.loadAddress} ← `.loadAddress`
 *  - erase                          ← `upload_procedure` case 2 (`erase_page`,
 *                                     including the H743 Rev.V sticky-DNBUSY
 *                                     recovery via CLRSTATUS)
 *  - write                          ← `upload_procedure` case 4 (`write`)
 *  - verify (UPLOAD read-back)      ← `upload_procedure` case 5 (`read`)
 *  - {@link Stm32Dfuse.leave}       ← `.leave`
 *
 * Deviations, each deliberate and small:
 *  - The configurator enumerates interfaces through `chrome.usb`'s pre-parsed
 *    configuration; that API does not exist here, so the alternate-setting
 *    strings and the DFU functional descriptor are read by walking the
 *    configuration descriptor over the same standard control transfers
 *    (`getInterfaceDescriptor` / `getString` / `getFunctionalDescriptor` read
 *    the identical bytes, just one request earlier in the chain).
 *  - The read-unprotect flow (`upload_procedure` case 1) is NOT transcribed:
 *    it mass-erases via option bytes and requires a replug mid-flow. A
 *    read-protected board fails the erase with the device's own error status
 *    and the message names this gap.
 *  - Waits go through an injectable `sleep`, so tests drive a virtual clock
 *    instead of really waiting out a 15-second erase.
 */

import { sleep as defaultSleep } from '@heliup/core';

/** DFU class requests — `this.request` upstream. */
export const DFU_REQUEST = {
  DETACH: 0x00,
  DNLOAD: 0x01,
  UPLOAD: 0x02,
  GETSTATUS: 0x03,
  CLRSTATUS: 0x04,
  GETSTATE: 0x05,
  ABORT: 0x06,
} as const;

/** DFU device states — `this.state` upstream. */
export const DFU_STATE = {
  appIDLE: 0,
  appDETACH: 1,
  dfuIDLE: 2,
  dfuDNLOAD_SYNC: 3,
  dfuDNBUSY: 4,
  dfuDNLOAD_IDLE: 5,
  dfuMANIFEST_SYNC: 6,
  dfuMANIFEST: 7,
  dfuMANIFEST_WAIT_RESET: 8,
  dfuUPLOAD_IDLE: 9,
  dfuERROR: 10,
} as const;

/** DFU status codes — `this.status` upstream. */
export const DFU_STATUS_NAMES: Readonly<Record<number, string>> = {
  0x00: 'OK',
  0x01: 'errTARGET',
  0x02: 'errFILE',
  0x03: 'errWRITE',
  0x04: 'errERASE',
  0x05: 'errCHECK_ERASED',
  0x06: 'errPROG',
  0x07: 'errVERIFY',
  0x08: 'errADDRESS',
  0x09: 'errNOTDONE',
  0x0a: 'errFIRMWARE',
  0x0b: 'errVENDOR',
  0x0c: 'errUSBR',
  0x0d: 'errPOR',
  0x0e: 'errUNKNOWN',
  0x0f: 'errSTALLEDPKT',
} as const;

/** DfuSe command bytes carried in a wValue-0 DNLOAD. */
export const DFUSE_CMD = {
  SET_ADDRESS: 0x21,
  ERASE: 0x41,
} as const;

export class DfuError extends Error {
  constructor(operation: string, detail: string) {
    super(`DFU ${operation}: ${detail}`);
    this.name = 'DfuError';
  }
}

/** The two control-transfer primitives the engine runs on. */
export interface DfuseSetup {
  readonly requestType: 'class' | 'standard';
  readonly recipient: 'interface' | 'device';
  readonly request: number;
  readonly value: number;
  readonly index: number;
}

export interface DfuseControlPort {
  /** Must reject on a failed or stalled transfer. */
  controlTransferIn(setup: DfuseSetup, length: number): Promise<Uint8Array>;
  controlTransferOut(setup: DfuseSetup, data?: Uint8Array): Promise<void>;
}

export interface DfuseSector {
  readonly numPages: number;
  readonly startAddress: number;
  readonly pageSize: number;
  readonly totalSize: number;
}

export interface DfuseMemory {
  readonly type: string;
  readonly startAddress: number;
  readonly sectors: readonly DfuseSector[];
  readonly totalSize: number;
}

/**
 * Parse one DfuSe alternate-interface string, e.g.
 * `@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg` (an F40x).
 *
 * Transcribed from `getChipInfo`'s `parseDescriptor`, including the H750
 * SPRacing remap of a known-wrong early-bootloader string and the G474
 * option-bytes trim (a two-bank descriptor splits into five fields; upstream
 * blindly trims to three).
 */
export function parseDfuseDescriptor(str: string): DfuseMemory | null {
  // H750 Partitions: Flash, Config, Firmware, 1x BB Management block + x BB
  // Replacement blocks. Early BL firmware ships an incorrect string.
  if (str === '@External Flash /0x90000000/1001*128Kg,3*128Kg,20*128Ka') {
    str = '@External Flash /0x90000000/998*128Kg,1*128Kg,4*128Kg,21*128Ka';
  }
  const tmp0 = str.replace(/[^\x20-\x7e]+/g, '');
  const tmp1 = tmp0.split('/');
  if (tmp1.length > 3) tmp1.length = 3;
  if (tmp1.length < 3 || tmp1[0] === undefined || !tmp1[0].startsWith('@')) return null;
  const type = tmp1[0].trim().replace('@', '');
  const startAddress = Number.parseInt(tmp1[1] ?? '', 16);
  if (!Number.isFinite(startAddress)) return null;

  const sectors: DfuseSector[] = [];
  let totalSize = 0;
  const tmp2 = (tmp1[2] ?? '').split(',');
  if (tmp2.length < 1) return null;
  for (const part of tmp2) {
    const tmp3 = part.split('*');
    if (tmp3.length !== 2) return null;
    const numPages = Number.parseInt(tmp3[0]!, 10);
    let pageSize = Number.parseInt(tmp3[1]!, 10);
    if (!pageSize) return null;
    // Upstream is a switch whose 'M' case falls through to 'K'.
    const unit = tmp3[1]!.slice(-2, -1);
    if (unit === 'M') pageSize *= 1024 * 1024;
    else if (unit === 'K') pageSize *= 1024;
    sectors.push({
      numPages,
      startAddress: startAddress + totalSize,
      pageSize,
      totalSize: numPages * pageSize,
    });
    totalSize += numPages * pageSize;
  }
  return { type, startAddress, sectors, totalSize };
}

export interface DfuStatus {
  readonly status: number;
  /** `bwPollTimeout` — how long the DEVICE says to wait before the next request. */
  readonly delayMs: number;
  readonly state: number;
}

export interface Stm32DfuseOptions {
  readonly interfaceNumber?: number;
  /** Fallback only; the real value is the functional descriptor's `wTransferSize`. */
  readonly transferSize?: number;
  /** Injectable so tests run on a virtual clock. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onLog?: (message: string) => void;
}

export interface DfuseChipInfo {
  readonly internalFlash?: DfuseMemory;
  readonly optionBytes?: DfuseMemory;
  readonly memories: readonly DfuseMemory[];
  readonly transferSize: number;
}

export interface DfuseDownloadOptions {
  readonly startAddress: number;
  /**
   * Erase EVERY sector (the configurator's "full chip erase" list), not just
   * the ones the image touches. heliup's flash model wants this: the config
   * sectors are wiped on purpose and the `diff all` snapshot restores them.
   * False erases only the sectors the image spans — the configurator's
   * default "local erase".
   */
  readonly eraseAll?: boolean;
  /** Read the image back over UPLOAD and compare — `upload_procedure` case 5. */
  readonly verify?: boolean;
  readonly onProgress?: (bytesTransferred: number, totalBytes: number) => void;
}

const GET_DESCRIPTOR = 6;
const DESCRIPTOR_TYPE_INTERFACE = 4;
const DESCRIPTOR_TYPE_DFU_FUNCTIONAL = 0x21;
const DEFAULT_TRANSFER_SIZE = 2048;

/** How many CLRSTATUS round-trips `clearStatus` may take before giving up. */
const CLEAR_STATUS_LIMIT = 10;

export class Stm32Dfuse {
  private readonly iface: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private fallbackTransferSize: number;
  private chip: DfuseChipInfo | undefined;

  constructor(
    private readonly port: DfuseControlPort,
    options: Stm32DfuseOptions = {},
  ) {
    this.iface = options.interfaceNumber ?? 0;
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.onLog ?? ((): void => undefined);
    this.fallbackTransferSize = options.transferSize ?? DEFAULT_TRANSFER_SIZE;
  }

  // ---- low-level requests -------------------------------------------------

  private classOut(request: number, value: number, data?: Uint8Array): Promise<void> {
    return this.port.controlTransferOut(
      { requestType: 'class', recipient: 'interface', request, value, index: this.iface },
      data,
    );
  }

  private classIn(request: number, value: number, length: number): Promise<Uint8Array> {
    return this.port.controlTransferIn(
      { requestType: 'class', recipient: 'interface', request, value, index: this.iface },
      length,
    );
  }

  async getStatus(): Promise<DfuStatus> {
    const data = await this.classIn(DFU_REQUEST.GETSTATUS, 0, 6);
    if (data.length < 6) throw new DfuError('status', 'short GETSTATUS response');
    return {
      status: data[0]!,
      // delay = data[1] | (data[2] << 8) | (data[3] << 16) — upstream, verbatim.
      delayMs: data[1]! | (data[2]! << 8) | (data[3]! << 16),
      state: data[4]!,
    };
  }

  private clrStatus(): Promise<void> {
    return this.classOut(DFU_REQUEST.CLRSTATUS, 0);
  }

  private dnload(blockNum: number, data: Uint8Array): Promise<void> {
    return this.classOut(DFU_REQUEST.DNLOAD, blockNum, data);
  }

  /**
   * CLRSTATUS until the device reports `dfuIDLE` — upstream `clearStatus`.
   * "General rule to remember is that DFU doesn't like running specific
   * operations while the device isn't in idle state" (their comment).
   */
  async clearStatus(): Promise<DfuStatus> {
    for (let i = 0; i < CLEAR_STATUS_LIMIT; i++) {
      const status = await this.getStatus();
      if (status.state === DFU_STATE.dfuIDLE) return status;
      // Upstream waits the device's own delay between the CLRSTATUS rounds.
      await this.sleep(status.delayMs);
      await this.clrStatus();
    }
    throw new DfuError('clear status', `device would not reach dfuIDLE in ${CLEAR_STATUS_LIMIT} rounds`);
  }

  /**
   * DfuSe "Set Address Pointer" — upstream `loadAddress`, with its exact
   * expectations: the first GETSTATUS must say `dfuDNBUSY` (anything else is
   * "Failed to request address load"), the host waits the device's OWN delay,
   * and the second must say `dfuDNLOAD_IDLE`.
   */
  async loadAddress(address: number): Promise<void> {
    await this.dnload(
      0,
      Uint8Array.of(
        DFUSE_CMD.SET_ADDRESS,
        address & 0xff,
        (address >> 8) & 0xff,
        (address >> 16) & 0xff,
        (address >> 24) & 0xff,
      ),
    );
    const first = await this.getStatus();
    if (first.state !== DFU_STATE.dfuDNBUSY) {
      throw new DfuError('set address', `failed to request address load (state ${first.state})`);
    }
    await this.sleep(first.delayMs);
    const second = await this.getStatus();
    if (second.state !== DFU_STATE.dfuDNLOAD_IDLE) {
      throw this.deviceError('set address', second);
    }
  }

  // ---- descriptors --------------------------------------------------------

  /**
   * The chip's memory map, from its own DfuSe alternate-interface strings,
   * plus the functional descriptor's `wTransferSize`.
   *
   * Same bytes `getChipInfo`/`getFunctionalDescriptor` read upstream, fetched
   * by walking the configuration descriptor (see the header for why).
   */
  async readChipInfo(): Promise<DfuseChipInfo> {
    const header = await this.getDescriptor(0x0200, 9);
    const totalLength = header[2]! | (header[3]! << 8);
    const config = await this.getDescriptor(0x0200, totalLength);

    const stringIndexes: number[] = [];
    let transferSize: number | undefined;
    for (let at = 0; at + 1 < config.length; at += Math.max(config[at]!, 1)) {
      const length = config[at]!;
      const type = config[at + 1]!;
      if (type === DESCRIPTOR_TYPE_INTERFACE && length >= 9) {
        // bInterfaceNumber at +2, iInterface at +8 — one entry per alternate
        // setting, which is how DfuSe publishes one string per memory.
        if (config[at + 2] === this.iface && config[at + 8] !== 0) {
          stringIndexes.push(config[at + 8]!);
        }
      } else if (type === DESCRIPTOR_TYPE_DFU_FUNCTIONAL && length >= 9) {
        transferSize = config[at + 5]! | (config[at + 6]! << 8);
      }
    }

    const memories: DfuseMemory[] = [];
    for (const index of stringIndexes) {
      const parsed = parseDfuseDescriptor(await this.getStringDescriptor(index));
      if (parsed !== null) memories.push(parsed);
    }
    const byType = (name: string): DfuseMemory | undefined =>
      memories.find((memory) => memory.type.toLowerCase().replace(' ', '_') === name);
    const chip: DfuseChipInfo = {
      ...(byType('internal_flash') !== undefined ? { internalFlash: byType('internal_flash')! } : {}),
      ...(byType('option_bytes') !== undefined ? { optionBytes: byType('option_bytes')! } : {}),
      memories,
      transferSize: transferSize ?? this.fallbackTransferSize,
    };
    this.chip = chip;
    this.log(`DFU transfer size ${chip.transferSize}`);
    return chip;
  }

  private getDescriptor(value: number, length: number): Promise<Uint8Array> {
    return this.port.controlTransferIn(
      { requestType: 'standard', recipient: 'device', request: GET_DESCRIPTOR, value, index: 0 },
      length,
    );
  }

  private async getStringDescriptor(index: number): Promise<string> {
    // Upstream `getString`: GET_DESCRIPTOR string, language index 0, UTF-16LE
    // payload after a 2-byte header.
    const data = await this.getDescriptor(0x0300 | index, 255);
    const length = data[0] ?? 0;
    let out = '';
    for (let i = 2; i + 1 < Math.min(length, data.length); i += 2) {
      out += String.fromCharCode(data[i]! | (data[i + 1]! << 8));
    }
    return out;
  }

  // ---- the erase → write → verify path ------------------------------------

  /**
   * Erase and write `image` at `startAddress`. The transcription of
   * `upload_procedure` cases 0 (size check), 2 (erase), 4 (write) and 5
   * (verify), minus the chrome plumbing.
   */
  async download(image: Uint8Array, options: DfuseDownloadOptions): Promise<void> {
    const chip = this.chip ?? (await this.readChipInfo());
    const flash = chip.internalFlash;
    if (flash === undefined) {
      throw new DfuError('download', 'device reports no internal flash — cannot flash it');
    }
    // Case 0's size check: refuse BEFORE anything is erased.
    const available = flash.totalSize - (options.startAddress - flash.startAddress);
    if (options.startAddress < flash.startAddress || image.length > available) {
      throw new DfuError(
        'download',
        `image (${image.length} bytes at 0x${options.startAddress.toString(16)}) does not fit ` +
          `flash (${flash.totalSize} bytes at 0x${flash.startAddress.toString(16)})`,
      );
    }

    await this.clearStatus();
    await this.erase(flash, image, options);
    await this.write(chip, image, options);
    if (options.verify !== false) await this.verify(chip, image, options);
  }

  /**
   * SECTOR-BY-SECTOR ERASE — `upload_procedure` case 2, and the load-bearing
   * difference from the driver this replaced. The DfuSe mass-erase command
   * (0x41 with no address) is deliberately never sent: its single busy window
   * is the whole chip's erase time, the bootloader's reported poll delay for
   * it is not to be trusted, and a GETSTATUS landing inside that window
   * dropped a real board off the bus. Per-sector, every busy window is one
   * sector long and the reported delay is honest.
   */
  private async erase(
    flash: DfuseMemory,
    image: Uint8Array,
    options: DfuseDownloadOptions,
  ): Promise<void> {
    const imageStart = options.startAddress;
    const imageEnd = imageStart + image.length - 1;
    const pages: number[] = [];
    for (const sector of flash.sectors) {
      for (let page = 0; page < sector.numPages; page++) {
        const pageStart = sector.startAddress + page * sector.pageSize;
        const pageEnd = pageStart + sector.pageSize - 1;
        if (options.eraseAll === true) {
          pages.push(pageStart);
        } else {
          // Upstream's local-erase overlap test (starts_in_page / ends_in_page
          // / spans_page), for one contiguous image.
          if (imageStart <= pageEnd && imageEnd >= pageStart) pages.push(pageStart);
        }
      }
    }
    if (pages.length === 0) throw new DfuError('erase', 'no flash pages to erase');
    this.log(`erasing ${pages.length} sector(s)…`);

    for (const pageAddr of pages) {
      await this.dnload(
        0,
        Uint8Array.of(
          DFUSE_CMD.ERASE,
          pageAddr & 0xff,
          (pageAddr >> 8) & 0xff,
          (pageAddr >> 16) & 0xff,
          (pageAddr >> 24) & 0xff,
        ),
      );
      const first = await this.getStatus();
      if (first.state !== DFU_STATE.dfuDNBUSY) {
        // "Failed to initiate page erase" upstream.
        throw new DfuError(
          'erase',
          `failed to initiate page erase at 0x${pageAddr.toString(16)} (state ${first.state})`,
        );
      }
      // The device says how long THIS sector takes; wait exactly that. The
      // log line is the bench's evidence for whether that report is honest —
      // the DFU-rework ladder's assumption 1 — and per-sector visibility is
      // one of its exit criteria.
      this.log(`  sector 0x${pageAddr.toString(16)}: device says ${first.delayMs} ms`);
      await this.sleep(first.delayMs);
      const second = await this.getStatus();
      if (second.state === DFU_STATE.dfuDNBUSY) {
        // H743 Rev.V (probably other H7 Rev.Vs also) remains in dfuDNBUSY
        // after the specified delay. STM32CubeProgrammer's undocumented
        // procedure, transcribed: CLRSTATUS (lands in errUNKNOWN/dfuERROR),
        // CLRSTATUS again (OK/dfuIDLE), treat the erase as finished.
        this.log(`erase at 0x${pageAddr.toString(16)}: dfuDNBUSY after timeout, clearing`);
        await this.clearStatus();
        const cleared = await this.getStatus();
        if (cleared.state !== DFU_STATE.dfuIDLE) {
          throw new DfuError(
            'erase',
            `failed to erase page 0x${pageAddr.toString(16)} (did not reach dfuIDLE after clearing)`,
          );
        }
      } else if (second.state !== DFU_STATE.dfuDNLOAD_IDLE) {
        throw this.deviceError('erase', second, `page 0x${pageAddr.toString(16)}`);
      }
    }
  }

  /** `upload_procedure` case 4: numbered DNLOADs from wValue 2. */
  private async write(
    chip: DfuseChipInfo,
    image: Uint8Array,
    options: DfuseDownloadOptions,
  ): Promise<void> {
    this.log('writing data…');
    await this.loadAddress(options.startAddress);
    let wBlockNum = 2; // required by DFU
    for (let offset = 0; offset < image.length; offset += chip.transferSize, wBlockNum++) {
      const chunk = image.subarray(offset, Math.min(offset + chip.transferSize, image.length));
      await this.dnload(wBlockNum, chunk);
      const first = await this.getStatus();
      if (first.state !== DFU_STATE.dfuDNBUSY) {
        throw new DfuError(
          'write',
          `failed to initiate write of ${chunk.length} bytes at offset ${offset} (state ${first.state})`,
        );
      }
      await this.sleep(first.delayMs);
      const second = await this.getStatus();
      if (second.state !== DFU_STATE.dfuDNLOAD_IDLE) {
        throw this.deviceError('write', second, `${chunk.length} bytes at offset ${offset}`);
      }
      options.onProgress?.(Math.min(offset + chunk.length, image.length), image.length);
    }
  }

  /**
   * `upload_procedure` case 5: read the image back over UPLOAD and compare
   * byte for byte. The independent read is the proof — the write checking its
   * own ACKs is the flash checking its own work.
   */
  private async verify(
    chip: DfuseChipInfo,
    image: Uint8Array,
    options: DfuseDownloadOptions,
  ): Promise<void> {
    this.log('verifying data…');
    await this.clearStatus();
    await this.loadAddress(options.startAddress);
    await this.clearStatus();
    let wBlockNum = 2;
    for (let offset = 0; offset < image.length; offset += chip.transferSize, wBlockNum++) {
      const want = image.subarray(offset, Math.min(offset + chip.transferSize, image.length));
      const got = await this.classIn(DFU_REQUEST.UPLOAD, wBlockNum, want.length);
      for (let i = 0; i < want.length; i++) {
        if (got[i] !== want[i]) {
          throw new DfuError(
            'verify',
            `flash differs at 0x${(options.startAddress + offset + i).toString(16)}: ` +
              `expected 0x${want[i]!.toString(16)}, read 0x${(got[i] ?? -1).toString(16)}`,
          );
        }
      }
    }
    this.log(`verification successful, matching ${image.length} bytes`);
  }

  /**
   * Leave DFU and boot the written firmware — upstream `leave`: clearStatus →
   * set the address pointer to the program start → a ZERO-length DNLOAD → one
   * GETSTATUS to trigger manifestation. The device typically drops off USB
   * mid-answer; the caller treats errors past the zero-length DNLOAD as the
   * reboot happening.
   */
  async leave(address: number): Promise<void> {
    await this.clearStatus();
    await this.loadAddress(address);
    await this.dnload(0, new Uint8Array(0));
    await this.getStatus();
  }

  private deviceError(operation: string, status: DfuStatus, what?: string): DfuError {
    const name = DFU_STATUS_NAMES[status.status] ?? `status ${status.status}`;
    // Best effort — the device is in dfuERROR and stays unusable until cleared.
    void this.clrStatus().catch(() => undefined);
    return new DfuError(
      operation,
      `${what !== undefined ? `${what}: ` : ''}device reports ${name} (state ${status.state})` +
        (status.status === 0x0b
          ? ' — errVENDOR here usually means the chip is read-protected; heliup does not ' +
            'transcribe the configurator’s unprotect flow, use the Rotorflight Configurator once'
          : ''),
    );
  }
}
