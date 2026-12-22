// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from './mockVolume.js';
import { inspectLuaSuite } from './suite.js';
import { parseInstallReceipt, readInstallReceipt } from './receipt.js';
import {
  LuaSyncBackupError,
  LuaSyncPlanError,
  LuaSyncRefusedError,
  applyLuaSync,
  describeLuaSyncPlan,
  luaSyncHasChanges,
  planLuaSync,
  type LuaSyncBackup,
  type LuaSyncPlan,
} from './sync.js';
import type { LuaSuiteArtifact, Ownership } from './types.js';
import type { LuaSuiteInstallation } from './suite.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const str = (data: Uint8Array): string => new TextDecoder().decode(data);

/** The real opening of SCRIPTS/RF2/rf2.lua from rotorflight-lua-scripts-2.3.0.zip. */
const rf2Lua = (version: string): string =>
  `rf2 = {\n    luaVersion = "${version}",\n    baseDir = "/SCRIPTS/RF2/",\n}\n`;

const scriptsLua = (paths: readonly string[]): string =>
  ['local scripts = {', ...paths.map((path) => `    "/${path}",`), '}', 'return scripts[...]'].join(
    '\n',
  );

/**
 * The 2.3.0 release, reduced to the shape that matters: files in the suite's
 * own tree, the two files it drops into shared directories, and a widget.
 * `scripts_compiled.lua` ships as `return false` — the radio rewrites it to
 * `return true` once it has compiled everything.
 */
function artifact(version = '2.3.0', overrides: Record<string, string> = {}): LuaSuiteArtifact {
  const lua = [
    'SCRIPTS/FUNCTIONS/rf2bg.lua',
    'SCRIPTS/RF2/COMPILE/compile.lua',
    'SCRIPTS/RF2/COMPILE/scripts.lua',
    'SCRIPTS/RF2/COMPILE/scripts_compiled.lua',
    'SCRIPTS/RF2/PAGES/pids.lua',
    'SCRIPTS/RF2/rf2.lua',
    'SCRIPTS/TOOLS/rf2.lua',
    'WIDGETS/RfTool/main.lua',
  ];
  const files: Record<string, string> = {
    'SCRIPTS/RF2/rf2.lua': rf2Lua(version),
    'SCRIPTS/RF2/PAGES/pids.lua': `return { title = "PIDs", v = "${version}" }`,
    'SCRIPTS/RF2/COMPILE/compile.lua': 'return compile',
    'SCRIPTS/RF2/COMPILE/scripts.lua': scriptsLua(lua),
    'SCRIPTS/RF2/COMPILE/scripts_compiled.lua': 'return false\n',
    'SCRIPTS/RF2/SOUNDS/gov.wav': 'RIFF-gov',
    'SCRIPTS/TOOLS/rf2.lua': 'local toolName = "TNS|Rotorflight 2|TNE"\n',
    'SCRIPTS/FUNCTIONS/rf2bg.lua': 'return { run = run }\n',
    'WIDGETS/RfTool/main.lua': `return { version = "${version}" }`,
    ...overrides,
  };
  return {
    version,
    files: Object.entries(files).map(([path, text]) => ({ path, data: utf8(text) })),
  };
}

/**
 * A TX15 card with the stock EdgeTX contents that make the deletion question
 * real, plus whatever the caller adds. Everything under SCRIPTS/TOOLS,
 * SCRIPTS/FUNCTIONS and WIDGETS other than the suite's own entries is on the
 * real c480x320.zip from edgetx-sdcard v2.12.1.
 */
const STOCK: Record<string, string> = {
  'edgetx.sdcard.version': '2.12.1\n',
  'RADIO/radio.yml': 'semver: 2.11.5\r\nboard: tx15\r\n',
  'MODELS/models.yml': '- name: Goosky S2 Ultra',
  'LOGS/2026-08-04.csv': 'time,rpm',
  'SOUNDS/en/system/tada.wav': 'RIFF',
  'SCRIPTS/TOOLS/readme.txt': 'tools go here',
  'SCRIPTS/TOOLS/FlightsHistory/main.lua': 'return {}',
  'SCRIPTS/TOOLS/locator_by_rssi/main.lua': 'return {}',
  'SCRIPTS/FUNCTIONS/setGyro.lua': 'return {}',
  'SCRIPTS/FUNCTIONS/readme.txt': 'functions go here',
  'WIDGETS/BattCheck/main.lua': 'return {}',
  'WIDGETS/SoarETX/main.lua': 'return {}',
};

