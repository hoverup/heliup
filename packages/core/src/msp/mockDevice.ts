// SPDX-License-Identifier: GPL-3.0-only

import type { SerialTransport } from '../transport/serial.js';
import { MSP } from './client.js';
import { MSP_SET_PASSTHROUGH, PASSTHROUGH, SERIAL_FUNCTION } from '../passthrough/msp.js';
import {
  MspStreamParser,
  bytesFromAscii,
  encodeMspFrame,
  writeU32LE,
  type MspFrame,
} from './frame.js';
import { parseVersion } from '../version/version.js';

function defaultDiffAll(fc: MockFcDevice): string {
  // Mirrors the shape of a real Rotorflight dump (Goosky S2 Ultra capture).
  return [
    '# version',
    `# Rotorflight / ${fc.targetName} (${fc.boardId}) ${fc.fcVersion} ${fc.buildDate} / ${fc.buildTime} (${fc.gitRevision}) MSP API: ${fc.apiVersion}`,
    '# start the command batch',
    'batch start',
    `board_name ${fc.boardName}`,
    `manufacturer_id ${fc.manufacturerId}`,
    `mcu_id ${fc.uid}`,
    '',
    '# master',
    'set gov_headspeed = 4400',
    'set rescue_mode = CLIMB',
    '',
    // The profile line is a COMMAND, not only a heading — `cliDumpProfile`
    // calls `cliProfile(…)` right after `cliPrintHashLine("profile")`, so a
    // real dump carries both. The mock printed only the comment, which made it
    // the one dump in the project where dropping comments (as
    // `normaliseSettingsDump` does) would lose the scope of every `set` after
    // it. A mock that agrees with the code and not with the firmware is the
    // failure mode this codebase has paid for more than once.
    '# profile 1',
    'profile 1',
    'set gov_gain = 40',
  ].join('\n');
}

/**
 * Whatever a passthrough hand-over connects the host to.
 *
 * The FC does not know and cannot know: `MSP_SET_PASSTHROUGH` selects a UART
 * and `serialPassthrough` is a byte pump. So the mock does not construct one
 * either — the test supplies it.
 *
 * This is a FIDELITY fix, not plumbing. Real firmware relays bytes to whatever
 * happens to be wired up: `serialPassthrough` (rotorflight-firmware
 * `src/main/io/serial.c`) is a `while (1)` loop with no idea what is on the far
 * side — which is exactly why it has no exit command and why leaving it takes a
 * reboot. The 4-way interface is the same shape: it relays to whatever is on
 * the motor outputs, and nothing in the FC knows those are AM32 ESCs rather
 * than BLHeli or nothing at all. A mock FC that reached out and constructed a
 * `MockFourWayDevice` was modelling a thing the firmware does not do, and it
 * let the FC's own behaviour be silently conditioned on the far side's — the
 * ESC count answer, say, depending on an ESC actually existing. Injecting the
 * far side removes that: the mock FC answers MSP from FC facts alone.
 */
export interface MockPassthroughDevice {
  dispose(): void;
}

