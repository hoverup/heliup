// SPDX-License-Identifier: GPL-3.0-only

/**
 * The command surface, end to end, against a mock flight controller.
 *
 * Every test here drives the real `run()` — real argument parsing, real
 * registry file, real manifest, real flows — with only the serial link and the
 * home directory swapped out. What is being checked is mostly not "does it
 * print something": it is the exit codes, the refusals, and the two properties
 * this build exists to hold, which are that nothing writes to a device and that
 * a refusal never reads as a failure.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessFc } from './testing/harness.js';
import { SerialPortListError } from '@heliup/node';
import { EXIT, everything, removeHome, runCli, tempHome } from './testing/harness.js';

const UID = 'cafe0123beef4567deadd00d';

/** A Goosky S2 Ultra as heliup actually reads one: 4.5.1 on an F405. */
const S2_ULTRA: HarnessFc = {
  fcVersion: '4.5.1',
  uid: UID,
  cliDiffAll: '# diff all\nset motor_pwm_protocol = DSHOT600\naux 0 0 0 1700 2100 0 0\n',
};

let home: string;

beforeEach(async () => {
  home = await tempHome();
});

afterEach(async () => {
  await removeHome(home);
});

describe('heliup detect', () => {
  it('reads the FC, anchors the aircraft by uid, and omits raw payloads by default', async () => {
    const result = await runCli(['detect'], { home, fc: S2_ULTRA });

    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('RTFL 4.5.1');
    expect(result.stdout).toContain(UID);
    // The MCU target is the flash-artifact key; the board name is identity.
    // heliup had these the wrong way round and every plan resolved no image.
    expect(result.stdout).toContain('STM32F405');
    expect(result.stdout).toContain('GOOSKY_F4MINI');
    // Raw bytes are diagnostic detail — omitted by default, shown under -v.
    expect(result.stdout).not.toContain('Raw MSP payloads');
  });

  it('persists the aircraft, so the next command needs no cable', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    const doc = JSON.parse(await readFile(join(home, 'registry.json'), 'utf8')) as {
      aircraft: { stm32Uid: string }[];
    };
    expect(doc.aircraft.map((entry) => entry.stm32Uid)).toEqual([UID]);
  });

  it('says that no template is applied and nothing is intended', async () => {
    const result = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(result.stdout).toContain('none applied');
    expect(result.stdout).toContain('heliup intends nothing');
  });
});