/** A card carrying a hand-unzipped suite of the given version. */
function cardWithSuite(version: string, overrides: Record<string, string> = {}): FatSdVolume {
  const installed = artifact(version);
  const files: Record<string, string> = { ...STOCK };
  for (const file of installed.files) files[file.path] = str(file.data);
  // The radio has run and marked the suite compiled.
  files['SCRIPTS/RF2/COMPILE/scripts_compiled.lua'] = 'return true\n';
  return FatSdVolume.from({ ...files, ...overrides });
}

const STOCK_PATHS = Object.keys(STOCK);

// ---------------------------------------------------------------------------

describe('planLuaSync: what it refuses to plan at all', () => {
  it('refuses an artifact path outside the suite footprint', async () => {
    const installed = await inspectLuaSuite(new FatSdVolume());
    // A ZIP that unpacked wrong, or a tampered one. Either way heliup has no
    // business writing into a directory the suite does not own — SCRIPTS/TOOLS
    // is where every EdgeTX tool lives.
    for (const bad of ['MODELS/models.yml', 'SCRIPTS/TOOLS/other.lua', 'WIDGETS/SoarETX/main.lua']) {
      expect(() =>
        planLuaSync({ installed, target: artifact('2.3.0', { [bad]: 'x' }) }),
      ).toThrow(LuaSyncPlanError);
    }
  });

  it('refuses two artifact paths that differ only in case', async () => {
    const installed = await inspectLuaSuite(new FatSdVolume());
    // On FAT they are one file, so one would silently overwrite the other and
    // the plan would be a lie about what landed on the card.
    expect(() =>
      planLuaSync({
        installed,
        target: artifact('2.3.0', { 'SCRIPTS/RF2/Pages/PIDS.lua': 'x' }),
      }),
    ).toThrow(/same file on a FAT card/);
  });

  it('refuses an artifact with no version marker in it', async () => {
    const installed = await inspectLuaSuite(new FatSdVolume());
    const target: LuaSuiteArtifact = {
      version: '2.3.0',
      files: [{ path: 'SCRIPTS/RF2/PAGES/pids.lua', data: utf8('x') }],
    };
    // Installing it would leave a card heliup can never recognise again: the
    // next inspection reads `unknown` forever, and unknown can never be
    // compared against a baseline.
    expect(() => planLuaSync({ installed, target })).toThrow(/never recognise again/);
  });

  it('refuses an empty artifact', async () => {
    const installed = await inspectLuaSuite(new FatSdVolume());
    expect(() => planLuaSync({ installed, target: { version: '2.3.0', files: [] } })).toThrow(
      /empty/,
    );
  });
});

describe('planLuaSync: a fresh install', () => {
  it('adds every file and deletes nothing', async () => {
    const volume = FatSdVolume.from(STOCK);
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact() });

    expect(plan.currentVersion).toBeUndefined();
    expect(plan.counts.add).toBe(artifact().files.length);
    expect(plan.counts.delete).toBe(0);
    expect(plan.counts['delete-bytecode']).toBe(0);
    expect(luaSyncHasChanges(plan)).toBe(true);
    // Not one entry names a file that was already on the card.
    for (const path of STOCK_PATHS) {
      expect(plan.entries.map((entry) => entry.path)).not.toContain(path);
    }
  });
});

