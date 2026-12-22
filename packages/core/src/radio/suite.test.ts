// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from './mockVolume.js';
import { inspectLuaSuite, isSuitePath, parseSuiteManifest } from './suite.js';
import { digestOf } from './volume.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The real opening of SCRIPTS/RF2/rf2.lua from rotorflight-lua-scripts-2.3.0.zip. */
const rf2Lua = (version: string): string =>
  `rf2 = {\n    luaVersion = "${version}",\n    baseDir = "/SCRIPTS/RF2/",\n}\n`;

/** The shape bin/build.sh emits: absolute paths, four spaces, trailing comma. */
const scriptsLua = (paths: readonly string[]): string =>
  ['local scripts = {', ...paths.map((path) => `    "/${path}",`), '}', 'return scripts[...]'].join(
    '\n',
  );

const SUITE_LUA_FILES = [
  'SCRIPTS/FUNCTIONS/rf2bg.lua',
  'SCRIPTS/RF2/COMPILE/compile.lua',
  'SCRIPTS/RF2/COMPILE/scripts.lua',
  'SCRIPTS/RF2/COMPILE/scripts_compiled.lua',
  'SCRIPTS/RF2/PAGES/pids.lua',
  'SCRIPTS/RF2/rf2.lua',
  'SCRIPTS/TOOLS/rf2.lua',
  'WIDGETS/RfTool/main.lua',
];

/**
 * A TX15 card carrying a hand-installed Lua suite, plus the stock EdgeTX
 * contents that make the deletion question real: FlightsHistory and
 * locator_by_rssi in SCRIPTS/TOOLS, setGyro.lua in SCRIPTS/FUNCTIONS, and a
 * stock widget — all present on the real c480x320.zip before a pilot adds
 * anything of their own.
 */
function suiteCard(
  version = '2.3.0',
  extra: Record<string, string> = {},
): FatSdVolume {
  return FatSdVolume.from({
    'edgetx.sdcard.version': '2.12.1\n',
    'RADIO/radio.yml': 'semver: 2.11.5\r\nboard: tx15\r\n',
    'MODELS/models.yml': '- name: Goosky S2 Ultra',

    // stock EdgeTX, in the very directories the suite writes into
    'SCRIPTS/TOOLS/readme.txt': 'tools go here',
    'SCRIPTS/TOOLS/FlightsHistory/main.lua': 'return {}',
    'SCRIPTS/TOOLS/locator_by_rssi/main.lua': 'return {}',
    'SCRIPTS/FUNCTIONS/setGyro.lua': 'return {}',
    'SCRIPTS/FUNCTIONS/readme.txt': 'functions go here',
    'WIDGETS/BattCheck/main.lua': 'return {}',
    'WIDGETS/SoarETX/main.lua': 'return {}',

    // the suite
    'SCRIPTS/RF2/rf2.lua': rf2Lua(version),
    'SCRIPTS/RF2/PAGES/pids.lua': 'return { title = "PIDs" }',
    'SCRIPTS/RF2/COMPILE/compile.lua': 'return compile',
    'SCRIPTS/RF2/COMPILE/scripts.lua': scriptsLua(SUITE_LUA_FILES),
    'SCRIPTS/RF2/COMPILE/scripts_compiled.lua': 'return true\n',
    'SCRIPTS/RF2/SOUNDS/gov.wav': 'RIFF....',
    'SCRIPTS/TOOLS/rf2.lua': 'local toolName = "TNS|Rotorflight 2|TNE"\n',
    'SCRIPTS/FUNCTIONS/rf2bg.lua': 'return { run = run }\n',
    'WIDGETS/RfTool/main.lua': 'return {}',
    ...extra,
  });
}

