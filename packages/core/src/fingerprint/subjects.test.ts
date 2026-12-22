// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  FC_CONFIG_COVERS,
  escApplicationFingerprint,
  fingerprintEscSettings,
  fingerprintFcBuild,
  fingerprintLuaFile,
  fingerprintLuaSuite,
  fingerprintSettingsDump,
  normaliseSettingsDump,
} from './subjects.js';
import { compareFingerprints, describeFingerprint, shortFingerprint } from './types.js';
import { sha256Hex } from './sha256.js';

/**
 * A REALISTIC dump, not a toy string — normalisation is the contract, and the
 * only way to be wrong about it is to test it against something that does not
 * look like what a flight controller actually prints.
 *
 * Shaped after the Goosky S2 Ultra capture in `docs/m1-hardware-validation.md`:
 * a `# version` banner carrying the build date, time and git revision, the
 * batch envelope, section headings, blank separators, CRLF line endings, and a
 * closing `save`.
 */
const DUMP_451 = [
  '# version',
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a) MSP API: 12.8',
  '',
  '# start the command batch',
  'batch start',
  '',
  '# reset configuration to default settings',
  'defaults nosave',
  '',
  '# name: S2 Ultra',
  'board_name GOOSKY_F4MINI',
  'manufacturer_id GSKY',
  'mcu_id 001000aa1111222200040a01',
  '',
  '# master',
  'set gov_headspeed = 4400',
  'set rescue_mode = CLIMB',
  'set align_board_roll = 180',
  '',
  '# profile 0',
  'profile 0',
  'set gov_gain = 40',
  '',
  '# profile 1',
  'profile 1',
  'set gov_gain = 55',
  '',
  '# save configuration',
  'save',
].join('\r\n');

describe('normaliseSettingsDump', () => {
  it('keeps every command line, in order', () => {
    expect(normaliseSettingsDump(DUMP_451).split('\n')).toEqual([
      'defaults nosave',
      'board_name GOOSKY_F4MINI',
      'manufacturer_id GSKY',
      'mcu_id 001000aa1111222200040a01',
      'set gov_headspeed = 4400',
      'set rescue_mode = CLIMB',
      'set align_board_roll = 180',
      'profile 0',
      'set gov_gain = 40',
      'profile 1',
      'set gov_gain = 55',
    ]);
  });

  it('does not reorder: `profile 1` scopes every `set` that follows it', () => {
    // Two dumps with the same lines in a different order are DIFFERENT
    // configurations — the same `gov_gain` under a different profile.
    const swapped = DUMP_451.replace('profile 0', 'profile 1').replace(
      /profile 1\r\nset gov_gain = 55/,
      'profile 0\r\nset gov_gain = 55',
    );
    expect(normaliseSettingsDump(swapped)).not.toEqual(normaliseSettingsDump(DUMP_451));
  });
});