describe('planLuaSync: an upgrade', () => {
  it('adds, replaces, leaves identical files alone and deletes what the release dropped', async () => {
    const volume = cardWithSuite('2.2.1', {
      // A page that existed in 2.2.1 and is gone from 2.3.0. It is named by
      // the card's own COMPILE/scripts.lua, which is what makes it deletable.
      'SCRIPTS/RF2/PAGES/gone.lua': 'return {}',
      'SCRIPTS/RF2/COMPILE/scripts.lua': scriptsLua([
        'SCRIPTS/RF2/rf2.lua',
        'SCRIPTS/RF2/PAGES/pids.lua',
        'SCRIPTS/RF2/PAGES/gone.lua',
        'SCRIPTS/RF2/COMPILE/compile.lua',
        'SCRIPTS/RF2/COMPILE/scripts.lua',
        'SCRIPTS/RF2/COMPILE/scripts_compiled.lua',
        'SCRIPTS/TOOLS/rf2.lua',
        'SCRIPTS/FUNCTIONS/rf2bg.lua',
        'WIDGETS/RfTool/main.lua',
      ]),
    });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });

    const byPath = new Map(plan.entries.map((entry) => [entry.path, entry]));
    expect(plan.currentVersion).toBe('2.2.1');
    expect(byPath.get('SCRIPTS/RF2/rf2.lua')?.action).toBe('replace');
    expect(byPath.get('SCRIPTS/RF2/PAGES/pids.lua')?.action).toBe('replace');
    // Unchanged between the two versions: no write, and it says so.
    expect(byPath.get('SCRIPTS/TOOLS/rf2.lua')?.action).toBe('unchanged');
    // The radio wrote `return true`; the artifact ships `return false`, which
    // is exactly the recompile trigger, so it falls out as a replace.
    expect(byPath.get('SCRIPTS/RF2/COMPILE/scripts_compiled.lua')?.action).toBe('replace');
    expect(byPath.get('SCRIPTS/RF2/PAGES/gone.lua')).toMatchObject({
      action: 'delete',
      ownership: 'suite-manifest',
    });
  });

  it('never plans a single entry against a file EdgeTX or another tool put there', async () => {
    // The failure this whole module exists to prevent. An rsync-style mirror
    // of the release's SCRIPTS/TOOLS and WIDGETS onto the card would delete
    // FlightsHistory, locator_by_rssi, setGyro.lua, BattCheck and SoarETX —
    // and they are on the card before the pilot has added anything.
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    const planned = new Set(plan.entries.map((entry) => entry.path));
    for (const path of STOCK_PATHS) {
      expect(planned.has(path), `${path} must not appear in a sync plan`).toBe(false);
    }
  });

  it('reports an unaccounted-for file inside the suite tree instead of deleting it', async () => {
    // A pilot's own script, or a .wav from a release older than any evidence
    // heliup holds. Either way there is nothing showing the suite put it
    // there, so it stays and gets named.
    const volume = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/mytweak.lua': '-- mine' });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    expect(plan.entries.find((entry) => entry.path === 'SCRIPTS/RF2/mytweak.lua')).toMatchObject({
      action: 'foreign',
      ownership: 'none',
    });
    expect(plan.warnings.map((warning) => warning.code)).toContain('foreign-files');
  });

  it('retains a file heliup installed that somebody has since edited', async () => {
    const volume = cardWithSuite('2.2.1');
    // heliup installed 2.2.1 and recorded a digest; the file has since changed.
    await volume.write(
      'HELIUP/lua-suite.json',
      utf8(
        JSON.stringify({
          schemaVersion: 1,
          version: '2.2.1',
          installedAt: '2026-07-01T00:00:00.000Z',
          files: [{ path: 'SCRIPTS/RF2/SOUNDS/gov.wav', bytes: 8, digest: 'notwhatisthere' }],
        }),
      ),
    );
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({
      installed,
      // A 2.3.0 that no longer ships that sound file.
      target: {
        version: '2.3.0',
        files: artifact('2.3.0').files.filter((file) => !file.path.endsWith('.wav')),
      },
    });
    expect(plan.entries.find((entry) => entry.path === 'SCRIPTS/RF2/SOUNDS/gov.wav')).toMatchObject({
      action: 'retain',
      ownership: 'heliup-receipt-modified',
    });
    expect(plan.warnings.map((warning) => warning.code)).toContain('modified-files');
  });

  it('deletes nothing at all when it can prove nothing', async () => {
    // No heliup receipt and no COMPILE/scripts.lua: heliup has no evidence
    // for any file, so it may add and replace but must remove nothing.
    const volume = cardWithSuite('2.2.1');
    await volume.remove('SCRIPTS/RF2/COMPILE/scripts.lua');
    await volume.write('SCRIPTS/RF2/PAGES/gone.lua', utf8('return {}'));
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    expect(plan.counts.delete).toBe(0);
    expect(plan.warnings.map((warning) => warning.code)).toContain('no-ownership-evidence');
  });
});

describe('planLuaSync: stale bytecode', () => {
  it('removes the .luac beside every script it writes', async () => {
    // EdgeTX prefers X.luac over X.lua unless the source's FAT timestamp is
    // strictly newer, and SdVolume cannot set timestamps. Leave the bytecode
    // and the radio may keep running the old suite while every file on the
    // card reads as the new one.
    const volume = cardWithSuite('2.2.1', {
      'SCRIPTS/RF2/rf2.luac': '\x1bLuaQ old',
      'SCRIPTS/RF2/PAGES/pids.luac': '\x1bLuaQ old',
      'SCRIPTS/TOOLS/rf2.luac': '\x1bLuaQ same',
    });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    const bytecode = plan.entries
      .filter((entry) => entry.action === 'delete-bytecode')
      .map((entry) => entry.path)
      .sort();
    expect(bytecode).toEqual(['SCRIPTS/RF2/PAGES/pids.luac', 'SCRIPTS/RF2/rf2.luac']);
    // SCRIPTS/TOOLS/rf2.lua is byte-identical between the two versions, so it
    // is not rewritten and its bytecode still matches its source. Deleting it
    // would cost the pilot a recompile for nothing.
    expect(bytecode).not.toContain('SCRIPTS/TOOLS/rf2.luac');
  });

  it('orders the entries so the bytecode goes before the write that needs it gone', async () => {
    const volume = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/rf2.luac': '\x1bLuaQ old' });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    const phases = plan.entries.map((entry) => entry.action);
    expect(phases.indexOf('delete-bytecode')).toBe(0);
    expect(phases.indexOf('delete-bytecode')).toBeLessThan(phases.indexOf('replace'));
    // Deletions come after every write: the retired files are the only
    // fallback if a write does not land.
    if (phases.includes('delete')) {
      expect(phases.indexOf('replace')).toBeLessThan(phases.indexOf('delete'));
    }
  });
});

