// SPDX-License-Identifier: GPL-3.0-only

import {
  FOURWAY_ACK,
  FOURWAY_CMD,
  FourWayHostParser,
  crc16Xmodem,
  type SerialTransport,
  type Unsubscribe,
} from '@heliup/core';
import { AM32_LAYOUT_SIZE, AM32_MCU_VARIANTS, AM32_NAME_SIZE } from './am32.js';
import { SlipParser, slipEncode } from './esp.js';
import {
  CRSF_ADDRESS,
  CRSF_ELRS_SERIAL_NUMBER,
  CRSF_FRAMETYPE,
  CRSF_SYNC_BYTE,
  CrsfParser,
  encodeCrsfFrame,
  type CrsfFrame,
} from './crsf.js';

/**
 * Build the device→host 4-way frame (start 0x2E, trailing ACK).
 *
 * The wire length byte cannot express "empty": 0 means 256. Real firmware
 * therefore answers data-less commands with a single dummy byte, and so does
 * this mock — otherwise the host would sit waiting for 256 bytes that never
 * arrive.
 */
function encodeFourWayResponse(
  command: number,
  address: number,
  body: Uint8Array,
  ack: number,
): Uint8Array {
  const payload = body.length === 0 ? Uint8Array.of(0) : body;
  const frame = new Uint8Array(5 + payload.length + 3);
  frame[0] = 0x2e;
  frame[1] = command;
  frame[2] = (address >> 8) & 0xff;
  frame[3] = address & 0xff;
  frame[4] = payload.length & 0xff;
  frame.set(payload, 5);
  frame[5 + payload.length] = ack;
  const crc = crc16Xmodem(frame.subarray(0, 6 + payload.length));
  frame[6 + payload.length] = (crc >> 8) & 0xff;
  frame[7 + payload.length] = crc & 0xff;
  return frame;
}

export interface MockFourWayOptions {
  readonly escCount?: number;
  /** AM32 firmware version reported through the EEPROM page. */
  readonly version?: string;
  readonly name?: string;
  readonly interfaceName?: string;
  /** Device signature reported by DeviceInitFlash; picks the MCU variant. */
  readonly signature?: number;
  /**
   * Called once the exit response has been written. A real FC takes the link
   * back at this point and speaks MSP again.
   */
  readonly onExit?: () => void;
}

/**
 * A pretend FC-in-4-way-mode with AM32 ESCs behind it: parses host frames,
 * keeps a flash image per ESC, and answers like the real interface.
 */
export class MockFourWayDevice {
  private readonly parser = new FourWayHostParser();
  private inbox: Promise<void> = Promise.resolve();
  readonly escCount: number;
  readonly interfaceName: string;
  readonly signature: number;
  /** Per-ESC flash contents, keyed by absolute address. */
  readonly flash = new Map<number, Map<number, number>>();
  readonly commands: number[] = [];
  selectedEsc: number | undefined;
  /**
   * Make the bootloader handshake fail, the way a real one intermittently
   * does. Tests override this to prove the retry path.
   */
  failInitFlash: () => boolean = () => false;
  /** Fail the next DeviceWrite, the way a dropped link mid-flash would. */
  failWrite: () => boolean = () => false;
  /**
   * Swallow the response to a command the device has ALREADY carried out.
   *
   * This is the failure that makes retrying a write a correctness question
   * rather than a convenience: the ESC did the work, the ACK never arrived, so
   * the host retries a command whose effect is already in flash. Given the
   * command byte; return true to drop that answer.
   */
  dropResponse: (command: number) => boolean = () => false;
  /** Observe each page erase — for asserting what a flash touched. */
  onPageErase: ((address: number) => void) | undefined;
  /** Observe each write address, in order. */
  onWriteAddress: ((address: number) => void) | undefined;
  mode: number | undefined;
  /** Set by DeviceReset: out of the bootloader, running firmware. */
  booted = false;
  /** What a power cycle (or a fresh 4-way entry) does — back in the bootloader. */
  powerCycle(): void {
    this.booted = false;
  }
  exited = false;
  private unsubscribe: Unsubscribe | undefined;
  private readonly onExit: (() => void) | undefined;
  resets = 0;
  readonly erasedPages: number[] = [];