describe('heliup show', () => {
  it('renders the device tree the rail and the cards are views of', async () => {
    const result = await runCli(['show'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('Flight controller');
    expect(result.stdout).toContain('4.5.1');
    // NOT "current" — nobody has pinned this helicopter to a baseline, so
    // heliup has judged nothing and must not report a verdict it never reached.
    // It used to say `current` here because `detectAircraft` falls back to the
    // newest stable baseline when there is no pin, and every surface treated
    // that opinion as an intent. `aircraftTree` now withholds the evaluation
    // unless the readings were judged against the operator's own pin.
    expect(result.stdout).toContain('no target version');
    expect(result.stdout).not.toContain('current');
  });

  // The everything-page's rule: absent is a VALUE. A device nobody read renders
  // saying so, never omitted and never zero, so two readings of one aircraft
  // are the same length and can be diffed.
  it('--all-fields prints every group with its bytes, including unread ones', async () => {
    const result = await runCli(['show', '--all-fields'], { home, fc: S2_ULTRA });
    expect(result.stdout).toContain('MSP_BATTERY_STATE');
    expect(result.stdout).toContain('— not read —');
    expect(result.stdout).toContain('MSP_BOARD_INFO');
  });

  it('rejects an option the command does not take rather than ignoring it', async () => {
    const result = await runCli(['fleet', '--all-fields'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('--all-fields');
  });
});

describe('heliup fleet and baselines', () => {
  it('says "none yet" for a first run rather than showing an empty table', async () => {
    const result = await runCli(['fleet'], { home });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('None yet.');
  });

  it('lists an aircraft heliup has met, without a cable', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    const result = await runCli(['fleet'], { home });
    expect(result.stdout).toContain('Rotorflight 4.5.1');
    // Nothing has re-read it, so it carries no verdict — colouring one from
    // remembered data states something heliup has not earned.
    expect(result.stdout).toContain('not scanned yet');
  });

  // `compatible` says what will not break; `recommended` says what the baseline
  // INSTALLS. Merging them put a green dot beside an arrow on one row.
  it('prints compatible and installs as two separate facts', async () => {
    const result = await runCli(['baselines'], { home });
    expect(result.stdout).toContain('compatible 4.6.x · installs 4.6.0');
    expect(result.stdout).toContain('rf-2.3');
    // edgetx pins an open range and has nothing to install.
    expect(result.stdout).toContain('nothing to install');
  });
});

describe('heliup pin', () => {
  it('applies a template, reports what was set device by device, and the next detect judges from it', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    const pinned = await runCli(['pin', 'rf-2.3'], { home });
    expect(pinned.code).toBe(EXIT.ok);
    // The materialised intents, device by device — the report IS the act.
    expect(pinned.stdout).toContain('template rf-2.3 applied');
    expect(pinned.stdout).toContain('fc');
    expect(pinned.stdout).toContain('→ 4.6.0');
    expect(pinned.stdout).toContain('→ 2.22');

    const detect = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(detect.stdout).toContain('rf-2.3');
    expect(detect.stdout).toContain('intended 4.6.0');
  });

  it('--clear removes the intents, and heliup goes back to intending nothing', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });
    const cleared = await runCli(['pin', '--clear'], { home });
    expect(cleared.code).toBe(EXIT.ok);
    const detect = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(detect.stdout).toContain('none applied');
  });

  it('--device holds ONE device at a version, and releasing restores its intent', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });
    const held = await runCli(['pin', '--device', 'fc', '4.5.1'], { home });
    expect(held.code).toBe(EXIT.ok);
    expect(held.stdout).toContain('pinned to 4.5.1');

    const released = await runCli(['pin', '--device', 'fc', '--clear'], { home });
    expect(released.code).toBe(EXIT.ok);
    // The desire the pin displaced stands again — release returns the device
    // to its template's intention, not to nothing.
    expect(released.stdout).toContain('4.6.0');
  });

  // A pin naming a baseline this build does not ship is a refusal, not an
  // error: nothing was written, and the operator can see the alternatives.
  it('refuses a baseline this build does not ship — exit 3, nothing written', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    const result = await runCli(['pin', 'rf-9.9'], { home });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('heliup declined');
    expect(result.stderr).toContain('Nothing was written.');
    expect(result.stderr).toContain('rf-2.2-stable');
  });

  it('refuses to pin one device with two selectors', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    const result = await runCli(['pin', 'rf-2.3', '--aircraft', 'a', '--radio', 'b'], { home });
    expect(result.code).toBe(EXIT.refused);
  });
});