describe('planLuaSync: what it says about a version it does not know', () => {
  it('leaves currentVersion undefined and warns rather than implying "out of date"', async () => {
    // release/2.0.0's marker is `"2.0 - 240229"`, which tryParseVersion
    // rejects. `satisfies` returns false for anything it cannot parse, so a
    // caller that treated this as a version would render a perfectly ordinary
    // install as out of date and invite a sync off a reading heliup never
    // understood.
    const volume = FatSdVolume.from({
      ...STOCK,
      'SCRIPTS/RF2/ui.lua': 'local LUA_VERSION = "2.0 - 240229"\n',
      'SCRIPTS/RF2/PAGES/pids.lua': 'return {}',
    });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    expect(plan.currentVersion).toBeUndefined();
    const warning = plan.warnings.find((entry) => entry.code === 'installed-version-unknown');
    expect(warning?.message).toMatch(/UNKNOWN, not out of date/);
    expect(describeLuaSyncPlan(plan)[0]).toBe('Lua suite UNKNOWN -> 2.3.0');
  });

  it('warns when the card claims to already be the target but its files are not', async () => {
    const volume = cardWithSuite('2.3.0', { 'SCRIPTS/RF2/PAGES/pids.lua': 'return { half = 1 }' });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    expect(plan.currentVersion).toBe('2.3.0');
    const warning = plan.warnings.find((entry) => entry.code === 'marker-contradicted');
    // The marker is committed by hand upstream and has shipped wrong
    // (release/2.2.0-RC4 carried "2.2.0-RC3"); a half-extracted ZIP looks
    // identical from here. The files are the evidence, not the constant.
    expect(warning?.message).toMatch(/2\.2\.0-RC4/);
  });

  it('warns when the artifact is labelled differently from the constant inside it', async () => {
    // Exactly the release/2.2.0-RC4 shape. Not refused: guarding against a
    // real upstream artifact is how planAm32Flash once rejected the official
    // AM32 image. Said loudly instead.
    const installed = await inspectLuaSuite(FatSdVolume.from(STOCK));
    const plan = planLuaSync({
      installed,
      target: artifact('2.2.0-RC4', { 'SCRIPTS/RF2/rf2.lua': rf2Lua('2.2.0-RC3') }),
    });
    const warning = plan.warnings.find((entry) => entry.code === 'artifact-marker-mismatch');
    expect(warning?.message).toMatch(/will read back "2\.2\.0-RC3"/);
  });

  it('names an orphaned older marker left by unzipping over an older install', async () => {
    const volume = cardWithSuite('2.3.0', {
      'SCRIPTS/RF2/ui.lua': 'local LUA_VERSION = "2.2.0"\n',
    });
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    const warning = plan.warnings.find((entry) => entry.code === 'stale-version-marker');
    expect(warning?.paths).toEqual(['SCRIPTS/RF2/ui.lua']);
    // And it is not deleted: 2.3.0 does not contain ui.lua and the card's own
    // manifest does not list it, so there is no evidence for removing it.
    expect(plan.entries.find((entry) => entry.path === 'SCRIPTS/RF2/ui.lua')?.action).toBe(
      'foreign',
    );
  });

  it('states the roots it inspected so silence is not read as emptiness', async () => {
    const installed = await inspectLuaSuite(cardWithSuite('2.2.1'));
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    expect(plan.inspectedRoots).toContain('SCRIPTS/RF2');
    expect(describeLuaSyncPlan(plan).join('\n')).toMatch(/NOT inspected at all/);
  });
});

// ---------------------------------------------------------------------------