describe('fingerprintSettingsDump', () => {
  it('is stable across line endings, trailing whitespace and blank lines', async () => {
    const asLf = DUMP_451.replace(/\r\n/g, '\n');
    const padded = asLf
      .split('\n')
      .map((line) => `${line}   `)
      .join('\n\n');
    const [a, b, c] = await Promise.all([
      fingerprintSettingsDump(DUMP_451),
      fingerprintSettingsDump(asLf),
      fingerprintSettingsDump(padded),
    ]);
    expect(a!.hex).toEqual(b!.hex);
    expect(a!.hex).toEqual(c!.hex);
  });

  it('IGNORES the version banner — a rebuild that changed no setting is not a config change', async () => {
    // The whole reason comments are excluded. Same settings, firmware built
    // eight months later from a different revision.
    const rebuilt = DUMP_451.replace(
      '4.5.1 Jul 25 2025 / 06:36:57 (e69823a)',
      '4.6.0 Aug 06 2026 / 09:00:00 (abcdef1)',
    );
    expect((await fingerprintSettingsDump(rebuilt)).hex).toEqual(
      (await fingerprintSettingsDump(DUMP_451)).hex,
    );
  });

  it('ignores the batch/save envelope, so an import and a capture can match', async () => {
    // What a Configurator export of the same board looks like: no batch lines,
    // no trailing save, LF endings.
    const exported = DUMP_451.split('\r\n')
      .filter((line) => !/^(batch |save$)/.test(line))
      .join('\n');
    expect((await fingerprintSettingsDump(exported)).hex).toEqual(
      (await fingerprintSettingsDump(DUMP_451)).hex,
    );
  });

  it('CHANGES when a setting changes', async () => {
    const retuned = DUMP_451.replace('gov_headspeed = 4400', 'gov_headspeed = 5100');
    expect((await fingerprintSettingsDump(retuned)).hex).not.toEqual(
      (await fingerprintSettingsDump(DUMP_451)).hex,
    );
  });

  it('changes when identity changes — this is a per-board fingerprint', async () => {
    const other = DUMP_451.replace('001000aa1111222200040a01', '001000aa1111222200040a09');
    expect((await fingerprintSettingsDump(other)).hex).not.toEqual(
      (await fingerprintSettingsDump(DUMP_451)).hex,
    );
  });

  it('never claims to have read flash', async () => {
    const fingerprint = await fingerprintSettingsDump(DUMP_451);
    expect(fingerprint.evidence).toBe('reported');
    expect(fingerprint.covers).toBe(FC_CONFIG_COVERS);
    expect(describeFingerprint(fingerprint)).toContain('not an image of what is stored');
  });

  it('hashes the normalised text and nothing else', async () => {
    const fingerprint = await fingerprintSettingsDump(DUMP_451);
    const expected = await sha256Hex(new TextEncoder().encode(normaliseSettingsDump(DUMP_451)));
    expect(fingerprint.hex).toBe(expected);
    expect(fingerprint.inputBytes).toBe(normaliseSettingsDump(DUMP_451).length);
  });
});

describe('fingerprintFcBuild', () => {
  const release = {
    variant: 'RTFL',
    version: '4.6.0',
    apiVersion: '12.8',
    boardName: 'GOOSKY_F4MINI',
    targetName: 'STM32F405',
    buildDate: 'Aug 06 2026',
    buildTime: '09:00:00',
    gitRevision: 'abcdef1',
  };

  it('separates a local build from the release it claims to be', async () => {
    // The scenario this exists for: same version string, different tree.
    const fork = { ...release, gitRevision: '0badc0d' };
    expect((await fingerprintFcBuild(fork)).hex).not.toEqual(
      (await fingerprintFcBuild(release)).hex,
    );
  });

  it('distinguishes a firmware that answers no MSP_BUILD_INFO from one with no revision', async () => {
    const silent = { variant: 'RTFL', version: '4.6.0' };
    const blank = { ...silent, gitRevision: '' };
    expect((await fingerprintFcBuild(silent)).hex).not.toEqual(
      (await fingerprintFcBuild({ ...silent, apiVersion: '12.8' })).hex,
    );
    // An empty revision and an absent one hash the same, which is honest: the
    // firmware reported nothing either way.
    expect((await fingerprintFcBuild(blank)).hex).toEqual((await fingerprintFcBuild(silent)).hex);
  });

  it('is metadata, and says so', async () => {
    const fingerprint = await fingerprintFcBuild(release);
    expect(fingerprint.evidence).toBe('derived');
    expect(describeFingerprint(fingerprint)).toContain('contains nothing that was read out of it');
  });
});

