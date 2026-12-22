// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  LUA_SUITE_MANIFEST_ENTRY,
  LUA_SUITE_OWNED_DIRS,
  LUA_SUITE_OWNED_FILES,
  LUA_SUITE_SHARED_DIRS,
  LUA_VERSION_MARKERS,
  SdPathError,
  canonicalPath,
  extensionOf,
  foldPath,
  isUnderDir,
  replaceExtension,
} from './layout.js';

describe('path handling', () => {
  it('canonicalises the forms an SD path arrives in', () => {
    expect(canonicalPath('/SCRIPTS/RF2/rf2.lua')).toBe('SCRIPTS/RF2/rf2.lua');
    expect(canonicalPath('SCRIPTS//RF2/./rf2.lua')).toBe('SCRIPTS/RF2/rf2.lua');
    expect(canonicalPath('/')).toBe('');
    // The suite's own COMPILE/scripts.lua stores absolute paths; SdVolume
    // takes root-relative ones. Both have to land in the same place or the
    // manifest grants ownership over nothing.
    expect(canonicalPath('/SCRIPTS/RF2/COMPILE/scripts.lua')).toBe(
      canonicalPath('SCRIPTS/RF2/COMPILE/scripts.lua'),
    );
  });

  it("refuses '..' rather than resolving it", () => {
    // Paths reach this module from an artifact ZIP and from the card's own
    // scripts.lua, neither of which heliup wrote. A path that climbs out of
    // the volume has no legitimate meaning here, and resolving it would let
    // a crafted entry aim a delete at MODELS/.
    expect(() => canonicalPath('SCRIPTS/RF2/../../MODELS/mine.yml')).toThrow(SdPathError);
  });

  it('treats paths differing only in case as one file, as FAT does', () => {
    // FatFs compares long names through ff_wtoupper() on both sides
    // (ff.c:1901). A case-sensitive comparison would let heliup see a
    // pilot's /Scripts/RF2 as foreign territory, plan a fresh install into
    // /SCRIPTS/RF2, and then write straight into the tree it had just
    // declared out of bounds.
    expect(foldPath('scripts/rf2/RF2.LUA')).toBe(foldPath('SCRIPTS/RF2/rf2.lua'));
    expect(isUnderDir('Scripts/Rf2/pages/pids.lua', 'SCRIPTS/RF2')).toBe(true);
  });

  it('compares directory containment segment-wise, not as a string prefix', () => {
    // A future SCRIPTS/RF20 (or a pilot's SCRIPTS/RF2-backup) must not
    // inherit deletion rights from SCRIPTS/RF2. Plain startsWith() would
    // hand them over.
    expect(isUnderDir('SCRIPTS/RF2/rf2.lua', 'SCRIPTS/RF2')).toBe(true);
    expect(isUnderDir('SCRIPTS/RF2', 'SCRIPTS/RF2')).toBe(true);
    expect(isUnderDir('SCRIPTS/RF20/x.lua', 'SCRIPTS/RF2')).toBe(false);
    expect(isUnderDir('SCRIPTS/RF2-backup/x.lua', 'SCRIPTS/RF2')).toBe(false);
  });

  it('maps a script to its bytecode and back', () => {
    expect(replaceExtension('SCRIPTS/RF2/rf2.lua', '.luac')).toBe('SCRIPTS/RF2/rf2.luac');
    expect(replaceExtension('SCRIPTS/RF2/rf2.luac', '.lua')).toBe('SCRIPTS/RF2/rf2.lua');
    // A dot in a directory name must not be mistaken for an extension.
    expect(extensionOf('SCRIPTS/RF2/SOUNDS/co-se-bo-ga.wav')).toBe('.wav');
    expect(extensionOf('SCRIPTS/RF2/COMPILE')).toBe('');
  });
});

