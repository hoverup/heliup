// SPDX-License-Identifier: GPL-3.0-only

/**
 * Every constant heliup needs to read or write a radio's SD card: names, paths
 * and behaviour established by reading the upstream source that defines each.
 * Facts only; no upstream code is copied here. Nothing here is inferred from a
 * screenshot, a forum post or from memory; each block names the file it came
 * from and the date it was checked, the same discipline `am32.ts` follows.
 *
 * Sources, all checked 2026-08-04:
 *
 *   - EdgeTX/edgetx @ master — `radio/src/sdcard.h` (card layout, extensions),
 *     `radio/src/lua/interface.cpp` (how a script is chosen and compiled),
 *     `radio/src/storage/yaml/yaml_datastructs_funcs.cpp` (`w_semver`,
 *     `w_board`), `radio/src/CMakeLists.txt` (`-DFLAVOUR=`),
 *     `radio/src/thirdparty/FatFs/ff.c` (name comparison).
 *   - EdgeTX/edgetx-sdcard @ master and tags v2.4.0-rc1 … v2.12.1 —
 *     `sdcard/global/edgetx.sdcard.version`, `generate.sh`.
 *   - rotorflight/rotorflight-lua-scripts @ master and tags release/1.0.0 …
 *     release/2.3.0 — `src/SCRIPTS/RF2/rf2.lua`, `src/SCRIPTS/RF2/ui.lua`,
 *     `bin/build.sh`, `src/SCRIPTS/RF2/COMPILE/compile.lua`.
 *   - The distributed artifacts themselves, unpacked and listed:
 *     `rotorflight-lua-scripts-2.3.0.zip` and EdgeTX sdcard `c480x320.zip`
 *     from `edgetx-sdcard` v2.12.1 (the TX15 variant — see `sdcard.json`).
 */

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Canonical form: no leading or trailing separator, no empty segments, no
 * '.' or '..'. `SdVolume` paths are '/'-separated and relative to the volume
 * root, so this is the form every path in this module is stored and compared
 * in.
 */
export function canonicalPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      // A path that climbs out of the volume is a bug, not a request.
      throw new SdPathError(path, "'..' is not allowed in an SD card path");
    }
    parts.push(segment);
  }
  return parts.join('/');
}

export class SdPathError extends Error {
  constructor(
    readonly path: string,
    detail: string,
  ) {
    super(`invalid SD card path "${path}": ${detail}`);
    this.name = 'SdPathError';
  }
}

/**
 * The key two paths are the SAME file under when compared.
 *
 * FAT is case-insensitive and case-preserving: FatFs compares long file names
 * through `ff_wtoupper()` on both sides (`ff.c` lines 1901 and 2410), so
 * `/scripts/rf2/rf2.lua` and `/SCRIPTS/RF2/rf2.lua` open the same file on a
 * radio. heliup therefore matches case-insensitively and WRITES the canonical
 * upper-case names the upstream artifacts use — if it matched
 * case-sensitively it would see a pilot's `/Scripts/` as untouched foreign
 * territory, plan a complete fresh install into `/SCRIPTS/`, and on real
 * hardware quietly write into the very tree it had just declared foreign.
 *
 * Paths in both ecosystems are ASCII, so `toUpperCase()` matches FatFs's
 * table for every character that can actually occur here.
 */
export function foldPath(path: string): string {
  return canonicalPath(path).toUpperCase();
}

/** True when `path` is `dir` itself or lies beneath it. Segment-wise: `SCRIPTS/RF20` is not under `SCRIPTS/RF2`. */
export function isUnderDir(path: string, dir: string): boolean {
  const folded = foldPath(path);
  const foldedDir = foldPath(dir);
  if (foldedDir === '') return true;
  return folded === foldedDir || folded.startsWith(`${foldedDir}/`);
}