describe('applyLuaSync: backups', () => {
  it('refuses to destroy anything without somewhere to put a copy', async () => {
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    await expect(applyLuaSync(volume, plan, target)).rejects.toThrow(LuaSyncBackupError);
    expect(volume.writtenPaths()).toEqual([]);
    expect(volume.removedPaths()).toEqual([]);
  });

  it('does not need a backup for an install that only adds', async () => {
    const volume = FatSdVolume.from(STOCK);
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const report = await applyLuaSync(volume, planLuaSync({ installed, target }), target);
    expect(report.ok).toBe(true);
    expect(report.backedUp).toBe(0);
  });

  it('hands over the previous contents before writing a byte', async () => {
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    let seen: LuaSyncBackup | undefined;
    let writesAtBackupTime = -1;
    await applyLuaSync(volume, plan, target, {
      backup: (backup) => {
        seen = backup;
        writesAtBackupTime = volume.writtenPaths().length;
      },
    });
    expect(writesAtBackupTime).toBe(0);
    const backedUp = new Map(seen!.files.map((file) => [file.path, str(file.data)]));
    // The old rf2.lua, verbatim, so a rollback has something to restore.
    expect(backedUp.get('SCRIPTS/RF2/rf2.lua')).toBe(rf2Lua('2.2.1'));
  });

  it('aborts with the card untouched when the backup sink refuses', async () => {
    // Same discipline as applyPlan aborting an action whose backup() throws.
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    const before = volume.snapshot();
    await expect(
      applyLuaSync(volume, plan, target, {
        backup: () => {
          throw new Error('archive is full');
        },
      }),
    ).rejects.toThrow('archive is full');
    expect(volume.writtenPaths()).toEqual([]);
    expect(volume.removedPaths()).toEqual([]);
    expect([...volume.snapshot().keys()]).toEqual([...before.keys()]);
  });

  it('aborts rather than destroy a file it could not read to back up', async () => {
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    volume.failNext('SCRIPTS/RF2/rf2.lua', 'CRC error');
    await expect(
      applyLuaSync(volume, plan, target, { backup: () => undefined }),
    ).rejects.toThrow(/nothing has been changed/);
    expect(volume.writtenPaths()).toEqual([]);
  });
});

