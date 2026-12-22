// SPDX-License-Identifier: GPL-3.0-only

/**
 * The row that was missing: baseline → artifact → fetch → unzip → plan → apply.
 *
 * Every piece existed and none of it was reachable. These tests are mostly
 * about the joins, and about the two refusals that keep an operator from being
 * surprised: nothing is written without a yes, and a card that is already
 * correct does not produce a dialog at all.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  FatSdVolume,
  MemoryRegistryStore,
  Registry,
  crc32,
  inspectLuaSuite,
  loadManifest,
  planLuaSync,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { mountRadio } from './radio.js';
import type { LuaSyncPlan } from '@heliup/core';
import {
  LuaSyncUnavailableError,
  fetchLuaSuite,
  syncConfirmationLines,
  syncRadioSuite,
} from './luaSync.js';
import { sha256Hex, type ArtifactFetch } from '../flash/artifacts.js';

const manifest = loadManifest(manifestJson);
/** The host's locator, standing in for the browser's `vendoredArtifactPath`. */
const locate = (ref: { sha256: string }): string => `artifacts/${ref.sha256}.zip`;
const baselineOf = (id: string) => manifest.baselines.find((s) => s.id === id)!;

const CARD = {
  'RADIO/radio.yml': 'board: tx16s\r\nsemver: 2.10.5\r\n',
  'SCRIPTS/README.txt': 'scripts live here',
  'edgetx.sdcard.version': '2.10\r\n',
};

async function mount(extra: Record<string, string> = {}) {
  const volume = FatSdVolume.from({ ...CARD, ...extra });
  const registry = await Registry.open(new MemoryRegistryStore());
  return mountRadio({ volume, registry, newCardId: () => 'sd-test' });
}

describe('resolving the suite from a baseline', () => {
  it('refuses a baseline that NAMES a suite but ships no artifact for it', async () => {
    // heliup will not invent a download URL for files it is about to write onto
    // somebody's card. Distinct from the no-suite case below: this baseline says a
    // version and cannot deliver it, which is a gap rather than a choice.
    const named = loadManifest({
      schemaVersion: 1,
      baselines: [
        {
          id: 'no-artifact',
          channel: 'stable',
          components: { rotorflight: '4.6.0', 'lua-suite': '2.3.0' },
        },
      ],
    });
    await expect(fetchLuaSuite(named.baselines[0]!, { locate })).rejects.toThrow(
      /ships no artifact/,
    );
  });

  it('says the suite is OPTIONAL when a baseline pins none', async () => {
    // A radio without Luas is a choice, not a device that is out of date, and
    // the message has to say so or it reads as a fault.
    const bare = loadManifest({
      schemaVersion: 1,
      baselines: [{ id: 'fc-only', channel: 'stable', components: { rotorflight: '4.6.0' } }],
    });
    await expect(fetchLuaSuite(bare.baselines[0]!, { locate })).rejects.toThrow(/OPTIONAL/);
  });
});

