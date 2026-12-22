// SPDX-License-Identifier: GPL-3.0-only

/**
 * Driving the real command surface with no hardware.
 *
 * `run()` returns an exit code and takes its sinks, its serial link and its
 * home directory as injected dependencies, so a test is: a temporary directory,
 * a `MockFcDevice` on the far end of a `MockSerialTransport`, and an argv. That
 * is the SAME mock the flows are tested against, which matters more than the
 * convenience — a command-line harness with a mock of its own would be a second
 * description of what a flight controller does, free to agree with heliup and
 * disagree with the firmware, which is exactly how the `MSP_BATTERY_STATE`
 * layout bug survived for months with every test green.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockFcDevice, MockSerialTransport, type MockFcConfig } from '@heliup/core';
import { AM32_MCU_VARIANTS, AM32_NAME_SIZE, MockFourWayDevice } from '@heliup/upstream';

/** The STM32F051 the mock reports, whose layout the seeding above fills. */
const F051 = AM32_MCU_VARIANTS[0x1f06]!;
const AM32_F051_FIRMWARE_START = F051.firmwareStart;
const AM32_F051_NAME_BLOCK = F051.eepromOffset - AM32_NAME_SIZE;
import { MockOwnedLink, type AppLink } from '@heliup/flows';
import type { SerialPortCandidate } from '@heliup/node';
import { run } from '../run.js';
import type { CliDeps, LinkHandle } from '../context.js';
import { EXIT, type ExitCode } from '../exit.js';
import type { Terminal } from '../tty.js';

export interface HarnessFc extends MockFcConfig {
  /** What the ESCs behind the motor outputs report. An FC cannot see this. */
  readonly escVersion?: string;
  readonly escsPresent?: number;
  /**
   * Fill the mock ESCs' application region, so they look FLASHED.
   *
   * A blank one is refused by `updateEscFirmware` — "the application region
   * read back as entirely erased" — which is a real and correct refusal and
   * not the state a bench ESC is in. Off by default so that refusal stays
   * testable.
   */
  readonly escsProgrammed?: boolean;
}

export interface HarnessOptions {
  readonly fc?: HarnessFc | undefined;
  readonly ports?: readonly SerialPortCandidate[];
  /** Replaces port enumeration wholesale — for a host that cannot do it at all. */
  readonly listPorts?: CliDeps['listPorts'];
  readonly home: string;
  readonly manifest?: unknown;
  readonly fetchImpl?: CliDeps['fetchImpl'];
  /**
   * How the operator answers. Default is NOT a terminal, so a test that does
   * not opt in exercises the piped-stdin refusal — which is the state a CI
   * runner and a cron job are in, and the one a write must never assume yes
   * from.
   */
  readonly answers?: readonly string[] | 'no-tty';
  /**
   * A DFU bootloader for the mock board. Default is `'unavailable'` — the
   * host-without-libusb refusal — so no test can reach the REAL USB bus by
   * forgetting an option, and a test that flashes an FC has to hand heliup
   * its bootloader explicitly.
   */
  readonly dfu?: CliDeps['acquireDfu'];
  /** Reach the mock board — to inject a 4-way fault, or read what was written. */
  readonly onBoard?: (board: MockBoard) => void;
}

/**
 * A terminal that answers with a fixed script.
 *
 * Deliberately runs out rather than repeating: a question heliup asks that the
 * test did not plan for reads as end-of-input, which is a NO. A stubbed "yes to
 * everything" would let a fifth confirmation appear and pass unnoticed, and the
 * whole point of the four is that a new one is a decision somebody makes.
 */
export function scriptedTerminal(answers: readonly string[]): Terminal & { asked: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  return {
    asked,
    interactive: true,
    async question(prompt: string): Promise<string | undefined> {
      asked.push(prompt);
      return queue.shift();
    },
    // Keys come off the same script, one entry per keypress.
    async readKey(): Promise<string | undefined> {
      return queue.shift();
    },
  };
}

export interface RunResult {
  readonly code: ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  /** stdout parsed as NDJSON. Empty unless `--json` was passed. */
  readonly records: readonly Record<string, unknown>[];
}

const DEFAULT_PORTS: readonly SerialPortCandidate[] = [
  { path: '/dev/mock0', manufacturer: 'heliup test' },
];

/**
 * One mock flight controller, and a way to open link after link onto it.
 *
 * The second part is what a WRITE needs. Every path that alters an FC destroys
 * its own transport — leaving the Rotorflight CLI reboots the board, a `save`
 * reboots it again — and `MockOwnedLink` models that faithfully: after
 * `abandon()` its writes fail and getting the link back means a NEW transport
 * object, exactly as a USB re-enumeration does. A mock whose writes kept
 * working after a hand-over would be a mock that agrees with the code instead
 * of with the hardware, which is this project's costliest recurring bug.
 */
