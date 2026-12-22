// SPDX-License-Identifier: GPL-3.0-only

/**
 * The mocks below are deliberately STRICTER than the code under test.
 *
 * The lesson this project keeps paying for is mocks that agree with the
 * implementation instead of with the hardware: an AM32 mock that kept
 * answering after a device reset hid a bug that aborted a real flash, and
 * making it faithful failed nine tests that had all encoded the bug
 * (`docs/m5-hardware-validation.md` §5b). So:
 *
 *  - the receiver starts in its APPLICATION, speaking CRSF, and will not
 *    answer a single SLIP packet until it has been asked to reboot. A probe
 *    that syncs before rebooting gets silence, which is what real hardware
 *    would give it.
 *  - the reboot frame is matched the way `RXEndpoint::handleRaw` matches it
 *    (sync byte, frame size, type, 'b', 'l') with the CRC checked the way
 *    `CRSFParser` checks it — not by looking for the bytes heliup happens to
 *    send.
 *  - the ROM refuses to answer at all if the auto-baud training pattern did
 *    not arrive BEFORE the reboot frame. That models an effect software cannot
 *    reproduce (the ROM latching onto the wrong bit timing); silence is the
 *    stricter guess, and a test below proves the rule can actually fire.
 *  - the ROM answers a single SYNC with SEVERAL responses, which is why
 *    esptool drains seven of them after every sync
 *    (`esptool/loader.py`: "needed for some esp8266s that reply with more sync
 *    responses than expected").
 *  - the ROM implements only the commands an ESP8266 ROM has (0x02..0x0A).
 *    Anything else — `SPI_ATTACH`, `ERASE_FLASH`, the deflate commands — comes
 *    back as `ROM_INVALID_RECV_MSG`, because on a ROM loader it would.
 */

import { describe, expect, it } from 'vitest';
import {
  MockSerialTransport,
  PassthroughError,
  type SerialTransport,
  type Unsubscribe,
} from '@heliup/core';
import { SlipParser, slipEncode } from './esp.js';
import { crc8Crsf } from './crsf.js';
import { requestElrsBootloader } from './elrs.js';
import {
  ESP8266_CHIP_MAGIC,
  ESP8266_EFUSE_REGS,
  ESP_CHIP_DETECT_MAGIC_REG,
  esp8266ChipDescription,
  esp8266MacFromEfuses,
  formatMac,
  probeElrsBootloader,
} from './elrsProbe.js';

// ---------------------------------------------------------------------------
// A pretend ExpressLRS receiver: CRSF application first, ESP ROM loader after.
// ---------------------------------------------------------------------------

/** `ESPLoader.ROM_INVALID_RECV_MSG` — esptool `esptool/loader.py`. */
const ROM_INVALID_RECV_MSG = 0x05;

/** Commands an ESP8266/8285 ROM bootloader implements (`ESP_CMDS`, 0x02..0x0A). */
const ROM_COMMANDS = new Set([0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a]);

/** Anything that writes or erases. None of these may ever be sent by a probe. */
const DESTRUCTIVE_COMMANDS = new Set([
  0x02, // FLASH_BEGIN — erases before it writes
  0x03, // FLASH_DATA
  0x04, // FLASH_END
  0x05, // MEM_BEGIN
  0x06, // MEM_END
  0x07, // MEM_DATA
  0x09, // WRITE_REG
  0x0b, // SPI_SET_PARAMS
  0x10, // FLASH_DEFL_BEGIN
  0x11, // FLASH_DEFL_DATA
  0x12, // FLASH_DEFL_END
  0xd0, // ERASE_FLASH
]);

interface MockEspRomOptions {
  /** Printed by `reset_into_bootloader()` before the chip reboots. */
  readonly targetName?: string;
  /** A receiver that says nothing on the way down. Upstream survives this. */
  readonly announceTarget?: boolean;
  /** Silence this many SYNCs first, like a ROM that has not finished booting. */
  readonly syncFailures?: number;
  /** Responses per SYNC. The real ROM sends more than one; esptool drains 7. */
  readonly syncReplies?: number;
  /** Refuse to answer unless the training pattern preceded the reboot frame. */
  readonly requireTraining?: boolean;
  /** Register contents, by address. Anything unlisted reads as 0. */
  readonly registers?: Readonly<Record<number, number>>;
}

