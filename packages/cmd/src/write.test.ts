// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE WRITE SLICE, end to end, against a mock flight controller and mock ESCs.
 *
 * Everything here drives the real `run()` — real argument parsing, a real
 * registry file on disk, the real manifest, the real flows, the real
 * `createJobRunner` — with only the serial link, the home directory and the
 * operator's answers swapped out. What is being checked is almost never "does
 * it print something": it is the refusals, the exit codes, and the four
 * questions staying four.
 *
 * **A no-tty run answers NO by default.** `runCli` supplies a non-interactive
 * terminal unless a test passes `answers`, which is the same asymmetry the
 * product has: a script has to work to say yes, and cannot.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MockDfuTransport, sha256Hex } from '@heliup/core';
import type { CliDeps } from './context.js';
import type { HarnessFc, MockBoard } from './testing/harness.js';
import { EXIT, everything, removeHome, runCli, tempHome } from './testing/harness.js';

const UID = 'cafe0123beef4567deadd00d';

/** A Goosky S2 Ultra as heliup actually reads one: 4.5.1 on an F405. */
const S2_ULTRA: HarnessFc = {
  fcVersion: '4.5.1',
  uid: UID,
  cliDiffAll: '# diff all\nset motor_pwm_protocol = DSHOT600\naux 0 0 0 1700 2100 0 0\n',
};

/** …with two AM32 ESCs and a real 3S pack, in Rotorflight's own field order. */
const WITH_ESCS: HarnessFc = {
  ...S2_ULTRA,
  escCount: 2,
  escVersion: '2.20',
  battery: { cellCount: 3, voltage: 12.36, state: 0 },
  // FLASHED, like a bench ESC. A blank application region is refused by
  // `updateEscFirmware` and that refusal has its own test below.
  escsProgrammed: true,
};

/**
 * A manifest whose ONLY divergence from the bench aircraft is the ESC.
 *
 * The shipped manifest always moves the flight controller as well, and an fc
 * flash is blocked on this host — so without this there is no way to exercise
 * the job path end to end at all. `rotorflight` is pinned to exactly what the
 * mock reports, so its step comes out `noop`.
 */
const ESC_ONLY_MANIFEST = {
  schemaVersion: 1,
  updatedAt: '2026-08-06',
  baselines: [
    {
      id: 'esc-only',
      channel: 'stable',
      components: {
        rotorflight: '4.5.1',
        am32: { compatible: '2.x', recommended: '2.21' },
      },
      artifacts: {},
    },
  ],
  presets: [],
};

/**
 * A unified image: the pointer pair at 0x08002800 publishing a blank
 * board-configuration area, exactly as a real `rotorflight_*_STM32F405.hex`
 * does. Same fixture as the flows' flash tests — the values are the ones read
 * out of the shipped 4.6.0 release.
 */
function unifiedHex(): string {
  const records: string[] = [':020000040800F2'];
  const rec = (addr: number, data: number[]): string => {
    const body = [data.length, (addr >> 8) & 0xff, addr & 0xff, 0, ...data];
    const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
    return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
  };
  records.push(rec(0x0000, [1, 2, 3, 4]));
  // start = 0x08002808, end = 0x08004000, little-endian.
  records.push(rec(0x2800, [0x08, 0x28, 0x00, 0x08, 0x00, 0x40, 0x00, 0x08]));
  records.push(rec(0x4000, [9, 9, 9, 9]));
  records.push(':00000001FF');
  return records.join('\n');
}

const BOARD_CONFIG_TEXT =
  'board_name GOOSKY_F4MINI\nresource MOTOR 1 C08\nfeature ESC_SENSOR\n';

interface ServedArtifact {
  readonly sha256: string;
  readonly url: string;
  readonly redistributable: true;
  readonly bytes: Uint8Array;
}

/** An artifact whose hash really matches its bytes, so the verify runs for real. */
async function serveArtifact(text: string): Promise<ServedArtifact> {
  const bytes = new TextEncoder().encode(text);
  const hash = await sha256Hex(bytes);
  return { sha256: hash, url: `https://example.com/${hash}`, redistributable: true, bytes };
}

/**
 * A manifest that moves ONLY the flight controller: 4.5.1 on the bench, 4.6.0
 * recommended, with the F405 image and the S2 Ultra's board config pinned —
 * the two artifact dimensions a real FC flash needs.
 */