/** Lower-cased extension including the dot, or '' when there is none. */
export function extensionOf(path: string): string {
  const name = canonicalPath(path).split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/** `SCRIPTS/RF2/rf2.lua` -> `SCRIPTS/RF2/rf2.luac`. */
export function replaceExtension(path: string, extension: string): string {
  const canonical = canonicalPath(path);
  const current = extensionOf(canonical);
  return current === '' ? canonical + extension : canonical.slice(0, -current.length) + extension;
}

// ---------------------------------------------------------------------------
// EdgeTX SD card layout
// ---------------------------------------------------------------------------
//
// EDGETX_ROOT_DIRS, EDGETX_COLOR_ONLY_DIRS, EDGETX_SDCARD_VERSION_FILE,
// EDGETX_RADIO_SETTINGS_FILE and EDGETX_BOARD_NAMES moved to
// `@heliup/upstream` (`radio/edgetxCard.ts`). They are transcribed from
// EdgeTX's `radio/src/sdcard.h` and the edgetx-sdcard distribution, which are
// GPLv2-only and so are not heliup's to relicense. Their only consumer was
// `radio/sdcard.ts`, which moved with them.
//
// EDGETX_YAML_LINE_ENDING was deleted rather than moved: it had no consumer
// anywhere in the tree.
//
// Everything below is heliup's own — path handling and the Lua suite's
// footprint — and stays here.

// ---------------------------------------------------------------------------
// Lua script loading — why a stale .luac is dangerous
// ---------------------------------------------------------------------------

/** `SCRIPT_EXT` in `radio/src/sdcard.h`. */
export const LUA_SOURCE_EXT = '.lua';

/**
 * `SCRIPT_BIN_EXT` in `radio/src/sdcard.h`: pre-compiled bytecode the RADIO
 * writes beside each script, not something any distribution ships.
 *
 * This is the single most dangerous fact on a radio's card, and the reason
 * `planLuaSync` emits `delete-bytecode` entries.
 * `luaLoadScriptFileToState()` (`radio/src/lua/interface.cpp`) picks between
 * `X.lua` and `X.luac` when both exist: by default it loads whichever
 * is newer, preferring the compiled one when the timestamps are equal. Those are
 * FAT directory timestamps — local time, no zone, two-second resolution — and
 * the radio stamps a `.luac` with exactly its `.lua`'s time.
 *
 * `SdVolume` has no way to read or set a modification time. So heliup cannot
 * guarantee that a script it writes will look newer than the bytecode already
 * on the card: a radio whose clock runs ahead, or a card written in another
 * timezone, leaves the stale `.luac` winning. The radio then runs the OLD
 * suite while every file on the card reads as the new version — silent, and
 * exactly the complaint the Doctor CUJ exists to diagnose.
 *
 * Deleting the bytecode removes the ambiguity entirely: with only `X.lua`
 * present, `frLuaC != FR_OK && frLuaS == FR_OK` takes the first branch and
 * the radio recompiles. The cost is a few seconds of "Compiling..." on next
 * start.
 */
export const LUA_BYTECODE_EXT = '.luac';

// ---------------------------------------------------------------------------
// The Rotorflight Lua suite's footprint
// ---------------------------------------------------------------------------

/**
 * Directories the suite owns outright — everything beneath them belongs to
 * it. From the file list of `rotorflight-lua-scripts-2.3.0.zip`.
 */
export const LUA_SUITE_OWNED_DIRS = ['SCRIPTS/RF2', 'WIDGETS/RfTool', 'WIDGETS/RfStats'] as const;

/**
 * Individual files the suite drops into directories it does NOT own.
 *
 * This is the whole reason heliup cannot sync by mirroring a directory tree.
 * `/SCRIPTS/TOOLS` is where EVERY EdgeTX tool lives and `/WIDGETS` is where
 * every widget lives; a stock TX15 card (edgetx-sdcard v2.12.1, `c480x320`)
 * already ships `SCRIPTS/TOOLS/FlightsHistory/`,
 * `SCRIPTS/TOOLS/locator_by_rssi/`, `SCRIPTS/TOOLS/readme.txt`,
 * `SCRIPTS/FUNCTIONS/setGyro.lua`, and fourteen widgets including SoarETX —
 * before the pilot has added anything of their own. Mirroring the artifact's
 * `SCRIPTS/TOOLS` onto the card would delete all of it.
 */
export const LUA_SUITE_OWNED_FILES = ['SCRIPTS/TOOLS/rf2.lua', 'SCRIPTS/FUNCTIONS/rf2bg.lua'] as const;

/**
 * Directories the suite writes into but shares with everyone else. heliup may
 * create them and may write its own files into them; it may never enumerate
 * them for deletion.
 */
export const LUA_SUITE_SHARED_DIRS = ['SCRIPTS/TOOLS', 'SCRIPTS/FUNCTIONS', 'WIDGETS'] as const;

/**
 * The suite's own generated list of its `.lua` files, on the card.
 *
 * `bin/build.sh` writes it from `find ${TARGET} -name '*.lua' | sort`, so the
 * shipped file names every Lua script in the release — 139 entries in 2.3.0,
 * including itself — as lines of the form `    "/SCRIPTS/RF2/rf2.lua",`.
 * The radio uses it to walk the suite at compile time
 * (`COMPILE/compile.lua`), which means it is maintained by upstream for
 * upstream's own reasons and can be trusted as a statement of what the suite
 * consists of.
 *
 * It does NOT list the 47 `.wav` files or `rf2.png`, so it is a floor on the
 * suite's footprint, never the whole of it.
 */
export const LUA_SUITE_MANIFEST_FILE = 'SCRIPTS/RF2/COMPILE/scripts.lua';

/** Matches one entry line of that manifest. */
export const LUA_SUITE_MANIFEST_ENTRY = /^\s*"(\/[^"]+)"\s*,?\s*$/;