/** ESP8285 efuse words for a plain 1 MB part with an Espressif OUI in mac3. */
const DEFAULT_EFUSES: Record<number, number> = {
  [ESP8266_EFUSE_REGS[0]]: 1 << 4, // bit 4 set: an ESP8285, and 1 MB with r3_25..27 clear
  [ESP8266_EFUSE_REGS[1]]: 0x00_00_a1_b2, // mac1: OUI selector byte 0, then a1 b2
  [ESP8266_EFUSE_REGS[2]]: 0,
  [ESP8266_EFUSE_REGS[3]]: 0x00_18_fe_34, // mac3 non-zero: the OUI comes from here
};

class MockEspRomReceiver {
  private readonly slip = new SlipParser();
  private scan: number[] = [];
  private syncFailuresLeft: number;
  private trainingSeen = false;
  private trainingProgress = 0;
  private trainingSeenBeforeReboot = false;
  /** 'application' = running ELRS firmware; 'bootloader' = ESP ROM loader. */
  phase: 'application' | 'bootloader' = 'application';
  /** Every ESP command op the ROM was handed, in order. */
  readonly receivedOps: number[] = [];
  /** Register addresses read, in order. */
  readonly registerReads: number[] = [];
  /** FLASH_* / MEM_* / WRITE_REG / ERASE_FLASH the ROM was handed. Must stay empty. */
  readonly destructiveOps: number[] = [];
  /** How many valid reboot frames arrived. */
  rebootFrames = 0;

  constructor(
    private readonly transport: SerialTransport,
    private readonly options: MockEspRomOptions = {},
  ) {
    this.syncFailuresLeft = options.syncFailures ?? 0;
  }

  /** The FC bridge hands bytes straight through; nothing else reaches us. */
  async receive(chunk: Uint8Array): Promise<void> {
    if (this.phase === 'application') {
      await this.handleApplication(chunk);
      return;
    }
    await this.handleBootloader(chunk);
  }

  // -- application (running ELRS firmware) ----------------------------------

  /**
   * The firmware sees a byte stream, not packets. It looks for a CRSF frame
   * addressed to `CRSF_ADDRESS_CRSF_RECEIVER` and hands it to
   * `RXEndpoint::handleRaw`; everything else — including the ESP training
   * pattern and any SLIP traffic — is garbage it drops.
   */
  private async handleApplication(chunk: Uint8Array): Promise<void> {
    // Tracked byte by byte, NOT by searching the frame buffer: that buffer is
    // consumed as it is scanned, so on a link that fragments the pattern is
    // never all present at once. Getting this wrong made the mock claim the
    // training pattern had not arrived when it had.
    for (const byte of chunk) this.noteTrainingByte(byte);
    this.scan.push(...chunk);
    while (this.scan.length > 0) {
      if (this.scan[0] !== 0xec) {
        this.scan.shift();
        continue;
      }
      if (this.scan.length < 2) return;
      const total = this.scan[1]! + 2; // sync + length + everything the length counts
      if (this.scan[1]! < 4 || total > 64) {
        this.scan.shift();
        continue;
      }
      if (this.scan.length < total) return;
      const frame = Uint8Array.from(this.scan.slice(0, total));
      this.scan = this.scan.slice(total);
      // CRSFParser validates the CRC before CRSFRouter dispatches to
      // handleRaw, so a frame with a bad CRC never reaches the reboot check.
      if (crc8Crsf(frame, 2, frame.length - 1) !== frame[frame.length - 1]) continue;
      // RXEndpoint::handleRaw: type == CRSF_FRAMETYPE_COMMAND, 'b', 'l'.
      if (frame[2] !== 0x32 || frame[3] !== 0x62 || frame[4] !== 0x6c) continue;
      await this.resetIntoBootloader();
      return; // the chip is rebooting; nothing else in this chunk is ours
    }
  }