export interface MockBoard {
  /** The device end, so a test can watch or reconfigure it. */
  readonly fc: MockFcDevice;
  /**
   * The ESCs behind the motor outputs, once something has entered passthrough.
   *
   * Late-bound because the 4-way device is built when the FC hands the link
   * over, which is the same order the hardware does it in. A test that wants to
   * make a write fail sets `onFourWay` instead.
   */
  readonly fourWay: MockFourWayDevice | undefined;
  /** Called as each 4-way session opens, so a test can inject a fault. */
  onFourWay?: (device: MockFourWayDevice) => void;
  /** A fresh owned link onto the same board — what a reconnect gets. */
  open(): LinkHandle;
}

export function mockBoard(fc: HarnessFc): MockBoard {
  const { escVersion, escsPresent, escsProgrammed, ...rest } = fc;
  const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
  const board = {
    fourWay: undefined as MockFourWayDevice | undefined,
    onFourWay: undefined as ((device: MockFourWayDevice) => void) | undefined,
  };
  const mock = new MockFcDevice(device, {
    ...rest,
    fourWayDevice: (transport, onExit) => {
      const fourWay = new MockFourWayDevice(transport, {
        escCount: escsPresent ?? rest.escCount ?? 0,
        ...(escVersion !== undefined ? { version: escVersion } : {}),
        onExit,
      });
      if (escsProgrammed === true) {
        for (const memory of fourWay.flash.values()) {
          // Everything below the 32-byte name block the mock already wrote —
          // the same region `seedEscFlash` fills for the flow tests.
          for (let at = AM32_F051_FIRMWARE_START; at < AM32_F051_NAME_BLOCK; at++) {
            memory.set(at, (at * 7) & 0xff);
          }
        }
      }
      board.fourWay = fourWay;
      board.onFourWay?.(fourWay);
      return fourWay;
    },
  });
  return {
    fc: mock,
    get fourWay(): MockFourWayDevice | undefined {
      return board.fourWay;
    },
    get onFourWay(): ((device: MockFourWayDevice) => void) | undefined {
      return board.onFourWay;
    },
    set onFourWay(handler: ((device: MockFourWayDevice) => void) | undefined) {
      board.onFourWay = handler;
    },
    open(): LinkHandle {
      const link: AppLink = new MockOwnedLink(host);
      let abandoned = false;
      return {
        transport: link,
        path: '/dev/mock0',
        // Mirrors NodeSerialTransport: a close after an abandon touches
        // nothing, so a flow that walked away from a rebooting FC needs no
        // cleanup of its own and a test can tell the two apart.
        close: async () => {
          if (!abandoned) await link.close();
        },
        abandon: () => {
          abandoned = true;
          link.abandon();
        },
      };
    },
  };
}

/** One board, one link — the read commands' shape. */
export function mockLink(fc: HarnessFc): { transport: AppLink; handle: LinkHandle } {
  const handle = mockBoard(fc).open();
  return { transport: handle.transport, handle };
}

export async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'heliup-cmd-'));
}

export async function removeHome(home: string): Promise<void> {
  await rm(home, { recursive: true, force: true });
}

export async function runCli(
  argv: readonly string[],
  options: HarnessOptions,
): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  // ONE board across the whole invocation, so a reconnect after a reboot
  // reaches the same flight controller with the same uid — which is what the
  // registry keys everything on, and what a job's `reacquireSerial` needs.
  const board = options.fc === undefined ? undefined : mockBoard(options.fc);
  if (board !== undefined) options.onBoard?.(board);
  const answers = options.answers;
  const deps: CliDeps = {
    listPorts: options.listPorts ?? (async () => options.ports ?? DEFAULT_PORTS),
    openLink: async () => {
      if (board === undefined) throw new Error('this test wired up no flight controller');
      return board.open();
    },
    // A home passed explicitly on every run, so nothing here can reach the
    // operator's real fleet.
    env: {},
    homedir: () => options.home,
    // Default: NOT a terminal. A test has to opt into being able to say yes,
    // which is the same asymmetry the product has.
    terminal:
      answers === undefined || answers === 'no-tty'
        ? { interactive: false, question: async () => undefined }
        : scriptedTerminal(answers),
    // Tests must not sit for thirty seconds waiting for a mock to re-enumerate.
    reconnectTimeoutMs: 2_000,
    acquireDfu: options.dfu ?? 'unavailable',
    ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
  const code = await run({
    argv: ['--home', options.home, ...argv],
    sinks: {
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
    },
    deps,
  });
  const records = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { code, stdout, stderr, records };
}

/** Both streams, for a test that only cares that a phrase appeared somewhere. */
export function everything(result: RunResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

export { EXIT };