describe('the Lua suite footprint', () => {
  it('never claims a directory it shares with the rest of EdgeTX', () => {
    // This is the whole safety story. A stock RadioMaster TX15 card
    // (edgetx-sdcard v2.12.1, c480x320) ships SCRIPTS/TOOLS/FlightsHistory,
    // SCRIPTS/TOOLS/locator_by_rssi, SCRIPTS/TOOLS/readme.txt,
    // SCRIPTS/FUNCTIONS/setGyro.lua and fourteen widgets under WIDGETS/ —
    // before the pilot has added a thing. If any shared directory ever ends
    // up in LUA_SUITE_OWNED_DIRS, a sync mirrors it and all of that goes.
    for (const shared of LUA_SUITE_SHARED_DIRS) {
      for (const owned of LUA_SUITE_OWNED_DIRS) {
        expect(isUnderDir(shared, owned), `${shared} must not be owned via ${owned}`).toBe(false);
      }
    }
  });

  it('reaches into shared directories only by naming single files', () => {
    // The suite really does drop two files into other people's directories.
    // Naming them individually is the only way to install them without
    // asserting anything about their neighbours.
    expect([...LUA_SUITE_OWNED_FILES]).toEqual([
      'SCRIPTS/TOOLS/rf2.lua',
      'SCRIPTS/FUNCTIONS/rf2bg.lua',
    ]);
    for (const file of LUA_SUITE_OWNED_FILES) {
      expect(LUA_SUITE_SHARED_DIRS.some((dir) => isUnderDir(file, dir))).toBe(true);
    }
  });
});

describe('version markers', () => {
  it('reads the constant out of the real shipped rf2.lua', () => {
    // Byte-for-byte the first lines of SCRIPTS/RF2/rf2.lua from
    // rotorflight-lua-scripts-2.3.0.zip. bin/minimize.lua does not touch this
    // file's spacing (the double-space and ' = ' rules name only
    // adj_teller.lua, rf2tlm_sensors.lua and MSP/mspEscAm32.lua), so what is
    // in the repo is what lands on the card.
    const rf2 = 'rf2 = {\n    luaVersion = "2.3.0",\n    baseDir = "/SCRIPTS/RF2/",\n';
    const marker = LUA_VERSION_MARKERS[0]!;
    expect(marker.path).toBe('SCRIPTS/RF2/rf2.lua');
    expect(marker.pattern.exec(rf2)?.[1]).toBe('2.3.0');
  });

  it('reads the constant out of the real 2.2.0 ui.lua', () => {
    const ui = 'local LUA_VERSION = "2.2.0"\n\nlocal uiStatus =\n';
    const marker = LUA_VERSION_MARKERS[1]!;
    expect(marker.path).toBe('SCRIPTS/RF2/ui.lua');
    expect(marker.pattern.exec(ui)?.[1]).toBe('2.2.0');
  });

  it('checks rf2.lua before ui.lua', () => {
    // ui.lua was DELETED in release/2.2.1. Unzipping a newer release over an
    // older install does not remove it, so a card can carry rf2.lua saying
    // 2.3.0 and an orphaned ui.lua saying 2.2.0. Reading ui.lua first would
    // report the older number and offer to "upgrade" a current card.
    expect(LUA_VERSION_MARKERS.map((marker) => marker.path)).toEqual([
      'SCRIPTS/RF2/rf2.lua',
      'SCRIPTS/RF2/ui.lua',
    ]);
  });

  it('does not match a version constant that is indented into a nested table', () => {
    // rf2.lua's luaVersion sits at one indent level inside the rf2 table, so
    // the pattern has to allow leading whitespace — but it must still be
    // anchored per line rather than matching anywhere, or a comment
    // mentioning luaVersion would win.
    expect(LUA_VERSION_MARKERS[0]!.pattern.exec('-- see luaVersion = "9.9.9"')).toBeNull();
  });
});

describe('the suite manifest entry pattern', () => {
  it('matches the lines bin/build.sh emits and nothing else', () => {
    // Verbatim from SCRIPTS/RF2/COMPILE/scripts.lua in the 2.3.0 release.
    expect(LUA_SUITE_MANIFEST_ENTRY.exec('    "/SCRIPTS/RF2/COMPILE/compile.lua",')?.[1]).toBe(
      '/SCRIPTS/RF2/COMPILE/compile.lua',
    );
    expect(LUA_SUITE_MANIFEST_ENTRY.exec('local scripts = {')).toBeNull();
    expect(LUA_SUITE_MANIFEST_ENTRY.exec('return scripts[...]')).toBeNull();
    expect(LUA_SUITE_MANIFEST_ENTRY.exec('}')).toBeNull();
  });
});