export interface MockFcConfig {
  readonly variant?: string;
  readonly fcVersion?: string;
  readonly apiVersion?: string;
  readonly boardId?: string;
  readonly targetName?: string;
  readonly boardName?: string;
  readonly boardDesign?: string;
  readonly manufacturerId?: string;
  readonly buildDate?: string;
  readonly buildTime?: string;
  readonly gitRevision?: string;
  /** 24 hex characters; the canonical display form of the STM32 96-bit uid. */
  readonly uid?: string;
  /** Text served for `diff all` in CLI mode (LF line endings; sent as CRLF). */
  readonly cliDiffAll?: string;
  /**
   * Config commands the firmware rejects, matched exactly, answered the way
   * Rotorflight answers a value it no longer accepts — so a restore onto newer
   * firmware can be tested with real rejections (`set gov_mode = MODE1` on 4.6).
   */
  readonly rejectCommands?: readonly string[];
  /**
   * Motor outputs the FC will expose over `MSP_SET_PASSTHROUGH` / ESC 4-way.
   * 0 (the default) makes the FC reject passthrough the way one with no
   * motor outputs configured does.
   */
  readonly escCount?: number;
  /**
   * What `MSP_BATTERY_STATE` reports. Absent means the command is unsupported,
   * which is a real thing an old FC does — and was this mock's ONLY behaviour,
   * which is why nothing here could exercise the pack gate every ESC write
   * depends on.
   */
  readonly battery?: {
    readonly cellCount: number;
    /** Volts. Serialised in the firmware's 10 mV steps. */
    readonly voltage: number;
    readonly capacity?: number;
    readonly drawn?: number;
    /** Amps. Serialised in the firmware's 10 mA steps. */
    readonly amps?: number;
    /** `batteryState_e`: 0 OK, 1 warning, 2 critical, 3 not present, 4 init. */
    readonly state?: number;
  };
  /**
   * Builds whatever sits behind the motor outputs, once the 4-way hand-over
   * has happened. Absent means nothing is wired up: the FC still answers the
   * MSP command with its ESC count and still enters 4-way mode, because that
   * is an FC fact and it cannot see whether an ESC replies.
   */
  readonly fourWayDevice?: (
    transport: SerialTransport,
    onExit: () => void,
  ) => MockPassthroughDevice;
  /**
   * Builds whatever sits on the bridged UART. Absent means no serial RX is
   * configured, and the FC answers 0 ports — the receiver is not merely silent,
   * the port assignment does not exist.
   */
  readonly serialRxDevice?: (transport: SerialTransport) => MockPassthroughDevice;
  /** The serial function id the receiver's UART is assigned. */
  readonly serialRxFunctionId?: number;
  /** The serial port id the receiver's UART carries. */
  readonly serialRxPortId?: number;
}

/**
 * A pretend flight controller on the device end of a serial pair. Answers the
 * MSP identification commands the detect flow uses; unknown commands get an
 * MSP error frame, like real firmware.
 *
 * Like real firmware, a '#' between MSP frames switches it into a
 * character-echoing CLI with a "# " prompt. `exit` "reboots": the mock counts
 * the reboot and returns to MSP mode. (Real hardware drops off USB and
 * re-enumerates; the mock keeps the link up so tests can re-detect without
 * re-pairing.)
 */
export class MockFcDevice {
  private readonly parser = new MspStreamParser();
  readonly receivedCommands: number[] = [];
  /** Every CLI command line received, for assertions. */
  readonly cliCommands: string[] = [];
  /** Configuration commands accepted during a settings restore, in order. */
  readonly restoredCommands: string[] = [];
  /** Commands rejected by `rejectCommands`; mutable so a test can change it mid-run. */
  rejectCommands: readonly string[];
  rebootCount = 0;
  /** CLI batch state, mirroring the firmware's commandBatchActive/Error. */
  batchActive = false;
  batchError = false;
  /** Counts `save` commands the FC REFUSED because the batch had errors. */
  refusedSaves = 0;
  /** Set when the CLI 'dfu' command "rebooted" the FC into its bootloader. */
  inDfuMode = false;
  readonly variant: string;
  fcVersion: string;
  readonly apiVersion: string;
  readonly boardId: string;
  readonly targetName: string;
  readonly boardName: string;
  readonly boardDesign: string;
  readonly manufacturerId: string;
  readonly buildDate: string;
  readonly buildTime: string;
  readonly gitRevision: string;
  readonly uid: string;
  private readonly cliDiffAll: string;
  private readonly escCount: number;
  private readonly battery: MockFcConfig['battery'];
  private readonly fourWayDevice: MockFcConfig['fourWayDevice'];
  private readonly serialRxDevice: MockFcConfig['serialRxDevice'];
  private readonly serialRxFunctionId: number;
  private readonly serialRxPortId: number;
  /** The 4-way interface, once MSP_SET_PASSTHROUGH has handed the link over. */
  fourway: MockPassthroughDevice | undefined;
  /** The bridged receiver, once serial passthrough has handed the link over. */
  serialBridge: MockPassthroughDevice | undefined;
  private mode: 'msp' | 'cli' | 'fourway' | 'serial' = 'msp';
  private cliLine = '';
  /** Chunks are processed strictly in order; CLI echoing awaits between bytes. */
  private inbox: Promise<void> = Promise.resolve();