describe('the ESC fingerprints', () => {
  const page = new Uint8Array(48).fill(0x11);

  it('names the settings page and its address', async () => {
    const fingerprint = await fingerprintEscSettings(page, 0x7c00);
    expect(fingerprint.evidence).toBe('read-back');
    expect(fingerprint.covers).toContain('0x7c00');
    expect(fingerprint.hex).toEqual(await sha256Hex(page));
  });

  it('changes when one settings byte changes — a reversed motor is not cosmetic', async () => {
    const reversed = page.slice();
    reversed[0x0d] = 0x01;
    expect((await fingerprintEscSettings(reversed, 0x7c00)).hex).not.toEqual(
      (await fingerprintEscSettings(page, 0x7c00)).hex,
    );
  });

  it('hashes the view, not the buffer behind it', async () => {
    // Every 4-way read hands back a subarray of a scratch buffer.
    const scratch = new Uint8Array(1024).fill(0x99);
    scratch.set(page, 256);
    const view = scratch.subarray(256, 256 + page.length);
    expect((await fingerprintEscSettings(view)).hex).toEqual(
      (await fingerprintEscSettings(page)).hex,
    );
  });

  it('wraps the application read-back without rehashing it', () => {
    const fingerprint = escApplicationFingerprint({
      sha256: 'ABCDEF',
      bytes: 27392,
      startAddress: 0x1000,
    });
    expect(fingerprint.hex).toBe('abcdef');
    expect(fingerprint.evidence).toBe('read-back');
    expect(fingerprint.covers).toContain('27392 bytes');
    expect(fingerprint.covers).toContain('0x1000');
  });
});

describe('the Lua fingerprints', () => {
  const file = async (path: string, body: string) =>
    ({ path, fingerprint: await fingerprintLuaFile(path, new TextEncoder().encode(body)) });

  it('rolls a card up into one value that is order-independent', async () => {
    const a = await file('SCRIPTS/RF2/rf2.lua', 'local luaVersion = "2.3.0"');
    const b = await file('SCRIPTS/TOOLS/rf2.lua', 'return 1');
    expect((await fingerprintLuaSuite([a, b])).hex).toEqual(
      (await fingerprintLuaSuite([b, a])).hex,
    );
  });

  it('ignores path case, because FAT does', async () => {
    const lower = await file('SCRIPTS/RF2/rf2.lua', 'x');
    const upper = { path: 'SCRIPTS/RF2/RF2.LUA', fingerprint: lower.fingerprint };
    expect((await fingerprintLuaSuite([upper])).hex).toEqual(
      (await fingerprintLuaSuite([lower])).hex,
    );
  });

  it('changes when one file changes', async () => {
    const before = await file('SCRIPTS/RF2/rf2.lua', 'local luaVersion = "2.2.1"');
    const after = await file('SCRIPTS/RF2/rf2.lua', 'local luaVersion = "2.3.0"');
    expect((await fingerprintLuaSuite([after])).hex).not.toEqual(
      (await fingerprintLuaSuite([before])).hex,
    );
  });
});

describe('comparison is not a verdict', () => {
  it('says same / differs and nothing more', async () => {
    const a = await fingerprintSettingsDump(DUMP_451);
    const b = await fingerprintSettingsDump(DUMP_451.replace('4400', '5100'));
    expect(compareFingerprints(a, a)).toBe('same');
    expect(compareFingerprints(a, b)).toBe('differs');
  });

  it('refuses to compare fingerprints of different things', async () => {
    const config = await fingerprintSettingsDump(DUMP_451);
    const build = await fingerprintFcBuild({ variant: 'RTFL', version: '4.5.1' });
    expect(compareFingerprints(config, build)).toBe('incomparable');
    expect(compareFingerprints(config, undefined)).toBe('incomparable');
  });

  it('refuses a comparison across a normalisation change', async () => {
    // `covers` is the contract, so a fingerprint taken under different rules is
    // incomparable rather than silently "differs" on every aircraft.
    const a = await fingerprintSettingsDump(DUMP_451);
    const older = { ...a, covers: 'the FC dump, verbatim' };
    expect(compareFingerprints(a, older)).toBe('incomparable');
  });

  it('abbreviates to twelve, the same length LocalBuildRecord uses', async () => {
    const a = await fingerprintSettingsDump(DUMP_451);
    expect(shortFingerprint(a)).toHaveLength(12);
    expect(a.hex.startsWith(shortFingerprint(a))).toBe(true);
  });
});