describe('isSuitePath', () => {
  it('accepts the suite tree and its two named files, and nothing else', () => {
    expect(isSuitePath('SCRIPTS/RF2/rf2.lua')).toBe(true);
    expect(isSuitePath('WIDGETS/RfTool/main.lua')).toBe(true);
    expect(isSuitePath('SCRIPTS/TOOLS/rf2.lua')).toBe(true);
    expect(isSuitePath('SCRIPTS/FUNCTIONS/rf2bg.lua')).toBe(true);

    // The neighbours. Every one of these is on a stock card.
    expect(isSuitePath('SCRIPTS/TOOLS/readme.txt')).toBe(false);
    expect(isSuitePath('SCRIPTS/TOOLS/FlightsHistory/main.lua')).toBe(false);
    expect(isSuitePath('SCRIPTS/FUNCTIONS/setGyro.lua')).toBe(false);
    expect(isSuitePath('WIDGETS/SoarETX/main.lua')).toBe(false);
    expect(isSuitePath('MODELS/models.yml')).toBe(false);
    expect(isSuitePath('LOGS/2026-08-04.csv')).toBe(false);
  });
});

describe('parseSuiteManifest', () => {
  it('reads the entries and ignores the wrapper', () => {
    const parsed = parseSuiteManifest(scriptsLua(SUITE_LUA_FILES));
    expect(parsed.paths).toEqual(SUITE_LUA_FILES);
    expect(parsed.rejected).toEqual([]);
  });

  it('drops entries that point outside the suite', () => {
    // scripts.lua is a plain text file on the pilot's own card, and heliup
    // uses it to decide what may be DELETED. An entry naming MODELS/ must buy
    // no rights over MODELS/ — otherwise a corrupted or edited manifest is a
    // way to make heliup wipe a model.
    const parsed = parseSuiteManifest(
      scriptsLua(['SCRIPTS/RF2/rf2.lua', 'MODELS/models.yml', 'SCRIPTS/TOOLS/FlightsHistory/main.lua']),
    );
    expect(parsed.paths).toEqual(['SCRIPTS/RF2/rf2.lua']);
    expect(parsed.rejected).toEqual(['/MODELS/models.yml', '/SCRIPTS/TOOLS/FlightsHistory/main.lua']);
  });

  it('drops an entry that tries to climb out of the volume', () => {
    const parsed = parseSuiteManifest('    "/SCRIPTS/RF2/../../MODELS/x.yml",');
    expect(parsed.paths).toEqual([]);
    expect(parsed.rejected).toHaveLength(1);
  });
});

describe('inspectLuaSuite: which version is installed', () => {
  it('reads luaVersion out of rf2.lua', async () => {
    const installed = await inspectLuaSuite(suiteCard('2.3.0'));
    expect(installed.present).toBe(true);
    expect(installed.version).toMatchObject({ status: 'read', value: '2.3.0' });
    expect(installed.marker).toMatchObject({
      status: 'read',
      value: { raw: '2.3.0', path: 'SCRIPTS/RF2/rf2.lua' },
    });
  });

  it('reads LUA_VERSION out of ui.lua for a 2.0–2.2.0 install', async () => {
    const card = FatSdVolume.from({
      'SCRIPTS/RF2/ui.lua': 'local LUA_VERSION = "2.2.0"\n\nlocal uiStatus =\n',
      'SCRIPTS/RF2/PAGES/pids.lua': 'return {}',
    });
    const installed = await inspectLuaSuite(card);
    expect(installed.version).toMatchObject({ status: 'read', value: '2.2.0' });
  });

  it('prefers rf2.lua when an orphaned ui.lua is still on the card', async () => {
    // ui.lua was removed in release/2.2.1 and unzipping a release over an
    // older install does not delete files, so this card is what a pilot who
    // upgraded 2.2.0 -> 2.3.0 by hand actually has. Reading ui.lua first
    // would report 2.2.0 and heliup would offer to re-install a version
    // already on the card.
    const card = suiteCard('2.3.0', {
      'SCRIPTS/RF2/ui.lua': 'local LUA_VERSION = "2.2.0"\n',
    });
    const installed = await inspectLuaSuite(card);
    expect(installed.version).toMatchObject({ status: 'read', value: '2.3.0' });
    expect(installed.staleMarkers).toEqual([{ raw: '2.2.0', path: 'SCRIPTS/RF2/ui.lua' }]);
  });

  it("calls 2.0.0's marker unreadable rather than treating it as a version", async () => {
    // release/2.0.0, 2.0.0-RC1 and 2.0.0-RC2 all ship
    // LUA_VERSION = "2.0 - 240229". tryParseVersion rejects it, and it must
    // stay rejected: `satisfies` returns false for anything it cannot parse,
    // so letting this through would render a perfectly ordinary install as
    // "out of date" and invite a sync off a reading heliup never understood.
    const card = FatSdVolume.from({
      'SCRIPTS/RF2/ui.lua': 'local LUA_VERSION = "2.0 - 240229"\n',
    });
    const installed = await inspectLuaSuite(card);
    expect(installed.marker).toMatchObject({ status: 'read', value: { raw: '2.0 - 240229' } });
    expect(installed.version.status).toBe('unreadable');
    expect(installed.version.status === 'unreadable' && installed.version.detail).toMatch(
      /is not a version/,
    );
  });

  it('says absent when there is no marker and unreadable when it could not look', async () => {
    // A Rotorflight 1.x card has no marker anywhere: release/1.0.1 shipped
    // SCRIPTS/RF/ and SCRIPTS/TOOLS/rf.lua and nothing versioned.
    const legacy = FatSdVolume.from({
      'SCRIPTS/RF/pages.lua': 'return {}',
      'SCRIPTS/TOOLS/rf.lua': 'return {}',
    });
    const legacyInstalled = await inspectLuaSuite(legacy);
    expect(legacyInstalled.version.status).toBe('absent');
    expect(legacyInstalled.legacySuitePresent).toBe(true);
    expect(legacyInstalled.present).toBe(false);

    const flaky = suiteCard();
    flaky.failNext('SCRIPTS/RF2/rf2.lua', 'CRC error');
    const flakyInstalled = await inspectLuaSuite(flaky);
    // "I could not read the file that holds the version" is not "there is no
    // version here": one is a broken card, the other is an old install.
    expect(flakyInstalled.version.status).not.toBe('read');
    expect(flakyInstalled.unreadable.some((entry) => entry.detail.includes('CRC error'))).toBe(true);
  });
});