  constructor(
    private readonly transport: SerialTransport,
    config: MockFcConfig = {},
  ) {
    this.rejectCommands = config.rejectCommands ?? [];
    this.variant = config.variant ?? 'RTFL';
    this.fcVersion = config.fcVersion ?? '4.5.1';
    this.apiVersion = config.apiVersion ?? '12.8';
    this.boardId = config.boardId ?? 'S405';
    this.targetName = config.targetName ?? 'STM32F405';
    this.boardName = config.boardName ?? 'GOOSKY_F4MINI';
    this.boardDesign = config.boardDesign ?? 'RTFL';
    this.manufacturerId = config.manufacturerId ?? 'GSKY';
    this.buildDate = config.buildDate ?? 'Jul 25 2025';
    this.buildTime = config.buildTime ?? '06:36:57';
    this.gitRevision = config.gitRevision ?? 'e69823a';
    this.uid = (config.uid ?? '0123456789abcdef01234567').toLowerCase();
    this.cliDiffAll = config.cliDiffAll ?? defaultDiffAll(this);
    this.escCount = config.escCount ?? 0;
    this.battery = config.battery;
    this.fourWayDevice = config.fourWayDevice;
    this.serialRxDevice = config.serialRxDevice;
    this.serialRxFunctionId = config.serialRxFunctionId ?? SERIAL_FUNCTION.RX_SERIAL;
    this.serialRxPortId = config.serialRxPortId ?? 0;
    transport.onData((chunk) => {
      this.inbox = this.inbox.then(() => this.handleBytes(chunk));
    });
  }

  get inCliMode(): boolean {
    return this.mode === 'cli';
  }

  get inPassthrough(): boolean {
    return this.mode === 'fourway';
  }

  /**
   * True once serial passthrough started. It never goes false again: the real
   * `serialPassthrough` (rotorflight-firmware `src/main/io/serial.c`) is a
   * `while (1)` byte pump with no exit, so the FC only leaves it by rebooting.
   */
  get inSerialPassthrough(): boolean {
    return this.mode === 'serial';
  }

  private async handleBytes(chunk: Uint8Array): Promise<void> {
    // In passthrough the bridged device is subscribed to the same transport
    // and answers for us; 4-way hands the link back through its onExit
    // callback, serial passthrough never hands it back at all.
    if (this.mode === 'fourway' || this.mode === 'serial') return;
    for (const byte of chunk) {
      if (this.mode === 'cli') {
        await this.handleCliByte(byte);
      } else if (this.parser.isIdle && byte === 0x23 /* '#' */) {
        this.mode = 'cli';
        this.cliLine = '';
        await this.writeAscii("\r\nEntering CLI Mode, type 'exit' to return, or 'help'\r\n\r\n# ");
      } else {
        for (const frame of this.parser.push(Uint8Array.of(byte))) await this.handle(frame);
      }
    }
  }

  private async handleCliByte(byte: number): Promise<void> {
    const char = String.fromCharCode(byte);
    if (char === '\r') return; // commands terminate on LF; bare CR is dropped
    if (char !== '\n') {
      this.cliLine += char;
      await this.writeAscii(char); // the CLI echoes as you type
      return;
    }
    await this.writeAscii('\r\n');
    const command = this.cliLine.trim();
    this.cliLine = '';
    await this.runCliCommand(command);
  }