/**
 * Where the suite records that the radio has already compiled it. Shipped as
 * `return false`; the radio overwrites it with `return true` once every
 * script has been compiled (`COMPILE/compile.lua`). Restoring the shipped
 * `return false` is what re-triggers a full recompile — which falls out of a
 * normal sync, because the card's `return true` differs from the artifact's
 * `return false` and so is planned as a replace.
 */
export const LUA_SUITE_COMPILED_FLAG_FILE = 'SCRIPTS/RF2/COMPILE/scripts_compiled.lua';

/**
 * A Rotorflight 1.x suite, which heliup does not manage. Recognised only so
 * the report can say it is there: `release/1.0.1` shipped `SCRIPTS/RF/` and
 * `SCRIPTS/TOOLS/rf.lua`, with no version marker anywhere.
 */
export const LUA_SUITE_LEGACY_DIR = 'SCRIPTS/RF';
export const LUA_SUITE_LEGACY_TOOL = 'SCRIPTS/TOOLS/rf.lua';

// ---------------------------------------------------------------------------
// Version markers
// ---------------------------------------------------------------------------

export interface LuaVersionMarker {
  /** Canonical path on the card. */
  readonly path: string;
  /** Capture group 1 is the version string. */
  readonly pattern: RegExp;
  /** Which releases carry this marker, for the report. */
  readonly covers: string;
}

/**
 * How to tell which Rotorflight Lua suite is on a card, in the order heliup
 * tries. There is no version file and no versioned directory name; the number
 * lives in a constant inside a script, and the script it lives in has moved
 * once.
 *
 * Determined by reading `luaVersion` and `LUA_VERSION` out of every
 * `release/*` tag of rotorflight/rotorflight-lua-scripts:
 *
 *   release/1.0.0 … 1.0.1   no marker at all (the 1.x `SCRIPTS/RF/` layout)
 *   release/2.0.0 (+RCs)    ui.lua: LUA_VERSION = "2.0 - 240229"
 *   release/2.1.0 … 2.2.0   ui.lua: LUA_VERSION = "2.1.0" … "2.2.0"
 *   release/2.2.1 onwards   rf2.lua: luaVersion = "2.2.1" … "2.3.0"
 *
 * `ui.lua` is checked SECOND and only because 2.0–2.2.0 have nothing else.
 * It was deleted in 2.2.1, so a card carrying both files has an old `ui.lua`
 * left behind by unzipping a new release over an old one — unzip does not
 * remove files. Reading it first would report 2.2.0 for a 2.3.0 install.
 *
 * Two things this marker cannot do, both established from upstream rather
 * than assumed:
 *
 *   - It is not derived from the release tag. `.github/workflows/release.yml`
 *     packages `make package` and names the ZIP after the tag; it never
 *     rewrites the constant. The number is whatever a human last committed,
 *     and `release/2.2.0-RC4` shipped `LUA_VERSION = "2.2.0-RC3"` — the
 *     marker has demonstrably lied.
 *   - 2.0.0's `"2.0 - 240229"` is not a version at all. It parses as nothing,
 *     and it is identical in 2.0.0-RC1, 2.0.0-RC2 and 2.0.0.
 *
 * So the marker is the best evidence a card carries, and heliup reports it as
 * evidence: corroborated when the installed files match the target byte for
 * byte, contradicted when they do not, and `unknown` — never "out of date" —
 * when it cannot be read or cannot be parsed.
 */
export const LUA_VERSION_MARKERS: readonly LuaVersionMarker[] = [
  {
    path: 'SCRIPTS/RF2/rf2.lua',
    pattern: /^[ \t]*luaVersion[ \t]*=[ \t]*"([^"]*)"/m,
    covers: 'release/2.2.1 and later',
  },
  {
    path: 'SCRIPTS/RF2/ui.lua',
    pattern: /^[ \t]*local[ \t]+LUA_VERSION[ \t]*=[ \t]*"([^"]*)"/m,
    covers: 'release/2.0.0 through release/2.2.0 (file removed in 2.2.1)',
  },
];

// ---------------------------------------------------------------------------
// heliup's own metadata
// ---------------------------------------------------------------------------

/**
 * heliup keeps its own two files in one root directory of its own, outside
 * every tree it manages.
 *
 * Deliberately NOT inside `SCRIPTS/RF2/`: the radio's identity has to survive
 * a pilot deleting and reinstalling the Lua suite by hand, and an install
 * receipt stored inside the tree it describes would be planned for deletion
 * by the very sync that reads it. EdgeTX enumerates only its own root
 * directories, so an extra one is inert.
 */
export const HELIUP_DIR = 'HELIUP';
/** Radio identity — the "SD ID file" fallback in the handoff brief, §3.2/§8. */
export const HELIUP_RADIO_FILE = 'HELIUP/radio.json';
/** What heliup last installed, and therefore what it is entitled to delete. */
export const HELIUP_RECEIPT_FILE = 'HELIUP/lua-suite.json';