function fcFlashManifest(image: ServedArtifact, config: ServedArtifact): unknown {
  const ref = ({ bytes: _bytes, ...rest }: ServedArtifact): Record<string, unknown> => ({ ...rest });
  return {
    schemaVersion: 1,
    updatedAt: '2026-08-07',
    baselines: [
      {
        id: 'fc-bench',
        channel: 'stable',
        components: {
          rotorflight: { compatible: '4.x', recommended: '4.6.0' },
        },
        artifacts: {
          rotorflight: {
            targets: { STM32F405: ref(image) },
            boardConfigs: { 'GSKY-GOOSKY_F4MINI': ref(config) },
          },
        },
      },
    ],
    presets: [],
  };
}

let home: string;

beforeEach(async () => {
  home = await tempHome();
});

afterEach(async () => {
  await removeHome(home);
});

/** The AM32 image an operator names. Raw bytes, so no address is invented. */
async function escImageFile(name = 'AM32_GOOSKY_3S_F421_2.20.hex'): Promise<string> {
  const path = join(home, name);
  // 0x1000..0x7BFF is what the official image fills; anything larger reaches
  // the settings page and `planAm32Flash` refuses it.
  await writeFile(path, Buffer.alloc(0x2000, 0xa5));
  return path;
}

/* ------------------------------------------------------------- NO TTY ⇒ NO */

describe('a write with no terminal', () => {
  // Where a command line is most likely to become dangerous. `heliup run <
  // /dev/null` would otherwise hear four instant EOFs and mass erase a flight
  // controller with nobody present.
  it('refuses every writing command, with exit 3 and nothing written', async () => {
    for (const argv of [
      ['run'],
      ['rollback', 'snap-1'],
      ['recover'],
      ['esc', 'update', '--esc', '0', '--image', 'x.hex'],
      ['radio', 'sync', '--volume', home],
      ['rx', 'update', '--domain', 'lbt'],
      ['swash'],
    ]) {
      const result = await runCli(argv, { home, fc: WITH_ESCS });
      expect(result.code, argv.join(' ')).toBe(EXIT.refused);
      expect(result.stderr, argv.join(' ')).toContain('not attached to a terminal');
      expect(result.stderr, argv.join(' ')).toContain('Nothing was written.');
    }
  });

  // The refusal names the absent flag rather than leaving somebody hunting for
  // it — and says why there is not one.
  it('says there is no flag that answers for you, and why', async () => {
    const result = await runCli(['run'], { home, fc: WITH_ESCS });
    expect(result.stderr).toContain('four different sets of facts');
  });

  it('leaves the reads working, because a read consents to nothing', async () => {
    expect((await runCli(['detect'], { home, fc: S2_ULTRA })).code).toBe(EXIT.ok);
    expect((await runCli(['plan'], { home, fc: S2_ULTRA })).code).toBe(EXIT.ok);
  });
});

/* ------------------------------------------------------------- heliup swash */

describe('heliup swash (servo centres)', () => {
  it('holds every servo at centre, moves the picked one, saves on s, releases on q', async () => {
    let board: MockBoard | undefined;
    const result = await runCli(['swash'], {
      home,
      fc: S2_ULTRA,
      answers: ['2', '.', '.', '>', ',', 's', 'q'],
      onBoard: (b) => {
        board = b;
      },
    });
    expect(result.code, everything(result)).toBe(EXIT.ok);
    const text = everything(result);
    expect(text).toContain('>S2 1511*');
    expect(text).toContain('saved servo centres 1500, 1511, 1500 µs');
    expect(text).toContain('servos released.');
    const fc = board!.fc;
    expect(fc.eepromWrites).toBe(1);
    expect(fc.servoMids).toEqual([1500, 1511, 1500]);
    expect(fc.servoOverrides.slice(0, 3)).toEqual([2001, 2001, 2001]);
  }, 30_000);

  it('puts unsaved centres back when you quit without saving', async () => {
    let board: MockBoard | undefined;
    const result = await runCli(['swash'], {
      home,
      fc: S2_ULTRA,
      answers: ['3', '<', '<', 'q'],
      onBoard: (b) => {
        board = b;
      },
    });
    expect(result.code).toBe(EXIT.ok);
    expect(everything(result)).toContain('no centres were saved.');
    expect(board!.fc.eepromWrites).toBe(0);
    expect(board!.fc.servoMids).toEqual([1500, 1500, 1500]);
  }, 30_000);

  it('releases on Ctrl-C too, and ignores a servo number that does not exist', async () => {
    let board: MockBoard | undefined;
    await runCli(['swash'], {
      home,
      fc: S2_ULTRA,
      answers: ['7', '.', '\u0003'],
      onBoard: (b) => {
        board = b;
      },
    });
    // '7' selected nothing, so '.' moved servo 1; Ctrl-C put it back and released.
    expect(board!.fc.servoMids).toEqual([1500, 1500, 1500]);
    expect(board!.fc.servoOverrides.slice(0, 3)).toEqual([2001, 2001, 2001]);
  }, 30_000);
});