  /** Incremental match of `07 07 12 20` + 32 x `55`, immune to chunking. */
  private noteTrainingByte(byte: number): void {
    const expected = TRAINING_PATTERN[this.trainingProgress];
    if (byte === expected) {
      this.trainingProgress++;
      if (this.trainingProgress === TRAINING_PATTERN.length) {
        this.trainingSeen = true;
        this.trainingProgress = 0;
      }
      return;
    }
    this.trainingProgress = byte === TRAINING_PATTERN[0] ? 1 : 0;
  }

  /**
   * `reset_into_bootloader()` (`ExpressLRS/src/src/rx_main.cpp`): print the
   * target name, flush, delay, then `ESP.rebootIntoUartDownloadMode()`. It
   * never comes back on its own — only a power cycle leaves this mode.
   */
  private async resetIntoBootloader(): Promise<void> {
    this.rebootFrames++;
    this.trainingSeenBeforeReboot = this.trainingSeen;
    if (this.options.announceTarget !== false) {
      await this.transport.write(
        Uint8Array.from(
          [...`${this.options.targetName ?? 'BETAFPV_2400_RX'}\r\n`].map((c) => c.charCodeAt(0)),
        ),
      );
    }
    this.phase = 'bootloader';
    this.scan = [];
  }

  // -- ESP ROM loader -------------------------------------------------------

  private async handleBootloader(chunk: Uint8Array): Promise<void> {
    for (const packet of this.slip.push(chunk)) {
      if (packet.length < 8 || packet[0] !== 0x00) continue;
      const op = packet[1]!;
      this.receivedOps.push(op);
      if (DESTRUCTIVE_COMMANDS.has(op)) this.destructiveOps.push(op);
      // The auto-baud gamble upstream guards against: without the training
      // pattern the ROM latched onto the wrong bit timing and hears nothing
      // intelligible. Modelled as total silence, which is the stricter guess —
      // real silicon would more likely answer garbage.
      if ((this.options.requireTraining ?? true) && !this.trainingSeenBeforeReboot) continue;
      if (!ROM_COMMANDS.has(op)) {
        await this.respond(op, 0, new Uint8Array(0), [1, ROM_INVALID_RECV_MSG]);
        continue;
      }
      const size = packet[2]! | (packet[3]! << 8);
      const data = packet.subarray(8, 8 + size);
      switch (op) {
        case 0x08: // SYNC
          if (this.syncFailuresLeft > 0) {
            this.syncFailuresLeft--;
            continue; // still booting: silence
          }
          // A ROM loader answers with a NON-ZERO value; only the uploaded stub
          // answers 0, which is how esptool tells them apart.
          for (let reply = 0; reply < (this.options.syncReplies ?? 8); reply++) {
            await this.respond(op, 0x0808_0808);
          }
          break;
        case 0x0a: {
          // READ_REG: <I address, answer in the response's VALUE field.
          const address =
            ((data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! * 0x1000000)) >>> 0);
          this.registerReads.push(address);
          const registers = this.options.registers ?? DEFAULT_EFUSES;
          const value =
            registers[address] ??
            (address === ESP_CHIP_DETECT_MAGIC_REG ? ESP8266_CHIP_MAGIC : 0);
          await this.respond(op, value);
          break;
        }
        default:
          // FLASH_* and friends: a real ROM would carry them out. Answering OK
          // means a probe that sent one is caught by `destructiveOps`, not by
          // an incidental protocol error.
          await this.respond(op);
      }
    }
  }

  private respond(
    op: number,
    value = 0,
    body = new Uint8Array(0),
    status: [number, number] = [0, 0],
  ): Promise<void> {
    const packet = new Uint8Array(8 + body.length + 2);
    packet[0] = 0x01;
    packet[1] = op;
    packet[2] = (body.length + 2) & 0xff;
    packet[3] = ((body.length + 2) >> 8) & 0xff;
    packet[4] = value & 0xff;
    packet[5] = (value >>> 8) & 0xff;
    packet[6] = (value >>> 16) & 0xff;
    packet[7] = (value >>> 24) & 0xff;
    packet.set(body, 8);
    packet[8 + body.length] = status[0];
    packet[9 + body.length] = status[1];
    return this.transport.write(slipEncode(packet));
  }
}

