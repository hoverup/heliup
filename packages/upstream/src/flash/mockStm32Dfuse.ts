// SPDX-License-Identifier: GPL-3.0-only

import {
  DFUSE_CMD,
  DFU_REQUEST,
  DFU_STATE,
  parseDfuseDescriptor,
  type DfuseControlPort,
  type DfuseMemory,
  type DfuseSetup,
} from './stm32Dfuse.js';

/**
 * A scripted STM32 DfuSe bootloader that behaves like the silicon on the
 * bench — including the way the real one FAILED.
 *
 * ## Why the old mock had to go
 *
 * The previous `FakeDfuDevice` answered every GETSTATUS instantly, whatever
 * the timing: send an erase, poll immediately, poll again — always a polite
 * `dfuDNBUSY` then `dfuDNLOAD_IDLE`. So a driver that polled a busy bootloader
 * PASSED, and heliup shipped exactly that driver: on a real Goosky S2 the
 * GETSTATUS it sent mid-mass-erase knocked the device off the bus
 * (`The device was disconnected`, bench 2026-08-06). The mock agreed with the
 * bug — the reset-before-verify lesson, one protocol over.
 *
 * ## What this one models
 *
 * - **Time.** A virtual clock (`now`), advanced only by {@link sleep}. Pass
 *   that `sleep` to the engine and every wait is accounted for without a test
 *   ever really waiting out a 15-second erase.
 * - **Busy means BUSY.** An erase or write runs from the GETSTATUS that
 *   triggers it (AN3156: execution begins on receipt of DFU_GETSTATUS) until
 *   its duration has elapsed on the virtual clock. ANY transfer landing inside
 *   that window throws the disconnect the bench produced, and the device stays
 *   dead — a driver that polls one millisecond early fails its test.
 * - **Honest per-sector delays, a LYING mass-erase delay.** For a sector erase
 *   the reported `bwPollTimeout` equals the real duration, which is how the
 *   silicon behaves and why the configurator's per-sector path works. For the
 *   DfuSe MASS erase (0x41, no address) the reported delay is a fraction of
 *   the real ~15 s — modelling the under-report that made the old driver's
 *   "wait bwPollTimeout, poll again" land inside the erase. Nothing that
 *   drives a mass erase against this mock can pass.
 * - **NOR flash.** Cells start non-blank, an erase sets a page to 0xFF, and a
 *   write can only clear bits (`flash[i] &= data[i]`). Skipping an erase
 *   produces wrong bytes that the read-back verify then catches — the same
 *   modelling choice `tools/am32-model` found to be load-bearing.
 * - **The descriptors.** The configuration descriptor (one alternate per
 *   memory, plus the DFU functional descriptor with `wTransferSize`) and the
 *   DfuSe strings, so `readChipInfo` exercises its real parse path.
 */

export interface MockStm32DfuseOptions {
  /** DfuSe internal-flash string. Default: a real STM32F405. */
  readonly internalFlash?: string;
  /** Additional alternate-setting strings (option bytes, OTP, …). */
  readonly extraMemories?: readonly string[];
  readonly wTransferSize?: number;
  /** Real mass-erase duration on the virtual clock. ~15 s on an F405. */
  readonly massEraseDurationMs?: number;
  /** What the bootloader CLAIMS a mass erase takes — the under-report. */
  readonly massEraseReportedMs?: number;
  /** Milliseconds per byte of sector being erased (honest, also reported). */
  readonly eraseMsPer64k?: number;
  /** After each erase completes, stay dfuDNBUSY until two CLRSTATUS (H743 Rev.V). */
  readonly stickyBusyAfterErase?: boolean;
  /** The write DNLOAD with this wValue completes into dfuERROR/errVERIFY. */
  readonly errorOnBlock?: number;
}

const F405_INTERNAL_FLASH = '@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg';
const F405_OPTION_BYTES = '@Option Bytes  /0x1FFFC000/01*016 e';

type PendingOp =
  | { kind: 'erase'; address: number; size: number; durationMs: number; reportedMs: number }
  | { kind: 'mass-erase'; durationMs: number; reportedMs: number }
  | { kind: 'set-address'; address: number }
  | { kind: 'write'; block: number; data: Uint8Array }
  | { kind: 'manifest' };