/* -------------------------------------------------------- heliup rx update */

describe('heliup rx update', () => {
  // The receiver answers the FC with NO transmitter linked, but only for about
  // a minute after power-on before ExpressLRS starts its own WiFi. So the slow
  // part comes first with the heli unplugged, and heliup then waits for it.
  it('asks for the phrase BEFORE the heli is plugged in, then waits for it', async () => {
    const result = await runCli(['rx', 'update', '--domain', 'lbt'], {
      home,
      ports: [],
      answers: ['example phrase', 'example phrase'],
    });
    const text = everything(result);
    expect(text).toContain('Now plug in USB');
    expect(text.indexOf('Now plug in')).toBeGreaterThan(text.indexOf('replaces whatever'));
    // Nobody plugged anything in: a refusal, nothing written.
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('no flight controller appeared');
  }, 10_000);

  it('refuses before anything else when the phrase is mistyped', async () => {
    const result = await runCli(['rx', 'update', '--domain', 'lbt'], {
      home,
      ports: [],
      answers: ['example phrase', 'another phrase'],
    });
    expect(result.code).toBe(EXIT.refused);
    expect(everything(result)).not.toContain('Now plug in');
  });

  it('refuses with no --domain, naming both choices', async () => {
    const result = await runCli(['rx', 'update'], { home, answers: [] });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('--domain lbt or --domain fcc');
  });
});

/* ------------------------------------------------------------- heliup run */