describe('heliup plan', () => {
  it('prints a plan and says, in words, that it wrote nothing', async () => {
    const result = await runCli(['plan'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('heliup wrote nothing');
    expect(result.stdout).toContain('`heliup run` is the command that applies it');
  });

  // Borrowed from terraform, and the reason to have it: a nightly job that only
  // wakes somebody when a fleet has drifted.
  it('--detailed-exitcode exits 0 when the aircraft is already on its baseline', async () => {
    const result = await runCli(['plan', '--detailed-exitcode'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('changes');
  });

  it('--detailed-exitcode exits 2 when the plan would change something', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });
    const result = await runCli(['plan', '--detailed-exitcode'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.changes);
    expect(result.stdout).toContain('4.5.1 -> 4.6.0');
    // The reason, verbatim from the planner — a bare arrow renders "does not
    // satisfy" and "works, and the baseline installs a newer one" identically.
    expect(result.stdout).toMatch(/flash|install/i);
  });

  // Fetching writes to a disk cache and to nothing else. It exists because the
  // first product principle is that heliup works at a field with no
  // connectivity — it is not a step towards flashing.
  it('--fetch verifies against the manifest pin and caches only what matches', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });

    const bytes = new TextEncoder().encode(':00000001FF\n');
    const result = await runCli(['plan', '--fetch'], {
      home,
      fc: S2_ULTRA,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/octet-stream' },
        arrayBuffer: async () => bytes.slice().buffer,
      }),
    });

    // The hash does not match the pin, so heliup says so — and says it beside
    // the step it belongs to rather than replacing the whole report.
    expect(result.stdout).toContain('sha256 mismatch');
    expect(result.stdout).toContain('heliup wrote nothing');
    expect(result.code).toBe(EXIT.ok);
    // ...and nothing was filed under a hash it does not have.
    await expect(readdir(join(home, 'artifacts'))).rejects.toThrow();
  });

  it('an exit of 2 is still not an apply: nothing about the aircraft changed', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });
    await runCli(['plan', '--detailed-exitcode'], { home, fc: S2_ULTRA });
    const doc = JSON.parse(await readFile(join(home, 'registry.json'), 'utf8')) as {
      aircraft: { devices: Record<string, { version: string }> }[];
    };
    expect(doc.aircraft[0]?.devices['fc']?.version).toBe('4.5.1');
  });
});