  constructor(
    private readonly transport: SerialTransport,
    options: MockFourWayOptions = {},
  ) {
    this.escCount = options.escCount ?? 1;
    this.interfaceName = options.interfaceName ?? 'm4wFCIntf';
    this.signature = options.signature ?? 0x1f06; // STM32F051
    this.onExit = options.onExit;
    const version = (options.version ?? '2.20').split('.');
    const name = options.name ?? 'AM32_F051_16';
    // Laid out like a real AM32 ESC: a 32-byte name block immediately below
    // the settings page, and the version in MAIN/SUB_REVISION at 0x03/0x04.
    const eepromOffset = AM32_MCU_VARIANTS[this.signature]?.eepromOffset ?? 0x7c00;
    for (let esc = 0; esc < this.escCount; esc++) {
      const memory = new Map<number, number>();
      const settings = new Uint8Array(AM32_LAYOUT_SIZE).fill(0);
      settings[0] = 0x01; // boot byte
      settings[1] = 0x02; // layout revision
      settings[2] = 0x08; // bootloader revision
      settings[3] = Number(version[0] ?? 2); // MAIN_REVISION
      settings[4] = Number(version[1] ?? 20); // SUB_REVISION
      settings.forEach((byte, index) => memory.set(eepromOffset + index, byte));

      const nameBlock = new Uint8Array(AM32_NAME_SIZE).fill(0);
      for (let i = 0; i < Math.min(name.length, AM32_NAME_SIZE); i++) {
        nameBlock[i] = name.charCodeAt(i);
      }
      nameBlock.forEach((byte, index) =>
        memory.set(eepromOffset - AM32_NAME_SIZE + index, byte),
      );
      this.flash.set(esc, memory);
    }
    this.unsubscribe = transport.onData((chunk) => {
      this.inbox = this.inbox.then(() => this.handle(chunk));
    });
  }

  /**
   * Stop listening. A real FC drops the 4-way interface when told to exit and
   * goes back to MSP; a mock that keeps parsing would try to read MSP frames
   * as 4-way ones.
   */
  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private memory(): Map<number, number> {
    return this.flash.get(this.selectedEsc ?? 0) ?? new Map<number, number>();
  }