describe('heliup run', () => {
  it('does nothing, and says so, when the aircraft already matches its plan', async () => {
    const onCurrent = { ...S2_ULTRA, fcVersion: '4.6.0' };
    await runCli(['detect'], { home, fc: onCurrent });
    await runCli(['pin', 'rf-2.2-stable'], { home });
    const result = await runCli(['run'], { home, fc: onCurrent, answers: [] });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('Nothing to do');
    expect(result.stdout).toContain('heliup wrote nothing');
  });

  // A FIRST RUN: heliup has never been told what this helicopter should run.
  // It used to plan nothing and leave the operator to discover `heliup pin`.
  it('offers the newest template on a first run, and a no writes nothing', async () => {
    const result = await runCli(['run'], { home, fc: S2_ULTRA, answers: ['no'] });
    expect(result.code).toBe(EXIT.refused);
    const text = everything(result);
    expect(text).toContain('has no template yet');
    expect(text).toContain('rf-2.3');
    expect(text).toContain('Rotorflight 4.6.0');
    expect(text).toContain('heliup pin rf-2.3');
    expect(result.stderr).toContain('Nothing was written.');
    expect((await runCli(['fleet', '--json'], { home })).stdout).not.toContain('rf-2.3');
  });

  it('applies the template on yes and plans from it in the same run', async () => {
    const result = await runCli(['run'], { home, fc: S2_ULTRA, answers: ['yes'] });
    const text = everything(result);
    expect(text).toContain('template rf-2.3 applied');
    // The plan that follows is built from the template just applied — here it
    // carries an FC flash, which this harness's host refuses before step 1.
    expect(text).toContain('4.5.1 -> 4.6.0');
    expect(result.code).toBe(EXIT.refused);
    // Recorded, so the NEXT run does not ask again.
    expect((await runCli(['fleet', '--json'], { home })).stdout).toContain('rf-2.3');
  });

  /**
   * THE BLOCKER THAT MAKES THIS BINARY HONEST, on a host whose libusb cannot
   * load.
   *
   * The binary can flash a flight controller now, but only where the native
   * `usb` module actually loads — everywhere else the capability is probed
   * UP FRONT and the job refused BEFORE step 1, never discovered as a throw
   * with the board erased in its bootloader. The harness models that host by
   * default (`dfu: 'unavailable'`), which doubles as the guarantee that no
   * test reaches the real USB bus by forgetting an option. The WHOLE job is
   * refused rather than the one step: a baseline applies as a unit, and half
   * a baseline is neither the state the aircraft came from nor the one it
   * was going to.
   */
  it('refuses a flight-controller flash before step 1 when libusb is unavailable', async () => {
    await runCli(['detect'], { home, fc: S2_ULTRA });
    await runCli(['pin', 'rf-2.3'], { home });
    const result = await runCli(['run'], { home, fc: S2_ULTRA, answers: ['yes', 'yes'] });

    expect(result.code).toBe(EXIT.refused);
    expect(everything(result)).toContain('DFU bootloader');
    expect(result.stderr).toContain('Nothing was written.');
    // ...and it never got as far as asking. A question asked before a refusal
    // teaches an operator that their answer did not matter.
    expect(everything(result)).not.toContain('Type "yes"');
  });

  /**
   * THE FLIGHT-CONTROLLER FLASH, end to end from the terminal: plan → one
   * yes → `diff all` snapshot → DFU → fetch + hash-verify → BOARD CONFIG
   * SPLICED IN → write → reboot into the new firmware → settings restored.
   *
   * The splice assertion is the load-bearing one. `boardConfigFor` is wired
   * in `runJobOnCable` beside `acquireDfu`, and a host that can suddenly
   * flash without naming the board is the fourth door — the defect that
   * shipped aircraft with no gyro orientation and no ESC telemetry. If that
   * wiring is ever dropped, the config never reaches the written image and
   * this test fails on the bytes, not on a mock's opinion.
   */
  it('flashes the FC through DFU with the board config spliced in, then restores', async () => {
    const image = await serveArtifact(unifiedHex());
    const config = await serveArtifact(BOARD_CONFIG_TEXT);
    const fetchImpl: NonNullable<CliDeps['fetchImpl']> = async (url) => {
      const body = String(url) === image.url ? image.bytes : config.bytes;
      return new Response(body.slice().buffer);
    };
    const manifest = fcFlashManifest(image, config);
    const options = { home, manifest, fetchImpl };

    await runCli(['detect'], { ...options, fc: S2_ULTRA });
    await runCli(['pin', 'fc-bench'], options);

    const dfu = new MockDfuTransport();
    let board: MockBoard | undefined;
    const result = await runCli(['run'], {
      ...options,
      fc: S2_ULTRA,
      answers: ['yes'],
      onBoard: (b) => {
        board = b;
      },
      dfu: async () => ({
        connect: () => dfu.connect(),
        disconnect: () => dfu.disconnect(),
        download: (i, o) => dfu.download(i, o),
        // Manifestation reboots the board into what was just written — the
        // mock's version flips here, exactly when the hardware's would.
        leaveDfu: async () => {
          await dfu.leaveDfu();
          board!.fc.fcVersion = '4.6.0';
        },
      }),
    });

    expect(result.code, everything(result)).toBe(EXIT.ok);
    // The gate ran and filled the reserved area in.
    expect(result.stdout).toContain('board configuration written');
    // ...and the bytes that reached the bootloader carry it. The blob opens
    // with the magic the firmware requires or ignores the area entirely.
    expect(dfu.flashed).toHaveLength(1);
    const written = Buffer.from(dfu.flashed[0]!);
    expect(written.includes(Buffer.from('## Rotorflight Custom Defaults'))).toBe(true);
    expect(dfu.leftDfu).toBe(true);
    // The settings came back from the pre-flash snapshot on the new firmware.
    expect(result.stdout).toContain('4.6.0');
  }, 30_000);

  // Nothing ticked never means everything. `--only ''` is the terminal's empty
  // tick-box and the difference between its two readings is a mass erase.
  it('refuses an empty --only rather than widening it to the whole plan', async () => {
    for (const value of ['', ',', ' , ']) {
      const result = await runCli(['run', '--only', value], {
        home,
        fc: S2_ULTRA,
        answers: ['yes'],
      });
      expect(result.code, JSON.stringify(value)).toBe(EXIT.refused);
      expect(result.stderr, JSON.stringify(value)).toContain('will not read that as "everything"');
    }
  });

  /**
   * A PLAN WITH AN ESC STEP AND NO INDEX IS A REFUSAL, NOT A GUESS.
   *
   * Needs a manifest whose only divergence is the ESC — the shipped one always
   * moves the flight controller too, and that is blocked on this host — so this
   * uses `ESC_ONLY_MANIFEST`. A plan built from a REMEMBERED detection has one
   * `am32` version and no `escIndex`, and guessing there would flash the tail's
   * firmware onto the main.
   */
  it('refuses to guess which ESC when the plan carries no index', async () => {
    const options = { home, manifest: ESC_ONLY_MANIFEST, fc: WITH_ESCS };
    await runCli(['detect'], options);
    // Apply the template FIRST — intents are what a plan derives from now.
    await runCli(['pin', 'esc-only'], options);
    // Seed a remembered COLLECTIVE `esc` reading with no per-ESC indexes —
    // `scan esc` now records `esc-0` / `esc-1` individually, so this shape
    // comes from a legacy/remembered registry record.
    const registryPath = join(home, 'registry.json');
    const doc = JSON.parse(await readFile(registryPath, 'utf8'));
    doc.aircraft[0].devices.esc = {
      version: '2.20',
      source: 'remembered',
      detectedAt: '2026-08-01T00:00:00.000Z',
    };
    await writeFile(registryPath, JSON.stringify(doc, null, 2));
    const image = await escImageFile();

    const result = await runCli(['run', '--esc-image', image], {
      ...options,
      answers: ['yes', 'yes'],
    });
    expect(result.code, everything(result)).toBe(EXIT.refused);
    expect(result.stderr).toContain('--esc');
    expect(result.stderr).toContain('Nothing was written.');
  }, 60_000);

  /**
   * THE WHOLE JOB PATH, through `createJobRunner` and `applyPlan`, on an ESC.
   *
   * This is the one that proves the CLI adds no orchestration: the plan, the
   * confirmation, the backup-first executor, the per-ESC adapter and the report
   * are all the flows', and this file supplies only the answers.
   */
  it('runs an ESC step and reports what was written and what was read back', async () => {
    const options = { home, manifest: ESC_ONLY_MANIFEST, fc: WITH_ESCS };
    await runCli(['detect'], options);
    // Apply the template FIRST — intents are what a plan derives from now.
    await runCli(['pin', 'esc-only'], options);
    await runCli(['scan', 'esc'], options);
    const image = await escImageFile('AM32_GOOSKY_3S_F421_2.21.hex');

    // `scan esc` records esc-0 and esc-1 individually; scope to esc-0 to test
    // running a single ESC step end to end.
    const result = await runCli(['run', '--esc-image', image, '--only', 'esc-0'], {
      ...options,
      // The job's yes, then the ESC flash plan's yes. Two questions, because
      // they are two different sets of facts.
      answers: ['yes', 'yes'],
    });

    expect(result.code, everything(result)).toBe(EXIT.ok);
    // The confirmation counted WRITES, including anything the closure added —
    // never the number of ticks.
    expect(result.stdout).toContain('steps that will run');
    expect(result.stdout).toContain('of those, writes');
    // Two claims, kept apart, in the report the executor produced.
    expect(result.stdout).toContain('written:');
    expect(result.stdout).toContain('read back:');
    // The ESC's own sentence: what makes an AM32 flash safe is what it does
    // NOT write. (Matched loosely because the renderer wraps at 74 columns.)
    expect(result.stdout).toContain('deliberately wrote nothing to its');
    // ...and the report never claims to know what the aircraft runs now.
    expect(result.stdout).toContain('does NOT say what the aircraft is running');
    expect((await readdir(join(home, 'esc-backups'))).length).toBeGreaterThan(0);
  }, 90_000);
});