describe('heliup snapshot', () => {
  it('captures a dump and says the flight controller has rebooted', async () => {
    const result = await runCli(['snapshot', 'capture'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    // Said before it runs and again after, because a command that silently
    // reboots a flight controller is one nobody can plan around.
    expect(result.stdout).toContain('REBOOTS the flight controller');
    expect(result.stdout).toContain('has rebooted');
  });

  it('lists and shows what it captured', async () => {
    await runCli(['snapshot', 'capture'], { home, fc: S2_ULTRA });
    const list = await runCli(['snapshot', 'list'], { home });
    expect(list.code).toBe(EXIT.ok);
    expect(list.stdout).toContain('rotorflight 4.5.1');

    const id = /id\s+(\S+)/.exec(list.stdout)?.[1];
    expect(id).toBeDefined();
    const shown = await runCli(['snapshot', 'show', id!], { home });
    expect(shown.stdout).toContain('motor_pwm_protocol');
  });

  // The dump on stdout in BOTH modes, because `heliup snapshot export ID >
  // config.txt` has to produce the file and not a description of it.
  it('export puts the dump on stdout and the commentary on stderr', async () => {
    await runCli(['snapshot', 'capture'], { home, fc: S2_ULTRA });
    const list = await runCli(['snapshot', 'list'], { home });
    const id = /id\s+(\S+)/.exec(list.stdout)![1]!;

    const exported = await runCli(['snapshot', 'export', id], { home });
    expect(exported.stdout).toContain('# heliup export');
    expect(exported.stdout).toContain('motor_pwm_protocol');
    expect(exported.stderr).toContain('suggested file name');
    expect(exported.stderr).not.toContain('motor_pwm_protocol');
  });

  it('refuses an ambiguous snapshot id rather than exporting the wrong one', async () => {
    const result = await runCli(['snapshot', 'show'], { home });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('needs a snapshot id');
  });
});

describe('heliup scan esc', () => {
  it('states the cost before it runs, and records what answered', async () => {
    const result = await runCli(['scan', 'esc'], {
      home,
      fc: {
        ...S2_ULTRA,
        escCount: 2,
        escVersion: '2.20',
        // A real 3S pack, in Rotorflight's field order — the layout heliup got
        // wrong for months by transcribing it from a Betaflight-lineage tool.
        battery: { cellCount: 3, voltage: 12.36, state: 0 },
      },
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('writes nothing to any ESC');
    expect(result.stdout).toContain('4-way interface');
    expect(result.stdout).toContain('battery connected to answer');
    // The pack is sampled at the last moment MSP answers, and what came back
    // is always reported.
    expect(result.stdout).toContain('12.36V over 3S');
    expect(result.stdout).toContain('2.20');
    expect(result.stdout).toContain('the FC is speaking MSP again');
  }, 20_000);

  it('refuses to scan something it has no reader for', async () => {
    const result = await runCli(['scan', 'gyro'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('heliup scan esc');
  });
});

describe('ports and refusals', () => {
  it('uses the only serial port and says which', async () => {
    const result = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(result.stdout).toContain('/dev/mock0');
  });

  // heliup will not write MSP frames at somebody's 3D printer.
  it('refuses to guess between several ports — exit 3', async () => {
    const result = await runCli(['detect'], {
      home,
      fc: S2_ULTRA,
      ports: [{ path: '/dev/ttyUSB0' }, { path: '/dev/ttyACM0' }],
    });
    expect(result.code).toBe(EXIT.refused);
    expect(everything(result)).toContain('--port');
    expect(result.stderr).toContain('Nothing was written.');
  });

  // A laptop: Bluetooth headphones, debug consoles, and one board whose USB
  // descriptor says Rotorflight. That is not a guess, so heliup uses it.
  it('uses the ONE port that names itself a flight controller, among several', async () => {
    const result = await runCli(['detect'], {
      home,
      fc: S2_ULTRA,
      ports: [
        { path: '/dev/tty.Bluetooth-Incoming-Port' },
        { path: '/dev/tty.debug-console' },
        { path: '/dev/tty.usbmodem0x80000001', manufacturer: 'Rotorflight', serialNumber: '0x8000000' },
      ],
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('identifies as a flight controller');
    // macOS enumerates the dial-in node; heliup opens the call-out twin.
    expect(result.stdout).toContain('/dev/cu.usbmodem0x80000001');
  });

  it('still refuses when two ports name themselves flight controllers', async () => {
    const result = await runCli(['detect'], {
      home,
      fc: S2_ULTRA,
      ports: [
        { path: '/dev/ttyACM0', manufacturer: 'Rotorflight' },
        { path: '/dev/ttyACM1', manufacturer: 'Rotorflight' },
      ],
    });
    expect(result.code).toBe(EXIT.refused);
    expect(everything(result)).toContain('--port');
  });

  it('refuses when there is no port at all', async () => {
    const result = await runCli(['detect'], { home, fc: S2_ULTRA, ports: [] });
    expect(result.code).toBe(EXIT.refused);
  });

  // A container, a minimal image or a sandbox has no `udevadm`, and that is not
  // a statement about what is plugged in. Both paths refuse with the remedy
  // rather than failing with a stack trace.
  it('refuses, with the remedy, when the host cannot enumerate ports at all', async () => {
    const listPorts = async (): Promise<never> => {
      throw new SerialPortListError(new Error('spawn udevadm ENOENT'));
    };
    for (const argv of [['detect'], ['ports']]) {
      const result = await runCli(argv, { home, fc: S2_ULTRA, listPorts });
      expect(result.code, argv[0]).toBe(EXIT.refused);
      expect(result.stderr, argv[0]).toContain('cannot enumerate serial ports');
      expect(result.stderr, argv[0]).toContain('--port');
      expect(result.stderr, argv[0]).not.toContain('at Object');
    }
  });

  it('lists the ports so --port has something to name', async () => {
    const result = await runCli(['ports'], {
      home,
      ports: [{ path: '/dev/ttyACM0', manufacturer: 'STMicroelectronics' }],
    });
    expect(result.stdout).toContain('/dev/ttyACM0');
    expect(result.stdout).toContain('STMicroelectronics');
  });
});

describe('the shape of the surface itself', () => {
  /**
   * THE FLAGS STAY ABSENT EVEN NOW THAT THE BINARY CAN WRITE.
   *
   * This test used to assert there was no way to write at all, which stopped
   * being true the day `run` landed. It is REWRITTEN rather than deleted,
   * because the half that mattered never depended on the write half being
   * absent: every refusal heliup has is argued individually, so one switch that
   * turned them all off would turn off the ones nobody meant. There is
   * deliberately no `--force`, no `--yes`, no `--no-verify` and no synonym —
   * and `parseArgs` in strict mode rejects an option nobody declared, so an
   * accidental reintroduction has to be a deliberate line in OPTION_CONFIG.
   */
  it('has no --force, --yes or --no-verify — on any command, including the writing ones', async () => {
    for (const forbidden of ['--force', '--yes', '--no-verify', '--assume-yes', '-y']) {
      for (const command of ['plan', 'run', 'rollback', 'esc', 'radio']) {
        const result = await runCli([command, forbidden], { home, fc: S2_ULTRA });
        expect(result.code, `${command} ${forbidden}`).toBe(EXIT.error);
        expect(result.stderr, `${command} ${forbidden}`).not.toContain('heliup declined');
      }
    }
  });

  it('still has no command that flashes a flight controller, under any name', async () => {
    for (const forbidden of ['apply', 'flash', 'write', 'dfu', 'erase']) {
      const result = await runCli([forbidden], { home });
      expect(result.code, forbidden).toBe(EXIT.error);
      expect(result.stderr, forbidden).toContain(`heliup has no command "${forbidden}"`);
    }
  });

  it('bare `heliup` prints the help, which states both what it can and cannot write', async () => {
    const result = await runCli([], { home });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('CAN FLASH A FLIGHT CONTROLLER');
    // ...and the honest limit beside it: no libusb, no flash, refused up front.
    expect(result.stdout).toContain('refused BEFORE step 1');
    expect(result.stdout).toContain('no --force');
    // The exit codes are part of the contract, so they are part of the help.
    expect(result.stdout).toContain('3  heliup refused — NOTHING WAS WRITTEN');
    expect(result.stdout).toContain('4  heliup wrote something and did NOT finish');
  });

  // A rendering choice and nothing else: the records go to stdout, the prose
  // moves to stderr, and neither stream ever carries both.
  it('--json puts NDJSON on stdout and the human text on stderr', async () => {
    const result = await runCli(['show', '--json'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout.split('\n').filter((line) => line !== '').every((line) => line.startsWith('{'))).toBe(true);
    expect(result.stderr).toContain('Flight controller');
    const fc = result.records.find((record) => record['kind'] === 'fc');
    expect(fc).toMatchObject({ component: 'rotorflight', version: '4.5.1' });
    // Absent is a value, with the key kept.
    for (const record of result.records) {
      expect(Object.keys(record)).toContain('statusNote');
    }
  });

  it('--json is not consent: the read-only commands are still all there is', async () => {
    const result = await runCli(['apply', '--json'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.error);
  });

  // Two invocations against one home would each load the whole document,
  // each mutate their own copy, and the second save would lose the first's
  // aircraft. IndexedDB gave the browser that for free.
  it('refuses to run a second writing command against a locked home — exit 3', async () => {
    await writeFile(
      join(home, '.lock'),
      JSON.stringify({ pid: process.pid, at: 'now', command: 'detect' }),
    );
    const result = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('another heliup command');
    expect(result.stderr).toContain('Nothing was written.');
  });

  it('...but a read-only command is unaffected by the lock', async () => {
    await writeFile(
      join(home, '.lock'),
      JSON.stringify({ pid: process.pid, at: 'now', command: 'detect' }),
    );
    expect((await runCli(['baselines'], { home })).code).toBe(EXIT.ok);
  });

  it('--version prints a version', async () => {
    const result = await runCli(['--version'], { home });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