  private async runCliCommand(command: string): Promise<void> {
    if (command !== '') this.cliCommands.push(command);
    if (command.startsWith('serialpassthrough ')) {
      // A one-way byte pump: no prompt ever comes back, exactly like the
      // firmware's `cliSerialPassthrough`. A mock that answered `# ` here
      // would let a caller believe the CLI was still available.
      this.mode = 'serial';
      // …and, like the real `cliSerialPassthrough`, it BRIDGES the named UART
      // when that UART carries the receiver. The mock used to change mode and
      // attach nothing, so a receiver read over the CLI route — the only route
      // that can hear a CRSF receiver — could never be tested end to end.
      const portId = command.split(/\s+/)[1];
      if (this.serialRxDevice !== undefined && portId === String(this.serialRxPortId)) {
        this.serialBridge = this.serialRxDevice(this.transport);
      }
      return;
    }
    switch (command) {
      case '':
        await this.writeAscii('# ');
        return;
      case 'exit':
        await this.writeAscii('Rebooting');
        this.rebootCount++;
        this.mode = 'msp';
        return;
      case 'dfu':
        await this.writeAscii('\r\nRestarting in DFU mode');
        this.rebootCount++;
        this.inDfuMode = true;
        this.mode = 'msp';
        return;
      case 'serial': {
        // Betaflight-lineage layout: id, FUNCTION MASK, then four baud columns.
        // The mask is a bitmask here — FUNCTION_RX_SERIAL is 1<<6 = 64 — unlike
        // the MSP passthrough argument, which is a bit INDEX. heliup shipped
        // the wrong one of those once; the mock uses the real encoding so a
        // test cannot agree with a mistake.
        const lines = ['serial 0 1 115200 57600 0 115200', 'serial 30 0 115200 57600 0 115200'];
        if (this.serialRxDevice !== undefined) {
          lines.splice(
            1,
            0,
            `serial ${this.serialRxPortId} ${1 << this.serialRxFunctionId} 115200 57600 0 115200`,
          );
        }
        await this.writeAscii(`${lines.join('\r\n')}\r\n\r\n# `);
        return;
      }
      case 'diff all':
        await this.writeAscii(`${this.cliDiffAll.replace(/\n/g, '\r\n')}\r\n\r\n# `);
        return;
      case 'batch start':
        this.batchActive = true;
        this.batchError = false;
        await this.writeAscii('# ');
        return;
      case 'batch end':
        this.batchActive = false;
        await this.writeAscii('# ');
        return;
      case 'save':
        // Real firmware (cli.c prepareSave) writes NOTHING when a batch is
        // active and has seen an error — it warns and stays in the CLI.
        if (this.batchActive && this.batchError) {
          this.refusedSaves++;
          this.batchActive = false;
          this.batchError = false;
          await this.writeAscii("###ERROR: PLEASE FIX ERRORS THEN 'SAVE'###\r\n# ");
          return;
        }
        await this.writeAscii('Saving\r\nRebooting');
        this.rebootCount++;
        this.mode = 'msp';
        return;
      default:
        if (this.rejectCommands.includes(command)) {
          if (this.batchActive) this.batchError = true;
          await this.writeAscii('###ERROR IN set: INVALID VALUE###\r\n# ');
          return;
        }
        if (MockFcDevice.CONFIG_COMMANDS.some((prefix) => command.startsWith(prefix))) {
          this.restoredCommands.push(command);
          await this.writeAscii('# ');
          return;
        }
        if (this.batchActive) this.batchError = true;
        await this.writeAscii(`###ERROR: UNKNOWN COMMAND: '${command}'###\r\n# `);
    }
  }

  /** Command shapes a real `diff all` dump replays during a settings restore. */
  private static readonly CONFIG_COMMANDS = [
    'set ',
    'feature',
    'servo',
    'mixer',
    'aux ',
    'adjfunc',
    'profile',
    'rateprofile',
    'defaults',
    'board_name',
    'board_design',
    'manufacturer_id',
    'mcu_id',
    'signature',
  ];

  private writeAscii(text: string): Promise<void> {
    return this.transport.write(bytesFromAscii(text));
  }

  /** Servo centres (µs), as MSP_SERVO_CONFIGURATIONS serves them; the S2 has three. */
  servoMids: number[] = [1500, 1500, 1500];
  /** What the last MSP_EEPROM_WRITE persisted. */
  savedServoMids: number[] | undefined;
  eepromWrites = 0;
  /** Servo overrides, RAM only — 2001 is SERVO_OVERRIDE_OFF. */
  readonly servoOverrides: number[] = new Array<number>(26).fill(2001);