/* ------------------------------------------------------ heliup esc update */

describe('heliup esc update', () => {
  it('refuses to guess which motor output to write', async () => {
    const image = await escImageFile();
    const result = await runCli(['esc', 'update', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['yes', 'yes'],
    });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('--esc');
    expect(result.stderr).toContain('Nothing was written.');
  });

  it('needs an image, because heliup vendors no AM32 builds', async () => {
    const result = await runCli(['esc', 'update', '--esc', '0'], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('--image');
  });

  it('refuses a file that is not there — before anything is opened', async () => {
    const result = await runCli(
      ['esc', 'update', '--esc', '0', '--image', join(home, 'nope.hex')],
      { home, fc: WITH_ESCS, answers: ['yes'] },
    );
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('Nothing has been written.');
  });

  /**
   * THE WHOLE ENVELOPE, over a real 4-way session against the mock ESC.
   *
   * The four things being proved are the ones that keep an ESC recoverable: a
   * backup exists on disk afterwards, the read-back is reported SEPARATELY from
   * the write, the settings page is reported unchanged, and the version is NOT
   * guessed from the filename when the image hash is not in the manifest.
   */
  it('backs up first, writes, and reports the read-back as its own claim', async () => {
    const image = await escImageFile();
    const result = await runCli(['esc', 'update', '--esc', '0', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });

    expect(result.code, everything(result)).toBe(EXIT.ok);
    // The backup, on disk, as bytes something that is not heliup could use.
    const backups = await readdir(join(home, 'esc-backups'));
    expect(backups).toHaveLength(1);
    const bytes = await readFile(join(home, 'esc-backups', backups[0]!, 'application.bin'));
    expect(bytes.length).toBeGreaterThan(0);

    // Two claims, never one — the values stay short and the qualification
    // that makes the read-back honest is stated below them, once.
    expect(result.stdout).toContain('read back');
    expect(result.stdout).toContain('matched byte for byte');
    expect(result.stdout).toContain('settings page');
    expect(result.stdout).toContain('unchanged');
    // Whitespace-normalised: the caveats are wrapped to 78 columns, so a
    // phrase worth asserting on is exactly one that may straddle a newline.
    const flat = result.stdout.replace(/\s+/g, ' ');
    expect(flat).toContain('the flash checking its own work');
    // The version is never guessed from the filename — with no matching SHA-256
    // in the manifest, heliup reports it honestly as not known.
    expect(result.stdout).toContain('not known · not in manifest');
    // And the sentence that distinguishes present from alive.
    expect(flat).toContain('power-cycle');
    expect(flat).toContain('ALIVE rather than merely present');
    // The flash plan is stated ONCE, in the confirmation that asks for it —
    // it used to be logged as well, six identical lines a moment apart.
    expect(result.stdout.match(/of headroom before the settings page/g) ?? []).toHaveLength(1);
  }, 30_000);

  /**
   * A DECLINED PLAN IS A REFUSAL, and the backup taken before it is not a
   * write to the ESC.
   *
   * `updateEscFirmware` reads the application region and stores it BEFORE it
   * shows the plan, deliberately: a backup that only happens once the operator
   * has agreed is a backup that does not exist when they say no and then
   * change their mind. So a file on disk here is correct, and the thing under
   * test is that the ESC itself was not touched — exit 3, in those words.
   */
  it('is a refusal when the flash plan is declined, with the ESC untouched', async () => {
    const image = await escImageFile();
    const result = await runCli(['esc', 'update', '--esc', '0', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['no'],
    });
    expect(result.code, everything(result)).toBe(EXIT.refused);
    expect(result.stderr).toContain('Nothing was written to the ESC');
    expect(result.stderr).toContain('never part way through one');
    // The backup is on disk, and that is the point of taking it first.
    expect(await readdir(join(home, 'esc-backups'))).toHaveLength(1);
  }, 30_000);

  /**
   * EXIT 4 IS NOT EXIT 3, and this is the test that keeps them apart.
   *
   * A dropped write mid-flash is the one failure this code must never describe
   * as "nothing was written": an operator who reads that puts the aircraft back
   * together and flies a half-written ESC.
   */
  it('reports a flash that stopped part way as exit 4, never as a refusal', async () => {
    const image = await escImageFile();
    let writes = 0;
    const result = await runCli(['esc', 'update', '--esc', '0', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
      onBoard: (board: MockBoard) => {
        board.onFourWay = (device) => {
          // Fail every attempt at write number 12, so the retry path is
          // exhausted rather than papered over.
          device.failWrite = () => ++writes > 12;
        };
      },
    });

    expect(result.code, everything(result)).toBe(EXIT.partial);
    expect(result.stderr).toContain('SOMETHING WAS WRITTEN');
    expect(result.stderr).not.toContain('Nothing was written.');
    expect(result.stderr).toContain('before flying');
  }, 60_000);
});

/* ----------------------------------------------------- heliup esc restore */

describe('heliup esc restore and backups', () => {
  it('says none yet rather than showing an empty table', async () => {
    const result = await runCli(['esc', 'backups'], { home });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('None.');
  });

  it('lists what a write left behind, and restores only to the ESC it came off', async () => {
    const image = await escImageFile();
    await runCli(['esc', 'update', '--esc', '0', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });

    const list = await runCli(['esc', 'backups'], { home });
    expect(list.stdout).toContain('esc0-');
    const id = /id\s+(\S+)/.exec(list.stdout)?.[1];
    expect(id).toBeDefined();

    // The two ESCs on a helicopter are a main and a tail. A backup written to
    // the wrong one is a decision, not an accident.
    const wrong = await runCli(['esc', 'restore', id!, '--esc', '1'], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });
    expect(wrong.code).toBe(EXIT.refused);
    expect(wrong.stderr).toContain('main and a tail');
  }, 60_000);

  /**
   * A RESTORE SAYS HOW FAR IT HAS GOT, exactly as an update does.
   *
   * The progress reporter was written inline at the update's call site and
   * the restore's did not have one, so a 27 KB restore printed nothing
   * between the confirmation and the verify — about forty silent seconds on
   * real hardware (bench, 2026-08-07). Silence is worst on this path: it is
   * the one somebody runs when a write has already gone wrong, and the
   * progress line is how they tell a working flash from a hung one before
   * reaching for the pack.
   */
  it('reports progress while restoring, the same as an update does', async () => {
    const image = await escImageFile();
    await runCli(['detect'], { home, fc: WITH_ESCS });
    await runCli(['esc', 'update', '--esc', '0', '--image', image], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });
    const list = await runCli(['esc', 'backups'], { home });
    const id = /id\s+(\S+)/.exec(list.stdout)?.[1];
    expect(id).toBeDefined();

    const restored = await runCli(['esc', 'restore', id!, '--esc', '0'], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });
    expect(restored.code, everything(restored)).toBe(EXIT.ok);
    expect(restored.stdout).toMatch(/\d+ \/ \d+ bytes/);
  }, 60_000);

  it('refuses a backup id that could escape the store', async () => {
    const result = await runCli(['esc', 'restore', '../../etc/passwd'], {
      home,
      fc: WITH_ESCS,
      answers: ['yes'],
    });
    expect(result.code).toBe(EXIT.error);
  });
});