  private async handle(chunk: Uint8Array): Promise<void> {
    for (const frame of this.parser.push(chunk)) {
      this.commands.push(frame.command);
      const { command, address, payload } = frame;
      let response = new Uint8Array(0);
      let ack: number = FOURWAY_ACK.OK;

      switch (command) {
        case FOURWAY_CMD.InterfaceTestAlive:
          break;
        case FOURWAY_CMD.InterfaceGetName:
          response = Uint8Array.from(
            [...this.interfaceName].map((character) => character.charCodeAt(0)),
          );
          break;
        case FOURWAY_CMD.InterfaceGetVersion:
          // What Rotorflight actually sends: 20006 packed as HI/LO = 20.0.6.
          response = Uint8Array.of(200, 6);
          break;
        case FOURWAY_CMD.InterfaceExit:
          this.exited = true;
          // A fresh 4-way session gets the bootloader back: DeviceInitFlash
          // does not merely talk to a bootloader that happens to be running,
          // it bit-bangs the ESC INTO it. So a reset only ends THIS session —
          // which is the distinction that matters, because a verify in the
          // same session after a reset cannot work.
          this.booted = false;
          break;
        case FOURWAY_CMD.DeviceInitFlash: {
          const index = payload[0] ?? 0;
          if (index >= this.escCount) ack = FOURWAY_ACK.I_INVALID_CHANNEL;
          // Already restarted into firmware — the bootloader is gone. heliup
          // shipped a verify AFTER the reset and a real S2 Ultra answered
          // exactly this on 2026-08-04; a mock that kept talking is why no
          // test caught it.
          else if (this.booted) ack = FOURWAY_ACK.D_GENERAL_ERROR;
          else if (this.failInitFlash()) ack = FOURWAY_ACK.D_GENERAL_ERROR;
          else {
            this.selectedEsc = index;
            // [sigLo, sigHi, bootloaderInput, interfaceMode] — the host reads
            // the signature little-endian, so 0x1F06 is (0x06, 0x1f).
            response = Uint8Array.of(
              this.signature & 0xff,
              (this.signature >> 8) & 0xff,
              0x35,
              0x01,
            );
          }
          break;
        }
        case FOURWAY_CMD.InterfaceSetMode:
          this.mode = payload[0];
          break;
        case FOURWAY_CMD.DevicePageErase: {
          // On an ARM AM32 part this command is a NO-OP: the bootloader checks
          // the CRC and the address, ACKs, and returns without erasing
          // (AM32-bootloader bootloader/main.c, CMD_ERASE_FLASH). So nothing
          // happens to `memory` here — and a real S2 Ultra went further and
          // BAD_ACKed it, which is why the AM32 path no longer sends it at all.
          //
          // The parameter is a page NUMBER; the FC scales it (`page << 2` for
          // ARM). Recorded the same way so a test that asserts what was asked
          // for is asserting the real request.
          const requested = (payload[0] ?? 0) * 1024;
          this.erasedPages.push(requested);
          this.onPageErase?.(requested);
          break;
        }
        case FOURWAY_CMD.DeviceWrite: {
          if (this.failWrite()) {
            ack = FOURWAY_ACK.D_COMMAND_FAILED;
            break;
          }
          this.onWriteAddress?.(address);
          const memory = this.memory();
          // The erase is IMPLICIT, inside save_flash_nolib():
          //   if ((add % page_size) == 0) { ...erase the page at add... }
          // Modelling it here rather than on the erase command is what makes
          // the mock agree with tools/am32-model, which runs the real routine.
          const pageSize = AM32_MCU_VARIANTS[this.signature]?.pageSize ?? 1024;
          if (address % pageSize === 0) {
            this.erasedPages.push(address);
            for (let offset = 0; offset < pageSize; offset++) memory.delete(address + offset);
            this.onPageErase?.(address);
          }
          payload.forEach((byte, index) => memory.set(address + index, byte));
          break;
        }
        case FOURWAY_CMD.DeviceRead:
        case FOURWAY_CMD.DeviceReadEEprom: {
          const length = payload[0] === 0 ? 256 : (payload[0] ?? 0);
          const memory = this.memory();
          response = Uint8Array.from(
            Array.from({ length }, (_, index) => memory.get(address + index) ?? 0xff),
          );
          break;
        }
        case FOURWAY_CMD.DeviceReset:
          this.resets++;
          // The ESC leaves its bootloader and runs what is in flash. It does
          // not answer DeviceInitFlash again without re-entering, which is why
          // a reset must be the LAST thing done to it.
          this.booted = true;
          break;
        default:
          ack = FOURWAY_ACK.I_INVALID_CMD;
      }
      // Everything above has already happened to the flash by this point —
      // dropping the answer leaves the host to time out and retry.
      if (this.dropResponse(command)) continue;
      await this.transport.write(encodeFourWayResponse(command, address, response, ack));
      // The exit ACK is the last frame this interface sends; only then does
      // the FC have the link back.
      if (command === FOURWAY_CMD.InterfaceExit) this.onExit?.();
    }
  }
}

export interface MockCrsfOptions {
  /** The address this device answers to. Receivers use 0xEC. */
  readonly deviceAddress?: number;
  readonly displayName?: string;
  /** 'E' 'L' 'R' 'S' by default, which is how ExpressLRS identifies itself. */
  readonly serialNumber?: number;
  readonly hardwareVersion?: number;
  /** Packed one byte per version field, e.g. 0x00030506 for "3.5.6". */
  readonly softwareVersion?: number;
  readonly fieldCount?: number;
  readonly parameterVersion?: number;
  /**
   * A receiver that hears the ping and says nothing — an unpowered RX, the
   * wrong UART, or a half-duplex link where our bytes never arrive. Detection
   * has to survive it, so tests need to be able to model it.
   */
  readonly answerPings?: boolean;
  /** Emit nothing at all, like a receiver that has dropped into WiFi mode. */
  readonly silent?: boolean;
  /** Damage the reply's CRC, to prove a corrupt frame is dropped not decoded. */
  readonly corruptReply?: boolean;
}