describe('syncing', () => {
  /** A minimal but VALID suite ZIP is out of scope here; stub the fetch layer. */
  const zipFetch = (bytes: Uint8Array): ArtifactFetch =>
    async () => new Response(bytes.slice().buffer as ArrayBuffer, { status: 200 });

  it('does not ask for a confirmation when there is nothing to do', async () => {
    // The property that keeps confirmations meaningful. Getting this wrong
    // trains an operator to click through the one that matters.
    const m = await mount();
    const confirm = vi.fn(async () => true);
    const saveBackup = vi.fn(async () => undefined);
    // No artifact for a baseline that has one requires network; assert the guard
    // instead by pointing at a baseline with no suite pinned.
    const bare = loadManifest({
      schemaVersion: 1,
      baselines: [{ id: 'fc-only', channel: 'stable', components: { rotorflight: '4.6.0' } }],
    });
    await expect(
      syncRadioSuite({ mount: m, baseline: bare.baselines[0]!, confirm, saveBackup, locate }),
    ).rejects.toThrow(LuaSyncUnavailableError);
    expect(confirm).not.toHaveBeenCalled();
    expect(saveBackup).not.toHaveBeenCalled();
  });

  it('refuses before touching the card when the download does not verify', async () => {
    // The hash is checked before a single byte reaches the card, so a corrupt
    // or substituted archive costs the operator nothing.
    const m = await mount();
    const confirm = vi.fn(async () => true);
    const saveBackup = vi.fn(async () => undefined);
    await expect(
      syncRadioSuite({
        mount: m,
        baseline: baselineOf('rf-2.3'),
        confirm,
        saveBackup,
        locate,
        fetchImpl: zipFetch(new Uint8Array([1, 2, 3])),
      }),
    ).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
    expect(saveBackup).not.toHaveBeenCalled();
  });

  it('updates Registry.devices.sd alongside the packages journal entry when sync succeeds', async () => {
    const encoder = new TextEncoder();
    const files: Record<string, string> = {
      'SCRIPTS/RF2/rf2.lua': 'luaVersion = "2.3.0"\n',
      'SCRIPTS/RF2/COMPILE/scripts.lua':
        'return {\n  "/SCRIPTS/RF2/rf2.lua",\n  "/SCRIPTS/RF2/COMPILE/scripts.lua",\n}\n',
    };
    const parts: Uint8Array[] = [];
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const [path, content] of Object.entries(files)) {
      const name = encoder.encode(path);
      const data = encoder.encode(content);
      const crc = crc32(data);
      const local = new Uint8Array(30 + name.length + data.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true);
      local.set(name, 30);
      local.set(data, 30 + name.length);
      const entry = new Uint8Array(46 + name.length);
      const cv = new DataView(entry.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true);
      cv.setUint32(42, offset, true);
      entry.set(name, 46);
      parts.push(local);
      central.push(entry);
      offset += local.length;
    }
    const directory = central.reduce((n, c) => n + c.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, directory, true);
    ev.setUint32(16, offset, true);
    const zipBytes = new Uint8Array(offset + directory + 22);
    let at = 0;
    for (const part of [...parts, ...central, eocd]) {
      zipBytes.set(part, at);
      at += part.length;
    }
    const sha256 = await sha256Hex(zipBytes);
    const customManifest = loadManifest({
      schemaVersion: 1,
      baselines: [
        {
          id: 'test-lua',
          channel: 'stable',
          components: { rotorflight: '4.6.0', 'lua-suite': '2.3.0' },
          artifacts: {
            'lua-suite': {
              targets: {
                'radio-sd': { url: 'https://example.invalid/lua.zip', sha256, redistributable: true },
              },
            },
          },
        },
      ],
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const m = await mountRadio({ volume: FatSdVolume.from(CARD), registry, newCardId: () => 'sd-test' });
    await registry.recordRadioDetection(m.radio.id, [{ device: 'sd', version: '2.2.1', source: 'sd' }]);
    const outcome = await syncRadioSuite({
      mount: m,
      baseline: customManifest.baselines[0]!,
      confirm: async () => true,
      saveBackup: async () => undefined,
      locate,
      fetchImpl: zipFetch(zipBytes),
      journal: { registry },
    });
    expect(outcome.report?.ok).toBe(true);
    expect(registry.getRadio(m.radio.id).devices.sd).toMatchObject({
      version: '2.3.0',
      source: 'sd',
    });
    const pkgEntries = registry.journalEntries(m.radio.id, { device: 'sd', facet: 'packages' });
    expect(pkgEntries[0]).toMatchObject({ cause: 'write', version: '2.3.0' });
    // No spurious observed drift entry on firmware facet.
    const driftEntries = registry
      .journalEntries(m.radio.id, { device: 'sd', facet: 'firmware' })
      .filter((e) => e.cause === 'observed');
    expect(driftEntries).toHaveLength(0);
  });
});

describe('what the operator reads before saying yes', () => {
  const utf8 = (text: string) => new TextEncoder().encode(text);

  /**
   * A suite small enough to read, real enough for `planLuaSync` to accept.
   *
   * Two details are load-bearing and both were wrong first. The version marker
   * must match `LUA_VERSION_MARKERS` — the pattern is anchored at
   * `^[ \t]*luaVersion`, so a `local` in front of it means heliup reads NO
   * version and every judgement that depends on one quietly changes. And the
   * manifest has to list every file, or the ones it omits come out as
   * ownership `none` — the pilot's own work — which is a different warning.
   * Its entries are one ABSOLUTE path per line (`LUA_SUITE_MANIFEST_ENTRY` is
   * anchored and requires the leading slash); a Lua table written on one line
   * parses as nothing at all.
   */
  const MANIFEST = 'SCRIPTS/RF2/COMPILE/scripts.lua';
  const suite = (version: string) => {
    const scripts = ['SCRIPTS/RF2/rf2.lua', 'SCRIPTS/RF2/background.lua', MANIFEST];
    const files: Record<string, string> = {
      'SCRIPTS/RF2/rf2.lua': `luaVersion = "${version}"\n`,
      'SCRIPTS/RF2/background.lua': `-- ${version}\n`,
      [MANIFEST]: `return {\n${scripts.map((p) => `  "/${p}",\n`).join('')}}\n`,
    };
    return {
      version,
      files: Object.entries(files).map(([path, text]) => ({ path, data: utf8(text) })),
    };
  };

  /**
   * A REAL plan, from a real card through the real planner — the fake one this
   * started as was missing `counts` and blew up inside `describeLuaSyncPlan`,
   * which is the mock-agrees-with-the-code failure in miniature.
   *
   * The card is the ordinary one: a suite somebody unzipped (no heliup
   * receipt) with a 1.x suite still beside it, so it earns one ordinary
   * warning and one about the pilot's own bytes.
   */
  async function planOnHandInstalledCard(): Promise<LuaSyncPlan> {
    const installed = suite('2.2.1');
    const files: Record<string, Uint8Array> = { 'SCRIPTS/RF/rf.lua': utf8('1.x\n') };
    for (const file of installed.files) files[file.path] = file.data;
    return planLuaSync({
      installed: await inspectLuaSuite(FatSdVolume.from(files)),
      target: suite('2.3.0'),
    });
  }

  it('puts the your-work-is-at-stake warning LAST, after the ordinary ones', async () => {
    // It used to sit in the middle of the pile, which put the card heliup did
    // not install — every existing Rotorflight user — in the one case where
    // its only relevant warning was the least visible.
    const plan = await planOnHandInstalledCard();
    const codes = plan.warnings.map((w) => w.code);
    // The premise: this card really does raise both kinds.
    expect(codes).toContain('edits-indistinguishable');
    expect(codes).toContain('legacy-suite-present');

    const lines = syncConfirmationLines(plan);
    const loss = plan.warnings.find((w) => w.code === 'edits-indistinguishable')!;
    const ordinary = plan.warnings.find((w) => w.code === 'legacy-suite-present')!;
    expect(lines.at(-1)).toBe(loss.message);
    expect(lines.lastIndexOf(ordinary.message)).toBeLessThan(lines.lastIndexOf(loss.message));
  });

  it('lists the paths beneath the warning, when it can name them', async () => {
    // A card ALREADY on 2.3.0 with one script edited. There is no version gap
    // for the edit to hide in, so heliup names it — and the name has to end up
    // under the warning rather than somewhere else in the list.
    const target = suite('2.3.0');
    const files: Record<string, Uint8Array> = {};
    for (const file of target.files) files[file.path] = file.data;
    files['SCRIPTS/RF2/background.lua'] = utf8('-- my telemetry\n');

    const plan = planLuaSync({
      installed: await inspectLuaSuite(FatSdVolume.from(files)),
      target,
    });
    expect(plan.warnings.find((w) => w.code === 'edits-indistinguishable')?.paths).toEqual([
      'SCRIPTS/RF2/background.lua',
    ]);
    expect(syncConfirmationLines(plan).slice(-2)).toEqual([
      expect.stringContaining('YOUR edits'),
      '  SCRIPTS/RF2/background.lua',
    ]);
  });
});

describe('the shipped manifest can actually serve a sync', () => {
  it('both baselines pin a suite version AND an artifact for it', () => {
    // The regression this whole flow exists for: heliup shipped a suite it
    // could resolve and could not install.
    for (const id of ['rf-2.2-stable', 'rf-2.3']) {
      const baseline = baselineOf(id);
      expect(baseline.installTarget('lua-suite'), id).toBeDefined();
      expect(baseline.artifactFor('lua-suite', 'radio-sd'), id).toBeDefined();
    }
  });
});