describe('applyLuaSync: running the plan', () => {
  it('installs a suite onto a bare card and touches nothing else', async () => {
    const volume = FatSdVolume.from(STOCK);
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const report = await applyLuaSync(volume, planLuaSync({ installed, target }), target);

    expect(report.ok).toBe(true);
    expect(str(await volume.read('SCRIPTS/RF2/rf2.lua'))).toBe(rf2Lua('2.3.0'));
    // Every stock file is byte-for-byte where it was.
    const after = volume.snapshot();
    for (const path of STOCK_PATHS) expect(str(after.get(path)!)).toBe(STOCK[path]);
    expect(volume.removedPaths()).toEqual([]);
    for (const path of volume.writtenPaths()) {
      expect(
        path.startsWith('SCRIPTS/RF2/') ||
          path.startsWith('WIDGETS/RfTool/') ||
          path === 'SCRIPTS/TOOLS/rf2.lua' ||
          path === 'SCRIPTS/FUNCTIONS/rf2bg.lua' ||
          path === 'HELIUP/lua-suite.json',
        `wrote outside the footprint: ${path}`,
      ).toBe(true);
    }
  });

  it('removes stale bytecode before writing the script it shadowed', async () => {
    const volume = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/rf2.luac': '\x1bLuaQ old' });
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    const before = volume.log.length;
    await applyLuaSync(volume, plan, target, { backup: () => undefined });

    const ops = volume.log.slice(before);
    const removedLuac = ops.findIndex(
      (op) => op.op === 'remove' && op.path === 'SCRIPTS/RF2/rf2.luac',
    );
    const wroteLua = ops.findIndex((op) => op.op === 'write' && op.path === 'SCRIPTS/RF2/rf2.lua');
    expect(removedLuac).toBeGreaterThanOrEqual(0);
    expect(removedLuac).toBeLessThan(wroteLua);
    expect(await volume.exists('SCRIPTS/RF2/rf2.luac')).toBe(false);
  });

  it('skips the write when the bytecode it had to clear would not go', async () => {
    // Writing a new script under old bytecode is the one outcome worse than
    // not writing at all: the radio silently keeps running the old version
    // while the card reads as the new one.
    const volume = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/rf2.luac': '\x1bLuaQ old' });
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    volume.failNext('SCRIPTS/RF2/rf2.luac', 'read-only file');
    const report = await applyLuaSync(volume, plan, target, { backup: () => undefined });

    expect(report.ok).toBe(false);
    const result = report.results.find((entry) => entry.path === 'SCRIPTS/RF2/rf2.lua');
    expect(result).toMatchObject({ status: 'skipped' });
    expect(result?.detail).toMatch(/old bytecode/);
    // The old script is still there, matching the bytecode beside it.
    expect(str(await volume.read('SCRIPTS/RF2/rf2.lua'))).toBe(rf2Lua('2.2.1'));
  });

  it('cancels every deletion when a write fails', async () => {
    // The deletions are only justified because the new version replaced those
    // files. If the new version did not fully land, the retired files are the
    // only fallback on the card.
    const volume = cardWithSuite('2.2.1', {
      'SCRIPTS/RF2/PAGES/gone.lua': 'return {}',
      'SCRIPTS/RF2/COMPILE/scripts.lua': scriptsLua([
        'SCRIPTS/RF2/rf2.lua',
        'SCRIPTS/RF2/PAGES/pids.lua',
        'SCRIPTS/RF2/PAGES/gone.lua',
      ]),
    });
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    expect(plan.counts.delete).toBe(1);

    const report = await applyLuaSync(volume, plan, target, {
      // Arm the fault after the backup has read the file, so it lands on the
      // write rather than on the backup's read.
      backup: () => volume.failNext('SCRIPTS/RF2/rf2.lua', 'disk full'),
    });
    expect(report.ok).toBe(false);
    expect(report.results.find((entry) => entry.path === 'SCRIPTS/RF2/PAGES/gone.lua')).toMatchObject(
      { action: 'delete', status: 'skipped' },
    );
    expect(await volume.exists('SCRIPTS/RF2/PAGES/gone.lua')).toBe(true);
    expect(report.notes.join(' ')).toMatch(/only fallback/);
  });

  it('reports per file rather than throwing on the first failure', async () => {
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const target = artifact('2.3.0');
    const plan = planLuaSync({ installed, target });
    const report = await applyLuaSync(volume, plan, target, {
      backup: () => volume.failNext('SCRIPTS/RF2/rf2.lua', 'disk full'),
    });
    expect(report.ok).toBe(false);
    expect(report.results.find((entry) => entry.path === 'SCRIPTS/RF2/rf2.lua')).toMatchObject({
      status: 'failed',
      detail: 'disk full',
    });
    // The rest of the suite still landed, and each file is independently valid.
    expect(str(await volume.read('SCRIPTS/RF2/PAGES/pids.lua'))).toContain('2.3.0');
  });

  it('leaves a receipt that the next inspection recognises as heliup\'s own work', async () => {
    const volume = FatSdVolume.from(STOCK);
    const target = artifact('2.3.0');
    await applyLuaSync(
      volume,
      planLuaSync({ installed: await inspectLuaSuite(volume), target }),
      target,
      { baselineId: 'rf-2.3-stable', now: () => new Date('2026-08-04T12:00:00Z') },
    );

    const receipt = await readInstallReceipt(volume);
    expect(receipt).toMatchObject({ status: 'read' });
    expect(receipt.status === 'read' && receipt.value.baselineId).toBe('rf-2.3-stable');

    // A receipt written before the "set" → "baseline" rename still reads: it
    // is a file on somebody's card, so the old spelling is a wire format.
    const legacy = parseInstallReceipt(
      JSON.stringify({
        schemaVersion: 1,
        version: '2.3.0',
        installedAt: '2026-08-04T12:00:00.000Z',
        setId: 'rf-2.3-stable',
        files: [],
      }),
    );
    expect(legacy?.baselineId).toBe('rf-2.3-stable');

    const reinspected = await inspectLuaSuite(volume);
    expect(reinspected.version).toMatchObject({ status: 'read', value: '2.3.0' });
    // Including the .wav, which no scripts.lua lists — the receipt is the only
    // thing that can ever make those deletable.
    expect(
      reinspected.files.find((file) => file.path === 'SCRIPTS/RF2/SOUNDS/gov.wav')?.ownership,
    ).toBe('heliup-receipt');

    // A second sync of the same version is a no-op.
    const again = planLuaSync({ installed: reinspected, target });
    expect(luaSyncHasChanges(again)).toBe(false);
    expect(again.counts.unchanged).toBe(target.files.length);
  });
});