describe('inspectLuaSuite: who owns what', () => {
  it("takes ownership from the suite's own manifest", async () => {
    const installed = await inspectLuaSuite(suiteCard());
    const byPath = new Map(installed.files.map((file) => [file.path, file]));
    expect(byPath.get('SCRIPTS/RF2/rf2.lua')?.ownership).toBe('suite-manifest');
    expect(byPath.get('SCRIPTS/TOOLS/rf2.lua')?.ownership).toBe('suite-manifest');
    expect(byPath.get('WIDGETS/RfTool/main.lua')?.ownership).toBe('suite-manifest');
  });

  it('never looks at, let alone owns, anything outside the footprint', async () => {
    const volume = suiteCard();
    const installed = await inspectLuaSuite(volume);
    const paths = installed.files.map((file) => file.path);
    // The stock EdgeTX files in the shared directories are not in the result
    // at all — heliup did not merely decline to own them, it never walked
    // them, so it cannot ever produce a plan entry for one.
    expect(paths).not.toContain('SCRIPTS/TOOLS/readme.txt');
    expect(paths).not.toContain('SCRIPTS/TOOLS/FlightsHistory/main.lua');
    expect(paths).not.toContain('SCRIPTS/FUNCTIONS/setGyro.lua');
    expect(paths).not.toContain('WIDGETS/SoarETX/main.lua');
    expect(paths).not.toContain('MODELS/models.yml');
    // And the inspection is genuinely read-only.
    expect(volume.writtenPaths()).toEqual([]);
    expect(volume.removedPaths()).toEqual([]);
  });

  it('refuses to own a .wav the manifest does not list', async () => {
    // scripts.lua lists only .lua files — 139 of them in 2.3.0, none of the
    // 47 .wav files or rf2.png. Without a heliup receipt there is no evidence
    // for those, so they stay. A stale sound file is a few kilobytes; the
    // rule that would remove it is the same rule that removes a pilot's own
    // additions to the suite's SOUNDS directory.
    const installed = await inspectLuaSuite(suiteCard());
    const wav = installed.files.find((file) => file.path === 'SCRIPTS/RF2/SOUNDS/gov.wav');
    expect(wav?.ownership).toBe('none');
  });

  it('trusts its own receipt, and stops trusting it when the bytes change', async () => {
    const body = 'return { title = "PIDs" }';
    const card = suiteCard('2.3.0', {
      'HELIUP/lua-suite.json': JSON.stringify({
        schemaVersion: 1,
        version: '2.3.0',
        installedAt: '2026-08-01T00:00:00.000Z',
        files: [
          { path: 'SCRIPTS/RF2/PAGES/pids.lua', bytes: body.length, digest: digestOf(utf8(body)) },
          { path: 'SCRIPTS/RF2/SOUNDS/gov.wav', bytes: 8, digest: 'deadbeef' },
        ],
      }),
    });
    const installed = await inspectLuaSuite(card);
    const byPath = new Map(installed.files.map((file) => [file.path, file]));
    expect(byPath.get('SCRIPTS/RF2/PAGES/pids.lua')?.ownership).toBe('heliup-receipt');
    // heliup wrote the .wav, but what is there now is not what it wrote.
    // Somebody has been in here, and heliup must not delete their work.
    expect(byPath.get('SCRIPTS/RF2/SOUNDS/gov.wav')?.ownership).toBe('heliup-receipt-modified');
  });

  it('ignores a receipt entry that points outside the footprint', async () => {
    // Same reasoning as the suite manifest: the receipt is a file on the
    // pilot's card, so it is input, not gospel.
    const card = suiteCard('2.3.0', {
      'HELIUP/lua-suite.json': JSON.stringify({
        schemaVersion: 1,
        version: '2.3.0',
        installedAt: '2026-08-01T00:00:00.000Z',
        files: [{ path: 'MODELS/models.yml', bytes: 1, digest: 'x' }],
      }),
    });
    const installed = await inspectLuaSuite(card);
    expect(installed.files.map((file) => file.path)).not.toContain('MODELS/models.yml');
  });

  it('refuses a receipt outright rather than half-understanding it', async () => {
    const card = suiteCard('2.3.0', { 'HELIUP/lua-suite.json': '{"schemaVersion":1}' });
    const installed = await inspectLuaSuite(card);
    expect(installed.receipt.status).toBe('unreadable');
    // Falling back to "no receipt" is the safe reading: heliup then has only
    // the suite manifest, which grants strictly less.
    expect(installed.files.every((file) => file.ownership !== 'heliup-receipt')).toBe(true);
  });

  it('lets bytecode inherit from the script it was compiled from', async () => {
    const card = suiteCard('2.3.0', {
      'SCRIPTS/RF2/rf2.luac': '\x1bLuaQ...',
      'SCRIPTS/RF2/mytweak.lua': '-- the pilot',
      'SCRIPTS/RF2/mytweak.luac': '\x1bLuaQ...',
    });
    const installed = await inspectLuaSuite(card);
    const byPath = new Map(installed.files.map((file) => [file.path, file]));
    // rf2.lua is in the suite manifest, so the radio compiled rf2.luac from
    // something the suite owns.
    expect(byPath.get('SCRIPTS/RF2/rf2.luac')?.ownership).toBe('derived-bytecode');
    // The pilot's own script and its bytecode are not the suite's to touch,
    // even though they sit inside the suite's directory.
    expect(byPath.get('SCRIPTS/RF2/mytweak.lua')?.ownership).toBe('none');
    expect(byPath.get('SCRIPTS/RF2/mytweak.luac')?.ownership).toBe('none');
  });

  it('says which roots it inspected, so nobody reads silence as emptiness', async () => {
    const installed = await inspectLuaSuite(suiteCard());
    expect(installed.inspectedRoots).toEqual([
      'SCRIPTS/RF2',
      'WIDGETS/RfTool',
      'WIDGETS/RfStats',
      'SCRIPTS/TOOLS/rf2.lua',
      'SCRIPTS/FUNCTIONS/rf2bg.lua',
    ]);
  });

  it('records an unreadable directory instead of reporting it empty', async () => {
    const volume = suiteCard();
    volume.failNext('SCRIPTS/RF2/PAGES', 'directory read failed');
    const installed = await inspectLuaSuite(volume);
    expect(installed.unreadable.some((entry) => entry.path === 'SCRIPTS/RF2/PAGES')).toBe(true);
    // The consequence that matters: nothing in that directory can be planned
    // for deletion, because heliup does not know what is in it.
    expect(installed.files.map((file) => file.path)).not.toContain('SCRIPTS/RF2/PAGES/pids.lua');
  });
});