  private servoRequest(frame: MspFrame): Uint8Array | undefined {
    const body = frame.payload ?? new Uint8Array(0);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    switch (frame.command) {
      case 120: {
        const out = new Uint8Array(1 + this.servoMids.length * 16);
        const ov = new DataView(out.buffer);
        ov.setUint8(0, this.servoMids.length);
        this.servoMids.forEach((mid, index) => {
          const at = 1 + index * 16;
          ov.setUint16(at, mid, true);
          ov.setInt16(at + 2, -700, true);
          ov.setInt16(at + 4, 700, true);
          ov.setUint16(at + 6, 500, true);
          ov.setUint16(at + 8, 500, true);
          ov.setUint16(at + 10, 333, true);
        });
        return out;
      }
      case 193: {
        const index = body[0] ?? 255;
        if (index >= this.servoOverrides.length || body.length < 3) return undefined;
        this.servoOverrides[index] = view.getInt16(1, true);
        return new Uint8Array(0);
      }
      case 213: {
        // dataSize != 1 + 2 is an error in the firmware, and so here.
        const index = body[0] ?? 255;
        if (body.length !== 3 || index >= this.servoMids.length) return undefined;
        this.servoMids[index] = Math.max(50, Math.min(2500, view.getUint16(1, true)));
        return new Uint8Array(0);
      }
      case 250:
        this.eepromWrites++;
        this.savedServoMids = [...this.servoMids];
        return new Uint8Array(0);
      default:
        return undefined;
    }
  }

  private async handle(frame: MspFrame): Promise<void> {
    if (frame.direction !== 'request') return;
    this.receivedCommands.push(frame.command);
    if (frame.command === MSP_SET_PASSTHROUGH) {
      await this.handlePassthrough(frame);
      return;
    }
    if ([120, 193, 213, 250].includes(frame.command)) {
      const reply = this.servoRequest(frame);
      await this.transport.write(
        reply === undefined
          ? encodeMspFrame({ direction: 'error', command: frame.command })
          : encodeMspFrame({ direction: 'response', command: frame.command, payload: reply }),
      );
      return;
    }
    const payload = this.payloadFor(frame.command);
    await this.transport.write(
      payload === undefined
        ? encodeMspFrame({ direction: 'error', command: frame.command })
        : encodeMspFrame({ direction: 'response', command: frame.command, payload }),
    );
  }

  /**
   * MSP_SET_PASSTHROUGH: answer with the motor count, THEN stop speaking MSP.
   * The reply is the last MSP frame on this link — after it the FC is a
   * 4-way interface until told to exit.
   */
  private async handlePassthrough(frame: MspFrame): Promise<void> {
    const selector = frame.payload?.[0];
    if (
      selector === PASSTHROUGH.SERIAL_ID ||
      selector === PASSTHROUGH.SERIAL_FUNCTION_ID
    ) {
      await this.handleSerialPassthrough(frame, selector);
      return;
    }
    if (selector !== PASSTHROUGH.ESC_4WAY || this.escCount === 0) {
      await this.transport.write(
        encodeMspFrame({
          direction: 'response',
          command: frame.command,
          payload: Uint8Array.of(0),
        }),
      );
      return;
    }
    await this.transport.write(
      encodeMspFrame({
        direction: 'response',
        command: frame.command,
        payload: Uint8Array.of(this.escCount),
      }),
    );
    this.mode = 'fourway';
    // The FC has handed the link over and is no longer a party to it. Whether
    // anything answers on the far side is not something it can see, so an
    // absent factory is a real configuration — ESC outputs with nothing wired
    // up — and not a mock that forgot to be set up.
    this.fourway = this.fourWayDevice?.(this.transport, () => {
      // Kept on the instance for assertions, but no longer listening.
      this.fourway?.dispose();
      this.mode = 'msp';
    });
  }

