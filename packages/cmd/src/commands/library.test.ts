// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup library` end to end: real argument parsing, real registry file,
 * real byte store under a temp home — no serial link at all, because the
 * library never touches a device.
 *
 * The exits are the point. An import heliup cannot classify with nobody to
 * ask is EXIT 3 — a refusal, nothing indexed — and a class the bytes
 * positively contradict is the same, however the class arrived (`--class` is
 * data entry, and data the bytes disprove is refused like any typed answer).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXIT, removeHome, runCli, tempHome } from '../testing/harness.js';

let home: string;

beforeEach(async () => {
  home = await tempHome();
});

afterEach(async () => {
  await removeHome(home);
});

// ---- image builders (the official AM32 two-segment shape) ----

function ela(upper: number): string {
  const body = [0x02, 0x00, 0x00, 0x04, (upper >> 8) & 0xff, upper & 0xff];
  const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
  return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

function rec(addr: number, data: readonly number[]): string {
  const body = [data.length, (addr >> 8) & 0xff, addr & 0xff, 0, ...data];
  const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
  return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

function am32Hex(name = 'GOOSKY_3S_F421'): string {
  const block = new Uint8Array(32);
  for (let i = 0; i < name.length; i++) block[i] = name.charCodeAt(i);
  return [
    ela(0x0800),
    rec(0x1000, [0x00, 0x80, 0x00, 0x20, 0x01, 0x29, 0x00, 0x08]),
    rec(0x7be0, [...block.subarray(0, 16)]),
    rec(0x7bf0, [...block.subarray(16)]),
    ':00000001FF',
  ].join('\n');
}

describe('heliup library list', () => {
  it('shows the manifest view even on a home that has imported nothing', async () => {
    const result = await runCli(['library', 'list'], { home });
    expect(result.code).toBe(EXIT.ok);
    // The shipped manifest pins real artifacts; the view lists them as entries.
    expect(result.stdout).toContain('rotorflight/');
    expect(result.stdout).toContain('manifest');
  });
});

describe('heliup library import', () => {
  it('classifies an AM32 image off its own name block and indexes it', async () => {
    const file = join(home, 'AM32_GOOSKY_3S_F421_2.20.hex');
    await writeFile(file, am32Hex());
    const result = await runCli(['library', 'import', file], { home });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('am32/GOOSKY_3S_F421');
    expect(result.stdout).toContain('2.20');
    // The bytes landed in the content-addressed object store.
    expect((await readdir(join(home, 'objects'))).length).toBe(1);

    // A second import of the same bytes is the same entry observed twice.
    const again = await runCli(['library', 'import', file], { home });
    expect(again.code).toBe(EXIT.ok);
    expect(again.stdout).toContain('Already in the library');
    expect((await readdir(join(home, 'objects'))).length).toBe(1);
  });

  it('REFUSES an ambiguous image with nobody to ask — exit 3, nothing indexed', async () => {
    const file = join(home, 'mystery.bin');
    await writeFile(file, Buffer.alloc(64));
    const result = await runCli(['library', 'import', file], { home });
    expect(result.code).toBe(EXIT.refused);
    expect(result.stderr).toContain('Nothing was written.');
    // No objects directory was ever created: the refusal came before the store.
    await expect(readdir(join(home, 'objects'))).rejects.toThrow();
  });

  it('takes the class from a terminal answer when the bytes do not decide', async () => {
    const file = join(home, 'BFPV Nano 2G4RX 4.1.0.bin');
    await writeFile(file, Buffer.from([0xe9, 1, 2, 3]));
    const result = await runCli(['library', 'import', file], {
      home,
      answers: ['elrs/BFPV_Nano_2G4RX'],
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('elrs/BFPV_Nano_2G4RX');
    expect(result.stdout).toContain('4.1.0');
  });

  it('takes --class as the answer, but refuses one the bytes contradict', async () => {
    const file = join(home, 'junk.bin');
    await writeFile(file, Buffer.alloc(64));
    const accepted = await runCli(
      ['library', 'import', file, '--class', 'elrs/SOME_RX'],
      { home },
    );
    expect(accepted.code).toBe(EXIT.ok);

    const file2 = join(home, 'junk2.bin');
    await writeFile(file2, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const refused = await runCli(
      ['library', 'import', file2, '--class', 'rotorflight/STM32F405'],
      { home },
    );
    // "FC image" with no plausible vector table: a positive contradiction.
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toContain('vector table');
  });

  it('rejects a malformed --class loudly rather than guessing at it', async () => {
    const file = join(home, 'a.bin');
    await writeFile(file, Buffer.from([0xe9]));
    const result = await runCli(['library', 'import', file, '--class', 'esc'], { home });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('component/targetKey');
  });
});