/** The ROM auto-baud pattern the receiver must hear before it reboots. */
const TRAINING_PATTERN = [0x07, 0x07, 0x12, 0x20, ...new Array<number>(32).fill(0x55)];

// ---------------------------------------------------------------------------
// A pretend FC in CLI mode that can hand a UART over with `serialpassthrough`.
// ---------------------------------------------------------------------------

interface MockCliFcOptions {
  /** UART id carrying FUNCTION_RX_SERIAL (mask bit 64). Omit for "none fitted". */
  readonly rxPortId?: string;
  readonly receiver?: MockEspRomOptions;
}

/**
 * `MockFcDevice` has no `serial` or `serialpassthrough`, so the CLI route has
 * never had a fixture. This is the smallest one that is honest about the two
 * things that matter: the CLI echoes what is typed (so ASCII lands on the link
 * right before the handover), and `serialpassthrough` NEVER returns a prompt —
 * it is a byte pump the FC only leaves by rebooting.
 */
class MockCliFc {
  private mode: 'idle' | 'cli' | 'bridge' = 'idle';
  private line = '';
  private inbox: Promise<void> = Promise.resolve();
  private unsubscribe: Unsubscribe | undefined;
  readonly cliCommands: string[] = [];
  readonly receiver: MockEspRomReceiver;