export class MockStm32Dfuse implements DfuseControlPort {
  /** Virtual milliseconds. Advanced only by {@link sleep}. */
  now = 0;
  /** Everything the host did, in order — what tests assert against. */
  readonly log: string[] = [];
  /** The flash array. Starts non-blank so an unerased write is visible. */
  readonly flash: Uint8Array;
  readonly layout: DfuseMemory;
  left = false;

  private readonly opts: MockStm32DfuseOptions;
  private readonly strings: string[];
  private state: number = DFU_STATE.dfuIDLE;
  private status = 0;
  private pending: PendingOp | undefined;
  private busyUntil = 0;
  private addressPointer: number;
  private dead: string | undefined;
  private stickyClearsLeft = 0;

  constructor(options: MockStm32DfuseOptions = {}) {
    this.opts = options;
    const flashString = options.internalFlash ?? F405_INTERNAL_FLASH;
    this.strings = [flashString, ...(options.extraMemories ?? [F405_OPTION_BYTES])];
    const layout = parseDfuseDescriptor(flashString);
    if (layout === null) throw new Error(`mock given an unparseable flash string: ${flashString}`);
    this.layout = layout;
    this.flash = new Uint8Array(layout.totalSize).fill(0x27); // non-blank NOR
    this.addressPointer = layout.startAddress;
  }

  /** Hand this to the engine: the only thing that moves the clock. */
  readonly sleep = async (ms: number): Promise<void> => {
    this.now += ms;
  };

  private die(why: string): never {
    this.dead = why;
    // The exact failure mode from the bench: Chrome reports the device gone.
    throw new Error(`The device was disconnected. (${why})`);
  }

  private guardAlive(): void {
    if (this.dead !== undefined) throw new Error(`The device was disconnected. (${this.dead})`);
    if (this.left) throw new Error('device left DFU mode');
  }

  /** Any transfer inside a busy window kills the link — what real silicon did. */
  private guardBusy(what: string): void {
    if (this.state === DFU_STATE.dfuDNBUSY && this.now < this.busyUntil) {
      this.die(
        `${what} arrived ${this.busyUntil - this.now}ms before the flash finished — ` +
          'polled while busy, as on the bench 2026-08-06',
      );
    }
  }

  private eraseDurationMs(size: number): number {
    return Math.max(1, Math.round((size / 65536) * (this.opts.eraseMsPer64k ?? 1200)));
  }

  private pageAt(address: number): { start: number; size: number } | undefined {
    for (const sector of this.layout.sectors) {
      for (let page = 0; page < sector.numPages; page++) {
        const start = sector.startAddress + page * sector.pageSize;
        if (address === start) return { start, size: sector.pageSize };
      }
    }
    return undefined;
  }

  async controlTransferOut(setup: DfuseSetup, data?: Uint8Array): Promise<void> {
    this.guardAlive();
    this.guardBusy(`OUT request ${setup.request}`);
    const bytes = data ?? new Uint8Array(0);
    switch (setup.request) {
      case DFU_REQUEST.DNLOAD:
        this.acceptDnload(setup.value, bytes);
        return;
      case DFU_REQUEST.CLRSTATUS:
        this.log.push('clrstatus');
        if (this.stickyClearsLeft > 1) {
          // First CLRSTATUS of the H743 Rev.V dance: (errUNKNOWN, dfuERROR).
          this.stickyClearsLeft -= 1;
          this.status = 0x0e;
          this.state = DFU_STATE.dfuERROR;
        } else {
          this.stickyClearsLeft = 0;
          this.status = 0;
          this.state = DFU_STATE.dfuIDLE;
        }
        return;
      case DFU_REQUEST.ABORT:
        this.log.push('abort');
        this.state = DFU_STATE.dfuIDLE;
        return;
      default:
        throw new Error(`mock: unexpected OUT request ${setup.request}`);
    }
  }

