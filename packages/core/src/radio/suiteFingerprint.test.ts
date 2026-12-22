// SPDX-License-Identifier: GPL-3.0-only

/**
 * A REAL IDENTITY FOR A CARD'S LUA SUITE.
 *
 * The suite is the one managed thing whose only version is a string constant
 * committed by hand in a script — which upstream has shipped WRONG
 * (release/2.2.0-RC4 carried "2.2.0-RC3") and which says nothing whatever about
 * the file contents. The moment a pilot edits a script, that file's source of
 * truth is the card and there is no version left to compare it against.
 *
 * The card here is the one `suite.test.ts` uses: a hand-installed suite among
 * the stock EdgeTX files that share its directories, because a fixture with
 * only suite files in it cannot show the footprint being respected.
 */

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from './mockVolume.js';
import { fingerprintLuaSuiteArtifact, inspectLuaSuite } from './suite.js';
import { fingerprintLuaFile } from '../fingerprint/index.js';
import { foldPath } from './layout.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const rf2Lua = (version: string): string =>
  `rf2 = {\n    luaVersion = "${version}",\n    baseDir = "/SCRIPTS/RF2/",\n}\n`;

const scriptsLua = (paths: readonly string[]): string =>
  ['local scripts = {', ...paths.map((path) => `    "/${path}",`), '}', 'return scripts[...]'].join(
    '\n',
  );

const SUITE_FILES = [
  'SCRIPTS/FUNCTIONS/rf2bg.lua',
  'SCRIPTS/RF2/COMPILE/scripts.lua',
  'SCRIPTS/RF2/PAGES/pids.lua',
  'SCRIPTS/RF2/rf2.lua',
  'SCRIPTS/TOOLS/rf2.lua',
];

function card(version = '2.3.0', extra: Record<string, string> = {}): FatSdVolume {
  return FatSdVolume.from({
    // Stock EdgeTX, in the very directories the suite writes into.
    'SCRIPTS/TOOLS/FlightsHistory/main.lua': 'return {}',
    'SCRIPTS/FUNCTIONS/setGyro.lua': 'return {}',
    'MODELS/models.yml': '- name: Goosky S2 Ultra',

    'SCRIPTS/RF2/rf2.lua': rf2Lua(version),
    'SCRIPTS/RF2/PAGES/pids.lua': 'return { title = "PIDs" }',
    'SCRIPTS/RF2/COMPILE/scripts.lua': scriptsLua(SUITE_FILES),
    'SCRIPTS/TOOLS/rf2.lua': 'local toolName = "TNS|Rotorflight 2|TNE"\n',
    'SCRIPTS/FUNCTIONS/rf2bg.lua': 'return { run = run }\n',
    ...extra,
  });
}

describe('inspectLuaSuite fingerprints', () => {
  it('fingerprints every file it read, without reading it twice', async () => {
    const installed = await inspectLuaSuite(card());
    expect(installed.files.length).toBeGreaterThan(0);
    expect(installed.files.every((file) => file.fingerprint !== undefined)).toBe(true);
    const rf2 = installed.files.find((file) => file.path === 'SCRIPTS/RF2/rf2.lua')!;
    expect(rf2.fingerprint!.hex).toBe(
      (await fingerprintLuaFile(rf2.path, utf8(rf2Lua('2.3.0')))).hex,
    );
    // MD5 stays where it was: it is compared against heliup's own receipt
    // inside one sync, where both sides move together. The fingerprint is the
    // value that leaves the sync.
    expect(rf2.digest).not.toBe(rf2.fingerprint!.hex);
  });

  it('covers only the suite footprint — the pilot’s own files are not in it', async () => {
    // The card carries stock EdgeTX tools in the same directories. They are
    // outside the footprint, so heliup never read them and must not claim to
    // have fingerprinted them.
    const installed = await inspectLuaSuite(card());
    const paths = installed.files.map((file) => file.path);
    expect(paths).not.toContain('SCRIPTS/TOOLS/FlightsHistory/main.lua');
    expect(paths).not.toContain('MODELS/models.yml');
  });

  it('gives two identical cards the same suite fingerprint', async () => {
    const a = await inspectLuaSuite(card());
    const b = await inspectLuaSuite(card());
    expect(a.fingerprint!.hex).toBe(b.fingerprint!.hex);
  });

  it('CHANGES when one script is edited, with the version marker untouched', async () => {
    // The whole case. Both cards say 2.3.0; one of them is not 2.3.0 any more,
    // and no version string anywhere on either card can tell you which.
    const stock = await inspectLuaSuite(card());
    const edited = await inspectLuaSuite(
      card('2.3.0', { 'SCRIPTS/RF2/PAGES/pids.lua': 'return { title = "MY PIDs" }' }),
    );
    expect(edited.version).toEqual(stock.version);
    expect(edited.fingerprint!.hex).not.toBe(stock.fingerprint!.hex);
    // And the per-file fingerprints say WHICH file, which the suite-level one
    // deliberately does not.
    const changed = edited.files.filter(
      (file) =>
        stock.files.find((other) => other.path === file.path)?.fingerprint?.hex !==
        file.fingerprint?.hex,
    );
    expect(changed.map((file) => file.path)).toEqual(['SCRIPTS/RF2/PAGES/pids.lua']);
  });

  it('has no fingerprint at all for a card with no suite on it', async () => {
    // Hashing the empty list would give every bare card the same value, which
    // reads as agreement rather than as absence.
    const bare = await inspectLuaSuite(FatSdVolume.from({ 'MODELS/models.yml': 'x' }));
    expect(bare.present).toBe(false);
    expect(bare.fingerprint).toBeUndefined();
  });
});

describe('fingerprintLuaSuiteArtifact', () => {
  it('matches the card once the same files are on it', async () => {
    // What it is for: hash a card after a sync and it equals the release's, or
    // the sync did not fully land.
    const files = [
      { path: 'SCRIPTS/RF2/rf2.lua', data: utf8(rf2Lua('2.3.0')) },
      { path: 'SCRIPTS/RF2/PAGES/pids.lua', data: utf8('return { title = "PIDs" }') },
      { path: 'SCRIPTS/RF2/COMPILE/scripts.lua', data: utf8(scriptsLua(SUITE_FILES)) },
      { path: 'SCRIPTS/TOOLS/rf2.lua', data: utf8('local toolName = "TNS|Rotorflight 2|TNE"\n') },
      { path: 'SCRIPTS/FUNCTIONS/rf2bg.lua', data: utf8('return { run = run }\n') },
    ];
    const artifact = await fingerprintLuaSuiteArtifact({ version: '2.3.0', files });
    const installed = await inspectLuaSuite(card());
    expect(installed.fingerprint!.hex).toBe(artifact.suite.hex);

    // Per path, so a caller can say WHICH file differs from the release.
    for (const file of installed.files) {
      expect(artifact.files.get(foldPath(file.path))!.hex).toBe(file.fingerprint!.hex);
    }
  });

  it('differs from a card that has an extra suite file on it', async () => {
    const artifact = await fingerprintLuaSuiteArtifact({
      version: '2.3.0',
      files: [{ path: 'SCRIPTS/RF2/rf2.lua', data: utf8(rf2Lua('2.3.0')) }],
    });
    const installed = await inspectLuaSuite(card());
    expect(installed.fingerprint!.hex).not.toBe(artifact.suite.hex);
  });
});