  /**
   * Serial passthrough: the FC answers with the port count and then becomes a
   * transparent bridge to that UART — permanently. There is no exit command
   * and no way back to MSP short of a reboot.
   */
  private async handleSerialPassthrough(frame: MspFrame, selector: number): Promise<void> {
    const argument = frame.payload?.[1] ?? 0;
    const device = this.serialRxDevice;
    const wanted =
      selector === PASSTHROUGH.SERIAL_ID ? this.serialRxPortId : this.serialRxFunctionId;
    const matches = device !== undefined && argument === wanted;
    await this.transport.write(
      encodeMspFrame({
        direction: 'response',
        command: frame.command,
        payload: Uint8Array.of(matches ? 1 : 0),
      }),
    );
    if (device === undefined || !matches) return;
    this.mode = 'serial';
    this.serialBridge = device(this.transport);
  }

  private payloadFor(command: number): Uint8Array | undefined {
    switch (command) {
      case MSP.API_VERSION: {
        const api = parseVersion(this.apiVersion);
        return Uint8Array.from([0, api.major, api.minor]);
      }
      case MSP.FC_VARIANT:
        return bytesFromAscii(this.variant.padEnd(4).slice(0, 4));
      case MSP.FC_VERSION: {
        const version = parseVersion(this.fcVersion);
        return Uint8Array.from([version.major, version.minor, version.patch]);
      }
      case MSP.BOARD_INFO: {
        // Rotorflight layout as captured from a Goosky S2 Ultra: ident,
        // hwRev, fcType, capabilities, four length-prefixed strings,
        // 32-byte signature, then mcu/config/gyro-rate/problems/dev counts.
        const parts: number[] = [
          ...bytesFromAscii(this.boardId.padEnd(4).slice(0, 4)),
          0, 0, // hardwareRevision
          0, // fcType
          0x37, // targetCapabilities
        ];
        for (const text of [this.targetName, this.boardName, this.boardDesign, this.manufacturerId]) {
          parts.push(text.length, ...bytesFromAscii(text));
        }
        parts.push(...new Array<number>(32).fill(0)); // signature
        parts.push(1, 2, 0xa0, 0x0f, 0, 0, 0, 0, 1, 0);
        return Uint8Array.from(parts);
      }
      case MSP.BUILD_INFO: {
        return Uint8Array.from([
          ...bytesFromAscii(this.buildDate.padEnd(11).slice(0, 11)),
          ...bytesFromAscii(this.buildTime.padEnd(8).slice(0, 8)),
          ...bytesFromAscii(this.gitRevision.padEnd(7).slice(0, 7)),
          this.fcVersion.length,
          ...bytesFromAscii(this.fcVersion),
        ]);
      }
      case MSP.BATTERY_STATE: {
        // ROTORFLIGHT'S ORDER, from `src/main/msp/msp.c` — not Betaflight's.
        // This mock served nothing here at all while `parseBatteryState`
        // decoded Betaflight's layout, so the two could not disagree in a
        // test. Writing it the way the firmware writes it is what makes a
        // future layout regression fail here instead of on a bench.
        const pack = this.battery;
        if (pack === undefined) return undefined;
        const bytes = new Uint8Array(12);
        const view = new DataView(bytes.buffer);
        bytes[0] = pack.state ?? 0;
        bytes[1] = pack.cellCount;
        view.setUint16(2, pack.capacity ?? 0, true);
        view.setUint16(4, pack.drawn ?? 0, true);
        view.setUint16(6, Math.round(pack.voltage * 100), true);
        view.setUint16(8, Math.round((pack.amps ?? 0) * 100), true);
        bytes[10] = 100;
        bytes[11] = 0;
        return bytes;
      }
      case MSP.UID: {
        const bytes = new Uint8Array(12);
        for (let word = 0; word < 3; word++) {
          writeU32LE(bytes, word * 4, parseInt(this.uid.slice(word * 8, word * 8 + 8), 16));
        }
        return bytes;
      }
      default:
        return undefined;
    }
  }
}