  private acceptDnload(value: number, bytes: Uint8Array): void {
    if (this.state === DFU_STATE.dfuERROR) {
      throw new Error('mock: DNLOAD while in dfuERROR — clear status first');
    }
    if (value === 0 && bytes.length === 0) {
      this.log.push('manifest');
      this.pending = { kind: 'manifest' };
      this.state = DFU_STATE.dfuMANIFEST_SYNC;
      return;
    }
    if (value === 0 && bytes[0] === DFUSE_CMD.ERASE && bytes.length === 1) {
      // THE COMMAND THE CONFIGURATOR NEVER SENDS. Modelled with the
      // under-reported poll delay that sank the old driver.
      this.log.push('mass-erase(no-address)');
      this.pending = {
        kind: 'mass-erase',
        durationMs: this.opts.massEraseDurationMs ?? 15_000,
        reportedMs: this.opts.massEraseReportedMs ?? 104,
      };
      this.state = DFU_STATE.dfuDNLOAD_SYNC;
      return;
    }
    if (value === 0 && bytes[0] === DFUSE_CMD.ERASE && bytes.length === 5) {
      const address =
        (bytes[1]! | (bytes[2]! << 8) | (bytes[3]! << 16) | (bytes[4]! << 24)) >>> 0;
      const page = this.pageAt(address);
      if (page === undefined) {
        this.log.push(`erase:0x${address.toString(16)}:not-a-page`);
        this.status = 0x08; // errADDRESS
        this.state = DFU_STATE.dfuERROR;
        return;
      }
      const durationMs = this.eraseDurationMs(page.size);
      this.log.push(`erase:0x${address.toString(16)}`);
      this.pending = { kind: 'erase', address, size: page.size, durationMs, reportedMs: durationMs };
      this.state = DFU_STATE.dfuDNLOAD_SYNC;
      return;
    }
    if (value === 0 && bytes[0] === DFUSE_CMD.SET_ADDRESS && bytes.length === 5) {
      const address =
        (bytes[1]! | (bytes[2]! << 8) | (bytes[3]! << 16) | (bytes[4]! << 24)) >>> 0;
      this.log.push(`set-address:0x${address.toString(16)}`);
      this.pending = { kind: 'set-address', address };
      this.state = DFU_STATE.dfuDNLOAD_SYNC;
      return;
    }
    if (value >= 2) {
      this.log.push(`write:${value}`);
      this.pending = { kind: 'write', block: value, data: bytes.slice() };
      this.state = DFU_STATE.dfuDNLOAD_SYNC;
      return;
    }
    throw new Error(`mock: unrecognised DNLOAD wValue ${value} length ${bytes.length}`);
  }

  async controlTransferIn(setup: DfuseSetup, length: number): Promise<Uint8Array> {
    this.guardAlive();
    if (setup.requestType === 'standard') return this.descriptor(setup.value, length);
    this.guardBusy(`IN request ${setup.request}`);
    if (setup.request === DFU_REQUEST.GETSTATUS) return this.getStatusResponse();
    if (setup.request === DFU_REQUEST.UPLOAD) return this.upload(setup.value, length);
    throw new Error(`mock: unexpected IN request ${setup.request}`);
  }

  private getStatusResponse(): Uint8Array {
    // A pending op starts executing on THIS request — AN3156's model. It stays
    // pending until the GETSTATUS that finds its time elapsed applies it.
    if (this.pending !== undefined && this.state === DFU_STATE.dfuDNLOAD_SYNC) {
      const op = this.pending;
      const durationMs =
        op.kind === 'erase' || op.kind === 'mass-erase'
          ? op.durationMs
          : op.kind === 'write'
            ? 20
            : 0;
      // For a sector erase the report is HONEST; for the mass erase it is the
      // under-report that sank the old driver.
      const reportedMs =
        op.kind === 'erase' || op.kind === 'mass-erase' ? op.reportedMs : durationMs;
      this.busyUntil = this.now + durationMs;
      this.state = DFU_STATE.dfuDNBUSY;
      return this.statusBytes(0, reportedMs, DFU_STATE.dfuDNBUSY);
    }
    if (this.state === DFU_STATE.dfuMANIFEST_SYNC) {
      // Manifestation: answer once, then the device reboots away.
      this.pending = undefined;
      this.left = true;
      return this.statusBytes(0, 0, DFU_STATE.dfuMANIFEST);
    }
    if (this.state === DFU_STATE.dfuDNBUSY) {
      this.guardBusy('GETSTATUS');
      // The op's time has passed: apply its effect now.
      this.completePending();
      return this.statusBytes(this.status, 0, this.state);
    }
    return this.statusBytes(this.status, 0, this.state);
  }