/**
 * A pretend ExpressLRS receiver on the far end of the FC's serial bridge.
 *
 * It answers DEVICE_PING with DEVICE_INFO and otherwise stays quiet, which is
 * the whole of the read-only detection path. `emitRcChannels` injects the
 * ordinary RC traffic a real receiver never stops sending, so tests can prove
 * the reply is still found in the middle of it.
 */
export class MockCrsfDevice {
  private readonly parser = new CrsfParser();
  private inbox: Promise<void> = Promise.resolve();
  private unsubscribe: Unsubscribe | undefined;
  /** Every frame the host sent, for asserting that detection writes nothing. */
  readonly received: CrsfFrame[] = [];
  pingCount = 0;
  readonly deviceAddress: number;
  readonly displayName: string;
  readonly serialNumber: number;
  readonly hardwareVersion: number;
  readonly softwareVersion: number;
  readonly fieldCount: number;
  readonly parameterVersion: number;
  private readonly answerPings: boolean;
  private readonly silent: boolean;
  private readonly corruptReply: boolean;

  constructor(
    private readonly transport: SerialTransport,
    options: MockCrsfOptions = {},
  ) {
    this.deviceAddress = options.deviceAddress ?? CRSF_ADDRESS.CRSF_RECEIVER;
    this.displayName = options.displayName ?? 'ELRS RX';
    this.serialNumber = options.serialNumber ?? CRSF_ELRS_SERIAL_NUMBER;
    this.hardwareVersion = options.hardwareVersion ?? 0;
    this.softwareVersion = options.softwareVersion ?? 0x00030506; // "3.5.6"
    this.fieldCount = options.fieldCount ?? 12;
    this.parameterVersion = options.parameterVersion ?? 0;
    this.answerPings = options.answerPings ?? true;
    this.silent = options.silent ?? false;
    this.corruptReply = options.corruptReply ?? false;
    this.unsubscribe = transport.onData((chunk) => {
      this.inbox = this.inbox.then(() => this.handle(chunk));
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** The DEVICE_INFO payload: name, NUL, then the packed 14-byte struct. */
  deviceInfoBody(): Uint8Array {
    const name = this.displayName;
    const body = new Uint8Array(name.length + 1 + 14);
    for (let i = 0; i < name.length; i++) body[i] = name.charCodeAt(i);
    let at = name.length + 1; // the NUL is already zero
    for (const value of [this.serialNumber, this.hardwareVersion, this.softwareVersion]) {
      body[at] = (value >>> 24) & 0xff;
      body[at + 1] = (value >>> 16) & 0xff;
      body[at + 2] = (value >>> 8) & 0xff;
      body[at + 3] = value & 0xff;
      at += 4;
    }
    body[at] = this.fieldCount;
    body[at + 1] = this.parameterVersion;
    return body;
  }

  /** Unrelated traffic: a real receiver streams these continuously. */
  emitRcChannels(): Promise<void> {
    return this.transport.write(
      encodeCrsfFrame({
        type: CRSF_FRAMETYPE.RC_CHANNELS_PACKED,
        // 22 bytes of packed 11-bit channels; the values do not matter, but
        // 0xC8 and 0xEC bytes inside them do — they are what a naive parser
        // would resynchronise onto.
        payload: Uint8Array.from(
          Array.from({ length: 22 }, (_, index) => (index % 2 === 0 ? 0xc8 : 0xec)),
        ),
      }),
    );
  }

  private async handle(chunk: Uint8Array): Promise<void> {
    for (const frame of this.parser.push(chunk)) {
      this.received.push(frame);
      if (frame.type !== CRSF_FRAMETYPE.DEVICE_PING) continue;
      if (frame.destination !== this.deviceAddress && frame.destination !== CRSF_ADDRESS.BROADCAST) {
        continue;
      }
      this.pingCount++;
      if (!this.answerPings || this.silent) continue;
      const reply = encodeCrsfFrame({
        type: CRSF_FRAMETYPE.DEVICE_INFO,
        destination: frame.origin ?? CRSF_ADDRESS.FLIGHT_CONTROLLER,
        origin: this.deviceAddress,
        payload: this.deviceInfoBody(),
      });
      // A receiver rewrites byte 0 to the serial sync byte on its way out.
      reply[0] = CRSF_SYNC_BYTE;
      if (this.corruptReply) reply[reply.length - 1] = reply[reply.length - 1]! ^ 0xff;
      await this.transport.write(reply);
    }
  }
}

export interface MockEspOptions {
  /** Fail the first N sync attempts, like a device still booting. */
  readonly syncFailures?: number;
}

/** A pretend ESP8285 ROM loader on the far end of the FC's serial bridge. */
export class MockEspDevice {
  private readonly parser = new SlipParser();
  private inbox: Promise<void> = Promise.resolve();
  private syncFailuresLeft: number;
  readonly flash = new Map<number, number>();
  readonly blocks: number[] = [];
  synced = false;
  rebooted = false;
  /** FLASH_ENDs refused the way the real ROM refuses one sent straight after data. */
  refusedFlashEnds = 0;
  /** True once the loader was asked to run user code (esptool's ROM soft reset). */
  ranUserCode = false;
  flashBeginOffset: number | undefined;
  /** What the host asked to be ERASED — not the same as the image size. */
  flashBeginEraseSize: number | undefined;
  flashBeginBlocks: number | undefined;
  flashBeginBlockSize: number | undefined;

  constructor(
    private readonly transport: SerialTransport,
    options: MockEspOptions = {},
  ) {
    this.syncFailuresLeft = options.syncFailures ?? 0;
    transport.onData((chunk) => {
      this.inbox = this.inbox.then(() => this.handle(chunk));
    });
  }

  private respond(op: number, value = 0, body = new Uint8Array(0), error = 0): Promise<void> {
    const packet = new Uint8Array(8 + body.length + 2);
    if (error !== 0) {
      packet[8 + body.length] = 1;
      packet[8 + body.length + 1] = error;
    }
    packet[0] = 0x01;
    packet[1] = op;
    packet[2] = (body.length + 2) & 0xff;
    packet[3] = ((body.length + 2) >> 8) & 0xff;
    packet[4] = value & 0xff;
    packet.set(body, 8);
    // Trailing status bytes: 0 = OK.
    return this.transport.write(slipEncode(packet));
  }

  private async handle(chunk: Uint8Array): Promise<void> {
    for (const packet of this.parser.push(chunk)) {
      if (packet.length < 8 || packet[0] !== 0x00) continue;
      const op = packet[1]!;
      const size = packet[2]! | (packet[3]! << 8);
      const data = packet.subarray(8, 8 + size);
      switch (op) {
        case 0x08: // SYNC
          if (this.syncFailuresLeft > 0) {
            this.syncFailuresLeft--;
            continue; // silence, like a device still booting
          }
          this.synced = true;
          await this.respond(op);
          break;
        case 0x02: {
          // FLASH_BEGIN: <IIII erase_size, num_blocks, block_size, offset
          const u32 = (at: number): number =>
            (data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16) | (data[at + 3]! * 0x1000000)) >>>
            0;
          this.flashBeginEraseSize = u32(0);
          this.flashBeginBlocks = u32(4);
          this.flashBeginBlockSize = u32(8);
          this.flashBeginOffset = u32(12);
          await this.respond(op);
          break;
        }
        case 0x03: {
          // FLASH_DATA
          const length = data[0]! | (data[1]! << 8);
          const sequence = data[4]! | (data[5]! << 8);
          this.blocks.push(sequence);
          const base = (this.flashBeginOffset ?? 0) + sequence * length;
          for (let index = 0; index < length; index++) {
            this.flash.set(base + index, data[16 + index] ?? 0xff);
          }
          await this.respond(op);
          break;
        }
        case 0x04: // FLASH_END
          // AS THE REAL ROM DID (bench, 2026-12-19): FLASH_END sent straight
          // after a data write is refused with error 0x6 — the mock used to
          // accept it, so mock and code agreed and the hardware did not.
          // Leaving the loader the esptool way (FLASH_BEGIN of 0 bytes, then
          // FLASH_END "run user code") is accepted.
          if ((this.flashBeginBlocks ?? 0) > 0) {
            this.refusedFlashEnds++;
            await this.respond(op, 0, new Uint8Array(0), 0x06);
            break;
          }
          this.rebooted = true;
          this.ranUserCode = (data[0] ?? 0) === 1;
          await this.respond(op);
          break;
        default:
          await this.respond(op);
      }
    }
  }
}