/* ---------------------------------------------------------- heliup radio */

/** The smallest thing `inspectRadioSdCard` will call an EdgeTX card. */
async function fakeCard(): Promise<string> {
  const card = join(home, 'card');
  for (const dir of ['MODELS', 'RADIO', 'SCRIPTS', 'SOUNDS', 'FIRMWARE']) {
    await mkdir(join(card, dir), { recursive: true });
  }
  await writeFile(join(card, 'RADIO', 'radio.yml'), 'board: tx16s\nversion: 2.10.5\n');
  return card;
}

describe('heliup radio', () => {
  it('refuses a directory that is not a radio, rather than writing its id file into it', async () => {
    const plain = join(home, 'not-a-card');
    await mkdir(plain, { recursive: true });
    const result = await runCli(['radio', 'read', '--volume', plain], { home });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('Nothing was written.');
    expect(await readdir(plain)).toEqual([]);
  });

  it('reads a card, writes its id file once, and names the mount rather than a slot', async () => {
    const card = await fakeCard();
    const first = await runCli(['radio', 'read', '--volume', card], { home });
    expect(first.code, everything(first)).toBe(EXIT.ok);
    expect(first.stdout).toContain('heliup wrote its id file');

    // Never overwritten: every pinned baseline and every install receipt hangs
    // off that id.
    const second = await runCli(['radio', 'read', '--volume', card], { home });
    expect(second.stdout).toContain('first sight');
    expect(second.stdout).not.toContain('heliup wrote its id file');
  });

  // A radio is pinned in its OWN right, never inheriting from linked aircraft.
  it('refuses to sync a radio nobody has pinned, and says how to pin it', async () => {
    const card = await fakeCard();
    await runCli(['transmitter', 'read', '--volume', card], { home });
    const result = await runCli(['transmitter', 'sync', '--volume', card], {
      home,
      answers: ['yes'],
    });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('--transmitter');
    expect(result.stderr).toContain('--radio');
    expect(result.stderr).toContain('in its own right');
    expect(result.stderr).toContain('Nothing was written.');
  });

  it('accepts legacy `radio` as a compatibility alias for `transmitter`', async () => {
    const card = await fakeCard();
    const read = await runCli(['radio', 'read', '--volume', card], { home });
    expect(read.code, everything(read)).toBe(EXIT.ok);
    const sync = await runCli(['radio', 'sync', '--volume', card], { home, answers: ['yes'] });
    expect(sync.code).toBe(EXIT.refused);
  });

  it('needs --volume, and says the handset is a mount rather than a card slot', async () => {
    const result = await runCli(['radio', 'read'], { home });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('USB storage mode');
  });
});