  private completePending(): void {
    const op = this.pending;
    this.pending = undefined;
    // Sticky-busy replays land here with nothing pending; the state machine
    // stays wherever the sticky dance has it.
    if (op === undefined) return;
    if (op.kind === 'erase') {
      this.flash.fill(0xff, op.address - this.layout.startAddress, op.address - this.layout.startAddress + op.size);
      if (this.opts.stickyBusyAfterErase === true) {
        // H743 Rev.V: the erase HAS finished, but the state stays dfuDNBUSY
        // until two CLRSTATUS rounds — see the erase transcription.
        this.stickyClearsLeft = 2;
        this.state = DFU_STATE.dfuDNBUSY;
        this.busyUntil = this.now;
        return;
      }
      this.state = DFU_STATE.dfuDNLOAD_IDLE;
      return;
    }
    if (op.kind === 'mass-erase') {
      this.flash.fill(0xff);
      this.state = DFU_STATE.dfuDNLOAD_IDLE;
      return;
    }
    if (op.kind === 'write') {
      if (op.block === this.opts.errorOnBlock) {
        this.status = 0x07; // errVERIFY
        this.state = DFU_STATE.dfuERROR;
        return;
      }
      const transferSize = this.opts.wTransferSize ?? 2048;
      const offset = this.addressPointer - this.layout.startAddress + (op.block - 2) * transferSize;
      for (let i = 0; i < op.data.length; i++) {
        // NOR: programming can only clear bits.
        this.flash[offset + i] = (this.flash[offset + i] ?? 0) & op.data[i]!;
      }
      this.state = DFU_STATE.dfuDNLOAD_IDLE;
      return;
    }
    if (op.kind === 'set-address') this.addressPointer = op.address;
    this.state = DFU_STATE.dfuDNLOAD_IDLE;
  }

  private upload(block: number, length: number): Uint8Array {
    if (this.state !== DFU_STATE.dfuIDLE && this.state !== DFU_STATE.dfuUPLOAD_IDLE) {
      throw new Error(`mock: UPLOAD in state ${this.state}`);
    }
    this.log.push(`upload:${block}`);
    this.state = DFU_STATE.dfuUPLOAD_IDLE;
    const transferSize = this.opts.wTransferSize ?? 2048;
    const offset = this.addressPointer - this.layout.startAddress + (block - 2) * transferSize;
    return this.flash.slice(offset, offset + length);
  }

  private statusBytes(status: number, delayMs: number, state: number): Uint8Array {
    return Uint8Array.of(status, delayMs & 0xff, (delayMs >> 8) & 0xff, (delayMs >> 16) & 0xff, state, 0);
  }

  // ---- descriptors --------------------------------------------------------

  private descriptor(value: number, length: number): Uint8Array {
    const kind = value >> 8;
    if (kind === 2) return this.configDescriptor().slice(0, length);
    if (kind === 3) {
      const index = value & 0xff;
      const text = this.strings[index - 4];
      if (text === undefined) throw new Error(`mock: no string descriptor ${index}`);
      const bytes = new Uint8Array(2 + text.length * 2);
      bytes[0] = bytes.length;
      bytes[1] = 3;
      for (let i = 0; i < text.length; i++) {
        bytes[2 + i * 2] = text.charCodeAt(i) & 0xff;
        bytes[3 + i * 2] = text.charCodeAt(i) >> 8;
      }
      return bytes.slice(0, length);
    }
    throw new Error(`mock: unexpected descriptor request 0x${value.toString(16)}`);
  }

  private configDescriptor(): Uint8Array {
    const parts: number[] = [];
    // One interface descriptor per alternate setting (per memory), then the
    // DFU functional descriptor — the ST bootloader's layout.
    this.strings.forEach((_, alt) => {
      // bLength, INTERFACE(4), bInterfaceNumber, bAlternateSetting,
      // bNumEndpoints, class 0xFE (app-specific), subclass 1 (DFU),
      // protocol 2 (DFU mode), iInterface.
      parts.push(9, 4, 0, alt, 0, 0xfe, 0x01, 0x02, 4 + alt);
    });
    const transferSize = this.opts.wTransferSize ?? 2048;
    parts.push(9, 0x21, 0x0b, 0xff, 0x00, transferSize & 0xff, transferSize >> 8, 0x1a, 0x01);
    const total = 9 + parts.length;
    const bytes = new Uint8Array(total);
    bytes.set([9, 2, total & 0xff, total >> 8, this.strings.length, 1, 0, 0x80, 0x32], 0);
    bytes.set(parts, 9);
    return bytes;
  }
}