describe('applyLuaSync: the independent refusal', () => {
  const craft = (path: string, action: 'delete' | 'add'): LuaSyncPlan => ({
    id: 'crafted',
    createdAt: '2026-08-04T00:00:00.000Z',
    targetVersion: '2.3.0',
    currentVersion: '2.2.1',
    entries: [
      { path, action, ownership: 'suite-manifest', bytes: 1, reason: 'crafted' },
    ],
    warnings: [],
    inspectedRoots: [],
    counts: {
      add: action === 'add' ? 1 : 0,
      replace: 0,
      unchanged: 0,
      delete: action === 'delete' ? 1 : 0,
      'delete-bytecode': 0,
      retain: 0,
      foreign: 0,
    },
  });

  it('re-checks the footprint itself instead of trusting the plan', async () => {
    // planLuaSync already refuses these, so getting here means the plan did
    // not come from it or was edited on the way — a plan is a plain object
    // that crosses a UI. Two independent failures, the same posture that
    // keeps an AM32 flash off the bootloader.
    const volume = cardWithSuite('2.2.1');
    const target = artifact('2.3.0');
    for (const path of ['MODELS/models.yml', 'SCRIPTS/TOOLS/FlightsHistory/main.lua']) {
      await expect(
        applyLuaSync(volume, craft(path, 'delete'), target, { backup: () => undefined }),
      ).rejects.toThrow(LuaSyncRefusedError);
      await expect(
        applyLuaSync(volume, craft(path, 'add'), target, { backup: () => undefined }),
      ).rejects.toThrow(LuaSyncRefusedError);
    }
    expect(volume.removedPaths()).toEqual([]);
    expect(volume.writtenPaths()).toEqual([]);
  });

  it('refuses a deletion whose ownership does not permit one', async () => {
    const volume = cardWithSuite('2.2.1');
    const plan = craft('SCRIPTS/RF2/mytweak.lua', 'delete');
    const unowned: LuaSyncPlan = {
      ...plan,
      entries: [{ ...plan.entries[0]!, ownership: 'none' }],
    };
    await expect(
      applyLuaSync(volume, unowned, artifact('2.3.0'), { backup: () => undefined }),
    ).rejects.toThrow(/deletes only files it can show/);
  });

  it('refuses to remove its own metadata', async () => {
    const volume = cardWithSuite('2.2.1');
    await expect(
      applyLuaSync(volume, craft('HELIUP/radio.json', 'delete'), artifact('2.3.0'), {
        backup: () => undefined,
      }),
    ).rejects.toThrow(/heliup's own metadata/);
  });

  it('refuses an artifact that is not the one the plan was made against', async () => {
    const volume = cardWithSuite('2.2.1');
    const installed = await inspectLuaSuite(volume);
    const plan = planLuaSync({ installed, target: artifact('2.3.0') });
    await expect(
      applyLuaSync(volume, plan, artifact('2.2.1'), { backup: () => undefined }),
    ).rejects.toThrow(/plan targets 2\.3\.0/);
  });
});

describe('a pilot’s edits are an exception the sync must support, not destroy', () => {
  /**
   * Custom firmware and modified scripts are always a minority of installs and
   * always present, so they are exactly the case a package manager has to get
   * right. The moment a pilot edits a script its source of truth moves from
   * upstream to THIS CARD — heliup can no longer fetch it back — and an
   * overwrite becomes irreversible in a way an ordinary version bump is not.
   *
   * heliup warned about edits it was DELETING and said nothing about edits it
   * was OVERWRITING, which is the common case: a pilot edits a script that goes
   * on existing in the next release. The reason string even read "differs from
   * 2.3.0", which sounds like a version difference rather than the loss of
   * somebody's work.
   */
  function withOwnership(
    installed: LuaSuiteInstallation,
    path: string,
    ownership: Ownership,
  ): LuaSuiteInstallation {
    return {
      ...installed,
      files: installed.files.map((file: LuaSuiteInstallation['files'][number]) =>
        file.path === path ? { ...file, ownership } : file,
      ),
    };
  }

  const planFor = (installed: LuaSuiteInstallation): LuaSyncPlan =>
    planLuaSync({
      installed,
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });

  it('WARNS before replacing a file it installed and someone has edited since', async () => {
    const card = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/PAGES/pids.lua': 'MY EDIT' });
    const installed = withOwnership(
      await inspectLuaSuite(card),
      'SCRIPTS/RF2/PAGES/pids.lua',
      'heliup-receipt-modified',
    );
    const warning = planFor(installed).warnings.find((w) => w.code === 'overwrites-edits');
    expect(warning).toBeDefined();
    expect(warning?.paths).toContain('SCRIPTS/RF2/PAGES/pids.lua');
    expect(warning?.message).toMatch(/your own work/i);
    expect(warning?.message).toMatch(/save them first/i);
  });

  it('keeps the ownership on the entry instead of flattening it', async () => {
    // A caller has to be able to offer "save this file first", and it cannot do
    // that if every replaced file reads as `target-artifact`.
    const card = cardWithSuite('2.2.1', { 'SCRIPTS/RF2/PAGES/pids.lua': 'MY EDIT' });
    const installed = withOwnership(
      await inspectLuaSuite(card),
      'SCRIPTS/RF2/PAGES/pids.lua',
      'heliup-receipt-modified',
    );
    const entry = planFor(installed).entries.find(
      (e) => e.path === 'SCRIPTS/RF2/PAGES/pids.lua',
    );
    expect(entry?.action).toBe('replace');
    expect(entry?.ownership).toBe('heliup-receipt-modified');
    expect(entry?.reason).toMatch(/YOUR EDIT/);
  });

  it('does NOT cry wolf over a file heliup wrote and nobody touched', async () => {
    // An ordinary version bump replaces dozens of files. If every one warned,
    // the warning that matters would be invisible.
    const card = cardWithSuite('2.2.1');
    const installed = withOwnership(
      await inspectLuaSuite(card),
      'SCRIPTS/RF2/PAGES/pids.lua',
      'heliup-receipt',
    );
    const plan = planFor(installed);
    expect(plan.warnings.some((w) => w.code === 'overwrites-edits')).toBe(false);
    expect(plan.entries.find((e) => e.path === 'SCRIPTS/RF2/PAGES/pids.lua')?.ownership).toBe(
      'target-artifact',
    );
  });
});

describe('a card heliup did not install', () => {
  /**
   * The common case, and the one `overwrites-edits` cannot serve. Every
   * existing Rotorflight user installed the suite by unzipping it, so they have
   * the suite's OWN manifest and no heliup receipt — and that population is
   * exactly the one most likely to have tweaked a script.
   *
   * The manifest proves which PATHS belong to the suite and nothing about
   * whether the CONTENTS are stock, so heliup genuinely cannot tell an edit
   * from an ordinary version difference: in an upgrade, every replaced file
   * differs. Found by running the sync against the real 2.2.1 and 2.3.0
   * archives on a real EdgeTX card, where it warned about nothing at all.
   */
  it('says it cannot single out edits, rather than warning about none', async () => {
    const card = cardWithSuite('2.2.1');
    const plan = planLuaSync({
      installed: await inspectLuaSuite(card),
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });
    const warning = plan.warnings.find((w) => w.code === 'edits-indistinguishable');
    expect(warning).toBeDefined();
    expect(warning?.message).toMatch(/did not install/);
    expect(warning?.message).toMatch(/backup/i);
  });

  it('does NOT name files, because it cannot tell which are edited', async () => {
    // Naming them would mean naming every replaced file, which is the cry-wolf
    // failure that makes the warning that matters invisible.
    const card = cardWithSuite('2.2.1');
    const plan = planLuaSync({
      installed: await inspectLuaSuite(card),
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });
    expect(plan.warnings.find((w) => w.code === 'edits-indistinguishable')?.paths).toBeUndefined();
    expect(plan.warnings.some((w) => w.code === 'overwrites-edits')).toBe(false);
  });

  it('stays quiet when the only difference is the radio\'s own compile flag', async () => {
    // A card already on the target still has ONE write: the radio rewrote
    // SCRIPTS/RF2/COMPILE/scripts_compiled.lua to `return true` the first time
    // it compiled the suite, and the release ships `return false`. That file
    // differs on every card that has ever been switched on, so calling it the
    // pilot's work would be a false accusation on all of them.
    const card = cardWithSuite('2.3.0');
    const plan = planLuaSync({
      installed: await inspectLuaSuite(card),
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });
    // The premise: there IS a write, so this is not silence by vacuity.
    expect(plan.entries.filter((e) => e.action === 'replace').map((e) => e.path)).toEqual([
      'SCRIPTS/RF2/COMPILE/scripts_compiled.lua',
    ]);
    expect(plan.warnings.some((w) => w.code === 'edits-indistinguishable')).toBe(false);
  });

  it('NAMES the edits when the card is already on the target version', async () => {
    // The ignorance inverts into knowledge. With no version gap to hide in,
    // every file differing from the release is the pilot's — and heliup can say
    // which, without a receipt. Claiming it "cannot tell" here would be false
    // modesty about the one card where it can.
    const card = cardWithSuite('2.3.0', { 'SCRIPTS/FUNCTIONS/rf2bg.lua': '-- my telemetry\n' });
    const plan = planLuaSync({
      installed: await inspectLuaSuite(card),
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });
    const warning = plan.warnings.find((w) => w.code === 'edits-indistinguishable');
    expect(warning?.message).toMatch(/already reads 2\.3\.0/);
    expect(warning?.message).toMatch(/YOUR edits/);
    // Named, and the compile flag is NOT among them even though it differs too.
    expect(warning?.paths).toEqual(['SCRIPTS/FUNCTIONS/rf2bg.lua']);
  });

  it('falls back to the confession when the edit is IN the version marker file', async () => {
    // SCRIPTS/RF2/rf2.lua carries `luaVersion`, so editing it is the one edit
    // that costs heliup the card's version — and with no version there is no
    // "already on the target" to reason from. It degrades to the branch that
    // claims LESS and warns MORE, which is the right direction to fail in.
    const card = cardWithSuite('2.3.0', { 'SCRIPTS/RF2/rf2.lua': '-- my own build\n' });
    const plan = planLuaSync({
      installed: await inspectLuaSuite(card),
      target: artifact('2.3.0'),
      now: () => new Date('2026-08-05T12:00:00Z'),
      planId: 'plan-1',
    });
    expect(plan.currentVersion).toBeUndefined();
    const warning = plan.warnings.find((w) => w.code === 'edits-indistinguishable');
    expect(warning?.message).toMatch(/cannot tell YOUR edits/);
    expect(warning?.paths).toBeUndefined();
  });
});