/* ------------------------------------------------------------ scan rx */

describe('heliup scan rx', () => {
  // The replug this ends in is real, and the instruction is worthless without
  // the flight battery in it WHEN ONE IS CONNECTED: the FC is powered from
  // both, so pulling USB alone leaves it in passthrough. But a receiver read or
  // flash needs no pack at all (bench, 2026-12-19), so the battery is named as
  // conditional rather than demanded.
  it('states the replug including the flight battery when one is connected', async () => {
    const result = await runCli(['scan', 'rx'], { home, fc: S2_ULTRA });
    const flat = result.stdout.replace(/\s+/g, ' ');
    expect(flat).toContain('the flight battery too if one is connected');
    expect(result.stdout).toContain('writes nothing to the receiver');
  }, 30_000);
});

/* --------------------------------------------------------- the surface */

describe('the write surface itself', () => {
  it('names every write command in the help, with what it costs', async () => {
    const result = await runCli([], { home });
    for (const command of ['run', 'rollback', 'esc', 'radio']) {
      expect(result.stdout, command).toContain(command);
    }
    // `ui-flows.md` §2.3: a multi-device operation with a dependency closure
    // starts only in the run bar; a single-device operation starts only on that
    // device. So `run` is not "the only write" — it is the only CLOSURE.
    expect(result.stdout).toContain('ONLY PLACE A MULTI-DEVICE WRITE STARTS');
  });

  it('rejects an option a writing command does not take', async () => {
    const result = await runCli(['run', '--volume', '/tmp'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('--volume');
  });

  // Two invocations against one home would each load the whole registry
  // document and the second save would lose the first's aircraft.
  it('takes the home lock for a run, and refuses rather than racing', async () => {
    await writeFile(
      join(home, '.lock'),
      JSON.stringify({ pid: process.pid, at: 'now', command: 'run' }),
    );
    const result = await runCli(['run'], { home, fc: S2_ULTRA, answers: ['yes'] });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('another heliup command');
  });
});

/* --------------------------------------------------------- heliup recover */

describe('heliup recover', () => {
  /** Detect + pin + a stored snapshot: the record a recovery works FROM. */
  async function recoverFixtures(): Promise<{
    options: {
      home: string;
      manifest: unknown;
      fetchImpl: NonNullable<CliDeps['fetchImpl']>;
    };
  }> {
    const image = await serveArtifact(unifiedHex());
    const config = await serveArtifact(BOARD_CONFIG_TEXT);
    const fetchImpl: NonNullable<CliDeps['fetchImpl']> = async (url) => {
      const body = String(url) === image.url ? image.bytes : config.bytes;
      return new Response(body.slice().buffer);
    };
    const options = { home, manifest: fcFlashManifest(image, config), fetchImpl };
    await runCli(['detect'], { ...options, fc: S2_ULTRA });
    await runCli(['pin', 'fc-bench'], options);
    await runCli(['snapshot', 'capture'], { ...options, fc: S2_ULTRA });
    return { options };
  }

  it('refuses when no bootloader is on the bus, pointing at BOOT0 and the battery', async () => {
    const { options } = await recoverFixtures();
    const result = await runCli(['recover'], {
      ...options,
      fc: S2_ULTRA,
      answers: ['yes'],
      dfu: async () => {
        throw new Error(
          'no STM32 DFU bootloader (0483:df11) is on the USB bus. BOOT0 … FLIGHT BATTERY …',
        );
      },
    });
    expect(result.code, everything(result)).toBe(EXIT.refused);
    expect(result.stderr).toContain('BOOT0');
    expect(result.stderr).toContain('Nothing was written.');
  });

  // Rung A of the bench ladder, as a test: adopt, read the plan, walk away.
  it('cancelling at the confirmation writes nothing — exit 3, board untouched', async () => {
    const { options } = await recoverFixtures();
    const dfu = new MockDfuTransport();
    const result = await runCli(['recover'], {
      ...options,
      fc: S2_ULTRA,
      answers: [], // interactive, but the first question is answered NO
      dfu: async () => dfu,
    });
    expect(result.code, everything(result)).toBe(EXIT.refused);
    expect(result.stderr).toContain('still in its DFU bootloader, untouched');
    expect(dfu.flashed).toHaveLength(0);
    // The confirmation carried the three facts that may never be dropped.
    expect(result.stdout).toContain('SHA-256');
    expect(result.stdout).toContain('cannot back this board up first');
    expect(result.stdout).toContain('spliced in');
  });

  it('recovers end to end: flash with the splice, restore, arming re-enabled', async () => {
    const { options } = await recoverFixtures();
    const dfu = new MockDfuTransport();
    const result = await runCli(['recover'], {
      ...options,
      fc: S2_ULTRA,
      answers: ['yes', 'yes'],
      dfu: async () => dfu,
    });
    expect(result.code, everything(result)).toBe(EXIT.ok);
    expect(dfu.flashed).toHaveLength(1);
    // The board config reached the written bytes — the one gate ran.
    expect(
      Buffer.from(dfu.flashed[0]!).includes(Buffer.from('## Rotorflight Custom Defaults')),
    ).toBe(true);
    expect(dfu.leftDfu).toBe(true);
    // Restore committed, nothing rejected, so the gate's green path completed.
    expect(result.stdout).toContain('restore committed: 0 rejected');
    expect(result.stdout).toContain('arming re-enabled and saved');
  });

  it('refuses to restore onto a different helicopter than the recovery named', async () => {
    const { options } = await recoverFixtures();
    const dfu = new MockDfuTransport();
    const result = await runCli(['recover'], {
      ...options,
      // The board that comes back after the flash answers with a DIFFERENT
      // uid — somebody plugged in the wrong helicopter.
      fc: { ...S2_ULTRA, uid: 'aaaa0123beef4567deadd00d' },
      answers: ['yes', 'yes'],
      dfu: async () => dfu,
    });
    // The flash itself is complete and correct; only the settings are held.
    expect(result.code, everything(result)).toBe(EXIT.ok);
    expect(dfu.flashed).toHaveLength(1);
    expect(result.stdout).toContain('settings NOT restored');
  });
});