  constructor(
    private readonly transport: SerialTransport,
    private readonly options: MockCliFcOptions = {},
  ) {
    this.receiver = new MockEspRomReceiver(transport, options.receiver ?? {});
    this.unsubscribe = transport.onData((chunk) => {
      this.inbox = this.inbox.then(() => this.handle(chunk));
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private async handle(chunk: Uint8Array): Promise<void> {
    if (this.mode === 'bridge') {
      await this.receiver.receive(chunk);
      return;
    }
    for (const byte of chunk) {
      if (this.mode === 'idle') {
        if (byte !== 0x23 /* '#' */) continue;
        this.mode = 'cli';
        this.line = '';
        await this.write("\r\nEntering CLI Mode, type 'exit' to return, or 'help'\r\n\r\n# ");
        continue;
      }
      if (this.mode !== 'cli') {
        // The handover landed mid-chunk; everything after it is the receiver's.
        await this.receiver.receive(Uint8Array.of(byte));
        continue;
      }
      const char = String.fromCharCode(byte);
      if (char === '\r') continue;
      if (char !== '\n') {
        this.line += char;
        await this.write(char); // the CLI echoes as you type
        continue;
      }
      await this.write('\r\n');
      const command = this.line.trim();
      this.line = '';
      await this.run(command);
    }
  }

  private async run(command: string): Promise<void> {
    if (command !== '') this.cliCommands.push(command);
    if (command === 'serial') {
      // Betaflight-lineage layout: id, FUNCTION mask, then four baud columns.
      // The mask is a BITMASK here — FUNCTION_RX_SERIAL is 1<<6 = 64 — unlike
      // the MSP passthrough argument, which is a bit index.
      const lines = [
        'serial 0 1 115200 57600 0 115200',
        'serial 2 0 115200 57600 0 115200',
        'serial 30 0 115200 57600 0 115200',
      ];
      if (this.options.rxPortId !== undefined) {
        lines.splice(1, 0, `serial ${this.options.rxPortId} 64 115200 57600 0 115200`);
      }
      await this.write(`${lines.join('\r\n')}\r\n\r\n# `);
      return;
    }
    if (command === 'exit') {
      // Leaving the CLI REBOOTS the FC; it comes back speaking MSP.
      await this.write('\r\nRebooting');
      this.mode = 'idle';
      return;
    }
    if (command.startsWith('serialpassthrough ')) {
      // Real firmware prints this and then pumps bytes forever. No prompt ever
      // comes back, and MSP never returns on this link.
      await this.write('\r\nForwarding, power cycle to exit.\r\n');
      this.mode = 'bridge';
      return;
    }
    await this.write(`###ERROR: UNKNOWN COMMAND: '${command}'###\r\n# `);
  }

  private write(text: string): Promise<void> {
    return this.transport.write(Uint8Array.from([...text].map((c) => c.charCodeAt(0))));
  }
}

// ---------------------------------------------------------------------------

const FAST = {
  cli: { settleMs: 2, timeoutMs: 500 },
  settleMs: 5,
  trainingSettleMs: 1,
  bootDelayMs: 30,
  syncTimeoutMs: 40,
  commandTimeoutMs: 200,
} as const;

const connect = (options: MockCliFcOptions = {}, chunkSize?: number) => {
  const [host, device] = MockSerialTransport.pair(
    chunkSize !== undefined ? { chunkSize } : {},
  );
  const fc = new MockCliFc(device, { rxPortId: '1', ...options });
  return { host, fc };
};

/** Every ESP command packet the host actually put on the wire. */
function sentEspOps(host: MockSerialTransport): number[] {
  const parser = new SlipParser();
  const ops: number[] = [];
  for (const write of host.written) {
    for (const packet of parser.push(write)) {
      if (packet.length >= 8 && packet[0] === 0x00) ops.push(packet[1]!);
    }
  }
  return ops;
}

/** Give the mock's inbox and any pending writes a real tick to drain. */
const pause = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(() => resolve(), ms));

const allBytes = (host: MockSerialTransport): number[] =>
  host.written.flatMap((write) => [...write]);

describe('esp8266MacFromEfuses', () => {
  // Transcribed from ESP8266ROM.read_mac() in esptool/targets/esp8266.py.
  it('takes the OUI from mac3 when mac3 is set', () => {
    const mac = esp8266MacFromEfuses(0xaa_00_00_00, 0x00_00_bb_cc, 0x00_11_22_33);
    expect(formatMac(mac!)).toBe('11:22:33:bb:cc:aa');
  });

  it('falls back to 18:FE:34 when the selector byte is 0', () => {
    const mac = esp8266MacFromEfuses(0xaa_00_00_00, 0x00_00_bb_cc, 0);
    expect(formatMac(mac!)).toBe('18:fe:34:bb:cc:aa');
  });

  it('falls back to AC:D0:74 when the selector byte is 1', () => {
    const mac = esp8266MacFromEfuses(0xaa_00_00_00, 0x00_01_bb_cc, 0);
    expect(formatMac(mac!)).toBe('ac:d0:74:bb:cc:aa');
  });

  it('reports an unknown OUI as undefined instead of throwing', () => {
    // Upstream raises FatalError here. A probe must never let one unreadable
    // field destroy the rest of the reading.
    expect(esp8266MacFromEfuses(0, 0x00_02_00_00, 0)).toBeUndefined();
  });
});

describe('esp8266ChipDescription', () => {
  // Transcribed from ESP8266ROM.get_chip_description() / _get_flash_size().
  const efuses = (bits: number[]): number[] => {
    const words = [0, 0, 0, 0];
    for (const bit of bits) words[bit >>> 5] = words[bit >>> 5]! | (1 << (bit & 31));
    return words;
  };

  it('is an ESP8266EX when neither ESP8285 bit is set', () => {
    expect(esp8266ChipDescription([0, 0, 0, 0])).toBe('ESP8266EX');
  });

  it('reads 1MB and 2MB parts off bits 4, 121, 122', () => {
    // _get_flash_size returns 1 for (r0_4 && !r3_25 && !r3_27 && !r3_26) and 2
    // when r3_26 joins it; the mirrored branch (!r0_4 && r3_25) returns 2 and 4.
    expect(esp8266ChipDescription(efuses([4]))).toBe('ESP8285N08');
    expect(esp8266ChipDescription(efuses([4, 122]))).toBe('ESP8285N16');
    // Bit 4 clear and bit 80 clear: not an ESP8285 at all, whatever the size bits say.
    expect(esp8266ChipDescription(efuses([121]))).toBe('ESP8266EX');
    // Bit 80 is the other ESP8285 marker; with r3_25 the size code is 2 => N16.
    expect(esp8266ChipDescription(efuses([80, 121]))).toBe('ESP8285N16');
    // Size code 4 has no name in the table, so it lands on the bare fallback.
    expect(esp8266ChipDescription(efuses([80, 121, 122]))).toBe('ESP8285');
  });

  it('uses bit 5 for the high-temperature grade', () => {
    expect(esp8266ChipDescription(efuses([4, 5]))).toBe('ESP8285H08');
    expect(esp8266ChipDescription(efuses([4, 5, 122]))).toBe('ESP8285H16');
  });

  it('falls back to a bare ESP8285 when the size bits make no sense', () => {
    expect(esp8266ChipDescription(efuses([4, 123]))).toBe('ESP8285');
  });
});

describe('probeElrsBootloader', () => {
  it('enters the bootloader, syncs, and reads an identity', async () => {
    const { host, fc } = connect();
    const result = await probeElrsBootloader(host, FAST);

    expect(result.portId).toBe('1');
    expect(result.target).toBe('BETAFPV_2400_RX');
    expect(result.bootloaderRequested).toBe(true);
    expect(result.synced).toBe(true);
    expect(result.syncAttempts).toBe(1);
    expect(result.chipMagic).toBe(ESP8266_CHIP_MAGIC);
    expect(result.isEsp8266Family).toBe(true);
    expect(result.chipDescription).toBe('ESP8285N08');
    expect(result.mac).toBe('18:fe:34:a1:b2:00');
    expect(result.error).toBeUndefined();
    expect(fc.receiver.phase).toBe('bootloader');
  });

  it('writes and erases NOTHING', async () => {
    const { host, fc } = connect();
    await probeElrsBootloader(host, FAST);

    // Two independent checks: what the receiver was handed, and what the host
    // actually put on the wire. The second is the one that cannot be fooled by
    // a mock that quietly ignores something.
    expect(fc.receiver.destructiveOps).toEqual([]);
    expect(new Set(fc.receiver.receivedOps)).toEqual(new Set([0x08, 0x0a]));
    for (const op of sentEspOps(host)) {
      expect(DESTRUCTIVE_COMMANDS.has(op), `op 0x${op.toString(16)}`).toBe(false);
      expect([0x08, 0x0a]).toContain(op);
    }
  });

  it('reads only the registers it documents, in order', async () => {
    const { host, fc } = connect();
    await probeElrsBootloader(host, FAST);
    expect(fc.receiver.registerReads).toEqual([
      ESP_CHIP_DETECT_MAGIC_REG,
      ...ESP8266_EFUSE_REGS,
    ]);
  });

  it('sends the training pattern BEFORE the reboot frame', async () => {
    const { host } = connect();
    await probeElrsBootloader(host, FAST);
    const stream = allBytes(host);
    const frameAt = indexOfSubsequence(stream, [0xec, 0x09, 0x32, 0x62, 0x6c]);
    const trainingAt = indexOfSubsequence(stream, [0x07, 0x07, 0x12, 0x20, 0x55, 0x55]);
    expect(trainingAt).toBeGreaterThanOrEqual(0);
    expect(frameAt).toBeGreaterThan(trainingAt);
  });

  it('asks the receiver to reboot exactly once', async () => {
    const { host, fc } = connect();
    await probeElrsBootloader(host, FAST);
    expect(fc.receiver.rebootFrames).toBe(1);
  });

  it('always reports the power cycle and the replug, even when it works', async () => {
    const { host } = connect();
    const result = await probeElrsBootloader(host, FAST);
    // The receiver is in UART download mode and does not leave it on its own;
    // the probe deliberately sends no FLASH_END, which is what would reboot it.
    expect(result.powerCycleRequired).toBe(true);
    // Serial passthrough is a one-way byte pump, exactly as scanElrsViaCli reports.
    expect(result.reconnectRequired).toBe(true);
  });

  it('retries SYNC and says how many attempts it took', async () => {
    // Upstream syncs seven times per connect attempt; one silent SYNC means
    // nothing at all.
    const { host } = connect({ receiver: { syncFailures: 3 } });
    const result = await probeElrsBootloader(host, FAST);
    expect(result.synced).toBe(true);
    expect(result.syncAttempts).toBe(4);
  });

  it('survives a ROM that answers one SYNC several times over', async () => {
    // The behaviour esptool's seven-response drain exists for. The stale SYNC
    // answers must not be mistaken for the READ_REG answer.
    const { host } = connect({ receiver: { syncReplies: 8 } }, 11);
    const result = await probeElrsBootloader(host, FAST);
    expect(result.synced).toBe(true);
    expect(result.chipMagic).toBe(ESP8266_CHIP_MAGIC);
  });

  it('reports a ROM that never answers instead of throwing', async () => {
    const { host, fc } = connect({ receiver: { syncFailures: 99 } });
    const result = await probeElrsBootloader(host, { ...FAST, syncAttempts: 2 });
    expect(result.synced).toBe(false);
    expect(result.syncAttempts).toBe(2);
    expect(result.error).toMatch(/sync/i);
    // The receiver still moved, and the operator still has to replug: the
    // whole reason a failure here is a result and not an exception.
    expect(result.bootloaderRequested).toBe(true);
    expect(result.powerCycleRequired).toBe(true);
    expect(result.reconnectRequired).toBe(true);
    expect(fc.receiver.destructiveOps).toEqual([]);
  });

  it('treats a silent receiver as an unknown target, not a failure', async () => {
    // Upstream's own comment: "Cannot detect RX target, blindly flashing!"
    const { host } = connect({ receiver: { announceTarget: false } });
    const result = await probeElrsBootloader(host, FAST);
    expect(result.target).toBeUndefined();
    expect(result.synced).toBe(true);
  });

  it('reports a chip that is not in the ESP8266 family rather than assuming', async () => {
    const { host } = connect({
      receiver: { registers: { [ESP_CHIP_DETECT_MAGIC_REG]: 0x00f01d83 } },
    });
    const result = await probeElrsBootloader(host, FAST);
    expect(result.isEsp8266Family).toBe(false);
    expect(result.chipMagic).toBe(0x00f01d83);
    // Everything else still comes back; heliup's flash path is what does not
    // apply, and that is the caller's decision to take.
    expect(result.synced).toBe(true);
  });

  it('still reports the chip when the MAC OUI is unrecognised', async () => {
    const { host } = connect({
      receiver: {
        registers: {
          [ESP_CHIP_DETECT_MAGIC_REG]: ESP8266_CHIP_MAGIC,
          [ESP8266_EFUSE_REGS[1]]: 0x00_02_00_00, // selector 2: upstream's FatalError
        },
      },
    });
    const result = await probeElrsBootloader(host, FAST);
    expect(result.mac).toBeUndefined();
    expect(result.chipDescription).toBeDefined();
  });

  it('refuses before touching the receiver when no UART carries the RX', async () => {
    const { host, fc } = connect({ rxPortId: undefined });
    await expect(probeElrsBootloader(host, FAST)).rejects.toBeInstanceOf(PassthroughError);
    // Nothing was rebooted, so nothing needs a power cycle — the refusal is
    // free, which is the whole point of doing the lookup first.
    expect(fc.receiver.rebootFrames).toBe(0);
    expect(fc.receiver.phase).toBe('application');
    expect(sentEspOps(host)).toEqual([]);
  });

  it('leaves the CLI on that refusal instead of abandoning the FC at a prompt', async () => {
    // "Free" is only true if the FC comes back. Walking away with dispose()
    // leaves it at a `# ` prompt with MSP silent, so a probe that never
    // started still costs a replug.
    const { host, fc } = connect({ rxPortId: undefined });
    await expect(probeElrsBootloader(host, FAST)).rejects.toBeInstanceOf(PassthroughError);
    expect(fc.cliCommands).toContain('exit');
  });

  it('reads the RX UART out of the CLI rather than guessing', async () => {
    const { host, fc } = connect({ rxPortId: 'UART5' });
    const result = await probeElrsBootloader(host, FAST);
    expect(result.portId).toBe('UART5');
    expect(fc.cliCommands).toContain('serial');
    expect(fc.cliCommands).toContain('serialpassthrough UART5 420000 rxtx reset');
  });

  it('works when the link fragments every frame', async () => {
    const { host } = connect({}, 3);
    const result = await probeElrsBootloader(host, FAST);
    expect(result.synced).toBe(true);
    expect(result.chipDescription).toBe('ESP8285N08');
  });
});

describe('the mock itself', () => {
  it('will not answer SLIP while the receiver is still running its firmware', async () => {
    // If this ever passes, the fixture has stopped modelling the thing that
    // makes the bootloader entry necessary in the first place.
    const [host, device] = MockSerialTransport.pair();
    const receiver = new MockEspRomReceiver(device);
    host.onData(() => undefined);
    device.onData((chunk) => void receiver.receive(chunk));
    await host.write(slipEncode(Uint8Array.from([0x00, 0x08, 0x24, 0x00, 0, 0, 0, 0])));
    await pause(20);
    expect(receiver.phase).toBe('application');
    expect(receiver.receivedOps).toEqual([]);
  });

  it('goes silent when the training pattern did not come first', async () => {
    // Proves the rule has teeth. Without it, "the probe sends training first"
    // would be asserted only by a byte-order test that a refactor could quietly
    // stop exercising.
    const [host, device] = MockSerialTransport.pair();
    const receiver = new MockEspRomReceiver(device, { requireTraining: true });
    device.onData((chunk) => void receiver.receive(chunk));
    await requestElrsBootloader(host, { skipTraining: true, bootDelayMs: 30 });
    expect(receiver.phase).toBe('bootloader');
    await host.write(slipEncode(Uint8Array.from([0x00, 0x08, 0x24, 0x00, 0, 0, 0, 0])));
    await pause(20);
    expect(receiver.receivedOps).toEqual([0x08]); // heard, and deliberately ignored
  });

  it('rejects a reboot frame whose CRC is wrong', async () => {
    const [host, device] = MockSerialTransport.pair();
    const receiver = new MockEspRomReceiver(device);
    device.onData((chunk) => void receiver.receive(chunk));
    const frame = Uint8Array.from([0xec, 0x09, 0x32, 0x62, 0x6c, 0x45, 0x53, 0x50, 0x38, 0x32, 0x00]);
    await host.write(frame);
    await pause(20);
    expect(receiver.rebootFrames).toBe(0);
    expect(receiver.phase).toBe('application');
  });

  it('answers a ROM-only command list, and rejects the rest', async () => {
    const [host, device] = MockSerialTransport.pair();
    const receiver = new MockEspRomReceiver(device, { requireTraining: false });
    device.onData((chunk) => void receiver.receive(chunk));
    await host.write(Uint8Array.from([0x07, 0x07, 0x12, 0x20, ...new Array<number>(32).fill(0x55)]));
    await host.write(Uint8Array.from([0xec, 0x09, 0x32, 0x62, 0x6c, 0x45, 0x53, 0x50, 0x38, 0x32, 0x1a]));
    await pause(20);
    // ERASE_FLASH (0xD0) is a STUB command; a ROM loader does not have it, and
    // heliup never uploads a stub.
    const replies: number[][] = [];
    const parser = new SlipParser();
    host.onData((chunk) => {
      for (const packet of parser.push(chunk)) replies.push([...packet]);
    });
    await host.write(slipEncode(Uint8Array.from([0x00, 0xd0, 0x00, 0x00, 0, 0, 0, 0])));
    await pause(20);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.at(-1)).toBe(ROM_INVALID_RECV_MSG);
  });
});

function indexOfSubsequence(haystack: readonly number[], needle: readonly number[]): number {
  outer: for (let at = 0; at + needle.length <= haystack.length; at++) {
    for (let i = 0; i < needle.length; i++) if (haystack[at + i] !== needle[i]) continue outer;
    return at;
  }
  return -1;
}
