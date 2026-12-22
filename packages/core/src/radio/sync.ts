// SPDX-License-Identifier: GPL-3.0-only

/**
 * Treating a radio's Lua suite as a managed package: plan, then apply.
 *
 * This is `planUpgrade`/`applyPlan` for files on an SD card, and it keeps the
 * same shape for the same reasons — the operator sees the whole diff before
 * anything happens, nothing is destroyed without a backup, and the report
 * says what actually occurred rather than what was intended. What differs is
 * the failure mode being defended against. Flashing an ESC risks the ESC.
 * Syncing an SD card risks EVERYTHING ELSE ON THE CARD, which is the pilot's
 * models, their logs, their sounds, their other people's tools — none of
 * which heliup put there and none of which it can restore.
 *
 * ## The model
 *
 * A sync is a diff between two file lists: what the suite has on the card, and
 * what the target release contains. Every path falls into exactly one of
 * seven outcomes, and three of them are "heliup will not touch this":
 *
 *   add              in the target, not on the card
 *   replace          in the target, on the card, different bytes
 *   unchanged        in the target, on the card, identical         (not touched)
 *   delete           heliup can prove the suite owns it, and the target dropped it
 *   delete-bytecode  a stale `.luac` shadowing a script being written
 *   retain           the suite owns it but someone has edited it   (not touched)
 *   foreign          no ownership evidence at all                  (not touched)
 *
 * `foreign` is the load-bearing one. The Rotorflight suite drops two single
 * files into directories it shares with the entire EdgeTX ecosystem —
 * `SCRIPTS/TOOLS/rf2.lua` and `SCRIPTS/FUNCTIONS/rf2bg.lua` — and a stock
 * TX15 card already carries `SCRIPTS/TOOLS/FlightsHistory`,
 * `SCRIPTS/TOOLS/locator_by_rssi`, `SCRIPTS/FUNCTIONS/setGyro.lua` and
 * fourteen widgets in `WIDGETS/`. An rsync-style mirror of the release's
 * directory tree — the obvious implementation, and the one the handoff brief
 * sketches — would delete every one of them. So heliup never diffs
 * directories. It diffs a set of paths against positive per-file evidence of
 * ownership, computed in `suite.ts`, and anything without evidence is listed
 * and left.
 *
 * ## Why `delete-bytecode` exists, and why it goes first
 *
 * EdgeTX compiles each script to `X.luac` beside it on first run, and
 * `luaLoadScriptFileToState()` prefers the bytecode unless the source's FAT
 * timestamp is strictly newer — "binary preferred when timestamps are equal",
 * in its own words. FAT timestamps are local time with no zone and two-second
 * resolution, `SdVolume` cannot read or set them, and the radio's clock is
 * not the host's. So heliup cannot guarantee a script it writes will beat the
 * bytecode already there. If it loses, the radio runs the OLD suite while
 * every file on the card reads as the new one, which is the exact silent
 * failure the Doctor CUJ exists to name. Deleting the bytecode removes the
 * comparison entirely.
 *
 * That is also why the phases run in this order and no other:
 *
 *   1. delete-bytecode   failing here leaves the old source with no bytecode:
 *                        the radio recompiles it and runs the old version.
 *                        Correct, just slower.
 *   2. add / replace     failing here leaves a partly-updated card, every
 *                        file of which is individually valid.
 *   3. delete            failing here leaves inert leftovers.
 *
 * Doing the writes before the bytecode deletions would invert step 1's
 * failure into "new source, old bytecode, radio runs neither coherently", so
 * a `delete-bytecode` that FAILS cancels the write it was clearing the way
 * for. And any write failure cancels phase 3 outright: the deletions are only
 * justified because the new version replaced those files, and if it did not
 * fully land, the old files are the fallback.
 *
 * ## What a plan will not do
 *
 * `planLuaSync` refuses an artifact whose paths fall outside the suite's
 * footprint, refuses one with no version marker in it (heliup would be unable
 * to recognise its own work afterwards), and `applyLuaSync` independently
 * re-checks every deletion against the footprint and against its ownership
 * before issuing it — the same two-independent-failures posture the AM32
 * flash takes, where both heliup and the ESC bootloader have to be wrong
 * before the bootloader is erased.
 */

import type { SdVolume } from '../transport/storage.js';
import {
  HELIUP_DIR,
  LUA_BYTECODE_EXT,
  LUA_SOURCE_EXT,
  LUA_SUITE_COMPILED_FLAG_FILE,
  LUA_VERSION_MARKERS,
  canonicalPath,
  extensionOf,
  foldPath,
  isUnderDir,
  replaceExtension,
} from './layout.js';
import { isSuitePath, type LuaSuiteInstallation } from './suite.js';
import { digestOf } from './volume.js';
import { mayDelete, type InstalledFile, type LuaSuiteArtifact, type Ownership } from './types.js';
import {
  writeInstallReceipt,
  type LuaInstallReceipt,
  type ReceiptFile,
} from './receipt.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class LuaSyncPlanError extends Error {
  constructor(detail: string) {
    super(`Lua suite sync plan: ${detail}`);
    this.name = 'LuaSyncPlanError';
  }
}

/** Thrown before anything is touched when a plan asks for something heliup will not do. */
export class LuaSyncRefusedError extends Error {
  constructor(detail: string) {
    super(`Lua suite sync refused: ${detail}`);
    this.name = 'LuaSyncRefusedError';
  }
}

/** Thrown before anything is touched when the destructive part of a plan cannot be backed up. */
export class LuaSyncBackupError extends Error {
  constructor(detail: string) {
    super(`Lua suite sync backup: ${detail}`);
    this.name = 'LuaSyncBackupError';
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export type LuaSyncAction =
  | 'add'
  | 'replace'
  | 'unchanged'
  | 'delete'
  | 'delete-bytecode'
  | 'retain'
  | 'foreign';

/** Actions that change the card. Everything else is in the plan to be read, not run. */
export const LUA_SYNC_MUTATING_ACTIONS: readonly LuaSyncAction[] = [
  'add',
  'replace',
  'delete',
  'delete-bytecode',
];

export interface LuaSyncEntry {
  /** Canonical path relative to the card root. */
  readonly path: string;
  readonly action: LuaSyncAction;
  readonly ownership: Ownership;
  /** Bytes to be written, or bytes currently on the card for the others. */
  readonly bytes: number;
  readonly reason: string;
}

export type LuaSyncWarningCode =
  | 'installed-version-unknown'
  | 'marker-contradicted'
  | 'artifact-marker-mismatch'
  | 'stale-version-marker'
  | 'legacy-suite-present'
  | 'no-ownership-evidence'
  | 'foreign-files'
  | 'modified-files'
  | 'overwrites-edits'
  | 'edits-indistinguishable'
  | 'unreadable-paths';

export interface LuaSyncWarning {
  readonly code: LuaSyncWarningCode;
  readonly message: string;
  readonly paths?: readonly string[];
}

export interface LuaSyncPlan {
  readonly id: string;
  readonly createdAt: string;
  readonly targetVersion: string;
  /**
   * What the card says is installed. `undefined` means unknown — which is
   * NOT the same as "older than the target" and must never be rendered that
   * way. The reading itself, with its provenance, is on the installation.
   */
  readonly currentVersion: string | undefined;
  /** Ordered by execution phase, then by path. Non-mutating entries come last. */
  readonly entries: readonly LuaSyncEntry[];
  readonly warnings: readonly LuaSyncWarning[];
  /**
   * The paths heliup examined. Everything else on the card was NOT looked at
   * and nothing in this plan says anything about it.
   */
  readonly inspectedRoots: readonly string[];
  readonly counts: Readonly<Record<LuaSyncAction, number>>;
}

const PHASE: Readonly<Record<LuaSyncAction, number>> = {
  'delete-bytecode': 0,
  add: 1,
  replace: 1,
  delete: 2,
  unchanged: 3,
  retain: 3,
  foreign: 3,
};

export interface PlanLuaSyncInput {
  readonly installed: LuaSuiteInstallation;
  readonly target: LuaSuiteArtifact;
  readonly planId?: string;
  readonly now?: () => Date;
}

/**
 * Check the artifact before it is allowed anywhere near a card.
 *
 * The suite is distributed as a ZIP that the operator or the manifest fetcher
 * unpacks, so its paths are as trustworthy as whoever produced them. Two
 * things are refused outright rather than warned about, because neither has a
 * safe interpretation:
 *
 *   - a path outside the suite's footprint. `SCRIPTS/RF2/...` and the two
 *     named single files are the whole of it; anything else is heliup
 *     writing into a stranger's directory on the pilot's card.
 *   - two paths differing only in case. On FAT they are the same file, so one
 *     would silently overwrite the other and the plan would be a lie about
 *     what landed.
 */
function validateArtifact(target: LuaSuiteArtifact): Map<string, Uint8Array> {
  if (target.files.length === 0) throw new LuaSyncPlanError('the target artifact is empty');
  const byFolded = new Map<string, Uint8Array>();
  const canonicalByFolded = new Map<string, string>();
  for (const file of target.files) {
    let path: string;
    try {
      path = canonicalPath(file.path);
    } catch (error) {
      throw new LuaSyncPlanError(error instanceof Error ? error.message : String(error));
    }
    if (!isSuitePath(path)) {
      throw new LuaSyncPlanError(
        `artifact file "${file.path}" is outside the Lua suite's footprint — heliup writes only ` +
          "into the suite's own directories and its two named files, never anywhere else on a " +
          "pilot's card",
      );
    }
    const folded = foldPath(path);
    const clash = canonicalByFolded.get(folded);
    if (clash !== undefined) {
      throw new LuaSyncPlanError(
        `artifact contains "${path}" and "${clash}", which are the same file on a FAT card`,
      );
    }
    canonicalByFolded.set(folded, path);
    byFolded.set(folded, file.data);
  }

  const markerInArtifact = LUA_VERSION_MARKERS.some((marker) =>
    byFolded.has(foldPath(marker.path)),
  );
  if (!markerInArtifact) {
    throw new LuaSyncPlanError(
      'the target artifact carries none of the files heliup reads a Lua suite version out of (' +
        LUA_VERSION_MARKERS.map((marker) => marker.path).join(', ') +
        ') — installing it would leave a card heliup could never recognise again',
    );
  }
  return byFolded;
}

/** Pull the version constant out of the artifact's own bytes, to check its label. */
function markerInsideArtifact(files: Map<string, Uint8Array>): string | null {
  for (const marker of LUA_VERSION_MARKERS) {
    const data = files.get(foldPath(marker.path));
    if (data === undefined) continue;
    const match = marker.pattern.exec(new TextDecoder('utf-8').decode(data));
    if (match && match[1] !== undefined) return match[1];
  }
  return null;
}

/**
 * Diff what is installed against what the baseline wants. Pure: no volume, no
 * clock beyond the injected one, no I/O. That is the point — an operator can
 * read the whole thing, and a test can enumerate it, without a byte reaching
 * a card.
 */
export function planLuaSync(input: PlanLuaSyncInput): LuaSyncPlan {
  const { installed, target } = input;
  const targetFiles = validateArtifact(target);
  const warnings: LuaSyncWarning[] = [];
  const entries: LuaSyncEntry[] = [];

  const installedByFolded = new Map<string, InstalledFile>();
  for (const file of installed.files) installedByFolded.set(foldPath(file.path), file);

  // --- files the target contains -------------------------------------------
  const writes: string[] = [];
  /** Pilot edits the sync is about to replace — see the note below. */
  const overwritten: string[] = [];
  /**
   * Writes that land on a file ALREADY THERE, which is the only kind that can
   * destroy anything: an `add` puts back a file the card does not have. Kept
   * apart from `writes` for the same-version branch of `edits-indistinguishable`.
   */
  const replaced: string[] = [];
  for (const [folded, data] of targetFiles) {
    const existing = installedByFolded.get(folded);
    // Keep the card's own spelling when it has one: FAT is case-preserving,
    // and rewriting a path only to change its case would be a no-op that
    // reads as a change.
    const path = existing?.path ?? canonicalOf(target, folded);
    if (existing === undefined) {
      entries.push({
        path,
        action: 'add',
        ownership: 'target-artifact',
        bytes: data.length,
        reason: `not on the card; part of ${target.version}`,
      });
      writes.push(path);
      continue;
    }
    if (existing.bytes === data.length && existing.digest === digestOf(data)) {
      entries.push({
        path,
        action: 'unchanged',
        ownership: existing.ownership,
        bytes: existing.bytes,
        reason: `already byte-identical to ${target.version}`,
      });
      continue;
    }
    // A file heliup wrote and SOMEONE HAS EDITED SINCE, or one heliup has no
    // record of writing at all, is the pilot's work — its source of truth is
    // this card and nowhere else, so heliup cannot fetch it back after
    // overwriting it. The suite itself is upstream's and always re-fetchable,
    // which is what makes that asymmetry worth a warning.
    //
    // This used to be invisible. The modified-file check below only looks at
    // files the target does NOT contain, so heliup warned about edits it was
    // DELETING and said nothing about edits it was OVERWRITING — and
    // overwriting is the common case, because a pilot edits a script that goes
    // on existing in the next release. The reason string read "differs from
    // 2.3.0", which sounds like a version difference rather than the loss of
    // somebody's work.
    //
    // Not a refusal: the operator asked to sync, and modified scripts are a
    // supported exception rather than an error. But it must be SAID, and the
    // ownership is kept rather than flattened to `target-artifact` so a caller
    // can offer to save the file first.
    const overwritesEdit =
      existing.ownership === 'heliup-receipt-modified' || existing.ownership === 'none';
    if (overwritesEdit) overwritten.push(path);
    entries.push({
      path,
      action: 'replace',
      ownership: overwritesEdit ? existing.ownership : 'target-artifact',
      bytes: data.length,
      reason: overwritesEdit
        ? `YOUR EDIT: this file differs from ${target.version} and heliup ` +
          (existing.ownership === 'none'
            ? 'has no record of writing it'
            : 'installed it but it has been edited since') +
          ' — syncing replaces it, and heliup cannot get it back'
        : `differs from ${target.version} (${existing.bytes} bytes on card, ${data.length} in target)`,
    });
    writes.push(path);
    replaced.push(path);
  }

  // --- stale bytecode beside every script being written ---------------------
  const writtenSources = new Set(
    writes.filter((path) => extensionOf(path) === LUA_SOURCE_EXT).map((path) => foldPath(path)),
  );
  for (const file of installed.files) {
    if (extensionOf(file.path) !== LUA_BYTECODE_EXT) continue;
    const source = foldPath(replaceExtension(file.path, LUA_SOURCE_EXT));
    if (!writtenSources.has(source)) continue;
    entries.push({
      path: file.path,
      action: 'delete-bytecode',
      ownership: file.ownership === 'none' ? 'derived-bytecode' : file.ownership,
      bytes: file.bytes,
      reason:
        'compiled from a script this sync replaces; EdgeTX prefers bytecode unless the source ' +
        'timestamp is strictly newer, and heliup cannot set timestamps',
    });
  }

  // --- files on the card that the target does not contain -------------------
  const foreign: string[] = [];
  const modified: string[] = [];
  const bytecodeToDelete = new Set(
    entries.filter((entry) => entry.action === 'delete-bytecode').map((entry) => foldPath(entry.path)),
  );
  for (const file of installed.files) {
    const folded = foldPath(file.path);
    if (targetFiles.has(folded) || bytecodeToDelete.has(folded)) continue;
    if (file.ownership === 'heliup-receipt-modified') {
      modified.push(file.path);
      entries.push({
        path: file.path,
        action: 'retain',
        ownership: file.ownership,
        bytes: file.bytes,
        reason:
          'heliup installed this file but its contents have changed since; it is not part of ' +
          `${target.version} and heliup will not delete an edited file`,
      });
      continue;
    }
    if (!mayDelete(file.ownership)) {
      foreign.push(file.path);
      entries.push({
        path: file.path,
        action: 'foreign',
        ownership: file.ownership,
        bytes: file.bytes,
        reason:
          'nothing shows heliup or the suite put this here; left alone and listed so a human can decide',
      });
      continue;
    }
    entries.push({
      path: file.path,
      action: 'delete',
      ownership: file.ownership,
      bytes: file.bytes,
      reason:
        file.ownership === 'heliup-receipt'
          ? `heliup installed it and ${target.version} does not contain it`
          : `the card's own suite manifest lists it and ${target.version} does not contain it`,
    });
  }

  entries.sort((a, b) => {
    const phase = (PHASE[a.action] ?? 9) - (PHASE[b.action] ?? 9);
    if (phase !== 0) return phase;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  // --- warnings -------------------------------------------------------------
  const currentVersion =
    installed.version.status === 'read' ? installed.version.value : undefined;

  if (installed.present && currentVersion === undefined) {
    warnings.push({
      code: 'installed-version-unknown',
      message:
        'a Lua suite is installed but heliup could not read a version from it: ' +
        describeVersionProblem(installed) +
        '. It is UNKNOWN, not out of date — nothing here says the card needs this sync',
    });
  }

  const changed = entries.some((entry) => entry.action === 'add' || entry.action === 'replace');
  if (currentVersion !== undefined && currentVersion === target.version && changed) {
    warnings.push({
      code: 'marker-contradicted',
      message:
        `the card's version marker reads ${currentVersion}, the version being installed, but ` +
        `${entries.filter((e) => e.action === 'add' || e.action === 'replace').length} file(s) ` +
        'differ from it. The marker is committed by hand upstream and has shipped wrong before ' +
        '(release/2.2.0-RC4 carried "2.2.0-RC3"); a half-extracted ZIP looks the same. Trust the files',
    });
  }

  const artifactMarker = markerInsideArtifact(targetFiles);
  if (artifactMarker !== null && artifactMarker !== target.version) {
    warnings.push({
      code: 'artifact-marker-mismatch',
      message:
        `the artifact is labelled ${target.version} but the version constant inside it reads ` +
        `"${artifactMarker}". After installing, heliup will read back "${artifactMarker}". ` +
        'Upstream has shipped exactly this (release/2.2.0-RC4), so it is not refused — but the ' +
        'baseline that pins this version will keep seeing a mismatch',
    });
  }

  if (installed.staleMarkers.length > 0) {
    warnings.push({
      code: 'stale-version-marker',
      message:
        'an older version marker file is still on the card, left by unzipping a release over an ' +
        'earlier one: ' +
        installed.staleMarkers.map((marker) => `${marker.path} says "${marker.raw}"`).join(', ') +
        '. heliup reads the newest scheme first, but anything else looking at this card will not',
      paths: installed.staleMarkers.map((marker) => marker.path),
    });
  }

  if (installed.legacySuitePresent) {
    warnings.push({
      code: 'legacy-suite-present',
      message:
        'a Rotorflight 1.x Lua suite (SCRIPTS/RF) is also on this card. heliup does not manage it ' +
        'and will not remove it',
    });
  }

  if (
    installed.present &&
    installed.receipt.status !== 'read' &&
    installed.suiteManifest.status !== 'read'
  ) {
    warnings.push({
      code: 'no-ownership-evidence',
      message:
        'this card carries neither a heliup install receipt nor the suite\'s own ' +
        `SCRIPTS/RF2/COMPILE/scripts.lua, so heliup cannot prove it owns anything here and will ` +
        'delete nothing. Files the new version drops will be left in place',
    });
  }

  // The common real-world card, and the one `overwrites-edits` cannot help.
  //
  // That warning names files heliup KNOWS are the pilot's — it wrote them and
  // the bytes changed (`heliup-receipt-modified`), or it has no record of them
  // at all (`none`). Both need a receipt to establish.
  //
  // A pilot who installed the suite by unzipping it — which is every existing
  // Rotorflight user — has the suite's OWN manifest and no heliup receipt. The
  // manifest proves which PATHS belong to the suite and says nothing about
  // whether the CONTENTS are stock, so heliup cannot tell an edit from an
  // ordinary version difference: in an upgrade, every replaced file differs.
  //
  // Warning per file would therefore be warning on all of them, which is the
  // cry-wolf failure that makes the warning that matters invisible. So this
  // fires ONCE, states the limitation, and points at the backup — which does
  // capture every replaced file's previous bytes regardless.
  //
  // UNLESS THE CARD IS ALREADY ON THE TARGET VERSION, and then the same
  // ignorance inverts into knowledge: there are no "ordinary version
  // differences" for an edit to hide among, so every file that differs from the
  // release IS the pilot's — and heliup can NAME them with no receipt at all.
  // Saying "cannot tell which" there would be false modesty about the one card
  // where it can, and the message's own reason ("which is what an upgrade is")
  // would be untrue.
  //
  // One exclusion, and it is not a special case for a fixture: the radio itself
  // rewrites LUA_SUITE_COMPILED_FLAG_FILE from `return false` to `return true`
  // the first time it compiles the suite. So it differs on EVERY card that has
  // ever been switched on, and naming it as the pilot's work would be a false
  // accusation on all of them — the cry-wolf failure one file wide.
  const compiledFlag = foldPath(LUA_SUITE_COMPILED_FLAG_FILE);
  const suspected = replaced.filter((path) => foldPath(path) !== compiledFlag);
  if (installed.present && installed.receipt.status !== 'read') {
    if (currentVersion === target.version && suspected.length > 0) {
      warnings.push({
        code: 'edits-indistinguishable',
        message:
          `this card already reads ${target.version}, so nothing here is a version difference: ` +
          `these ${suspected.length} file(s) differ from the release itself and are YOUR edits. ` +
          'Syncing replaces them, and heliup cannot get them back — the backup taken before the ' +
          'first write is the only copy.',
        paths: suspected,
      });
    } else if (writes.length > 0 && currentVersion !== target.version) {
      warnings.push({
        code: 'edits-indistinguishable',
        message:
          `heliup did not install the suite on this card, so it cannot tell YOUR edits from ` +
          `ordinary version differences — every one of the ${writes.length} file(s) it replaces ` +
          'differs, which is what an upgrade is. If you have customised any suite script, it ' +
          'will be replaced without being named. The backup taken before the first write ' +
          'contains all of them.',
      });
    }
  }

  if (foreign.length > 0) {
    warnings.push({
      code: 'foreign-files',
      message: `${foreign.length} file(s) under the suite's directories are not accounted for and were left alone`,
      paths: foreign,
    });
  }
  if (overwritten.length > 0) {
    warnings.push({
      code: 'overwrites-edits',
      message:
        `${overwritten.length} file(s) on this card are your own work — edited after heliup ` +
        'installed them, or never installed by heliup at all — and syncing REPLACES them. ' +
        'Their only copy is this card; save them first if you want to keep them.',
      paths: overwritten,
    });
  }
  if (modified.length > 0) {
    warnings.push({
      code: 'modified-files',
      message: `${modified.length} file(s) heliup installed have been edited since; they are retained, not deleted`,
      paths: modified,
    });
  }
  if (installed.unreadable.length > 0) {
    warnings.push({
      code: 'unreadable-paths',
      message:
        `${installed.unreadable.length} path(s) could not be read, so their contents are unknown ` +
        'rather than absent: ' +
        installed.unreadable.map((entry) => `${entry.path} (${entry.detail})`).join('; '),
      paths: installed.unreadable.map((entry) => entry.path),
    });
  }

  const counts: Record<LuaSyncAction, number> = {
    add: 0,
    replace: 0,
    unchanged: 0,
    delete: 0,
    'delete-bytecode': 0,
    retain: 0,
    foreign: 0,
  };
  for (const entry of entries) counts[entry.action] += 1;

  return {
    id: input.planId ?? `lua-sync-${target.version}`,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    targetVersion: target.version,
    currentVersion,
    entries,
    warnings,
    inspectedRoots: installed.inspectedRoots,
    counts,
  };
}

function canonicalOf(target: LuaSuiteArtifact, folded: string): string {
  for (const file of target.files) {
    const path = canonicalPath(file.path);
    if (foldPath(path) === folded) return path;
  }
  // Unreachable: `folded` always comes from the map validateArtifact built
  // out of these same files.
  throw new LuaSyncPlanError(`internal: no artifact path for ${folded}`);
}

function describeVersionProblem(installed: LuaSuiteInstallation): string {
  switch (installed.version.status) {
    case 'read':
      // Callers only reach this when the version is NOT 'read'.
      return 'it was read';
    case 'absent':
      return `no version constant found (looked in ${installed.version.source})`;
    case 'unreadable':
      return `${installed.version.source} — ${installed.version.detail}`;
    case 'not-inspected':
      return 'it was never inspected';
  }
}

export function luaSyncHasChanges(plan: LuaSyncPlan): boolean {
  return plan.entries.some((entry) => LUA_SYNC_MUTATING_ACTIONS.includes(entry.action));
}

/** The plan as lines an operator can read before agreeing to it. */
export function describeLuaSyncPlan(plan: LuaSyncPlan): string[] {
  const lines: string[] = [
    `Lua suite ${plan.currentVersion ?? 'UNKNOWN'} -> ${plan.targetVersion}`,
    `write ${plan.counts.add} new + ${plan.counts.replace} changed file(s)`,
    `remove ${plan.counts.delete} retired file(s) and ${plan.counts['delete-bytecode']} stale .luac`,
    `NOT touched: ${plan.counts.unchanged} already-identical, ${plan.counts.retain} edited, ` +
      `${plan.counts.foreign} unaccounted-for file(s)`,
    `NOT inspected at all: everything outside ${plan.inspectedRoots.join(', ')}`,
  ];
  for (const warning of plan.warnings) lines.push(`! ${warning.code}: ${warning.message}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface LuaSyncBackup {
  readonly planId: string;
  readonly takenAt: string;
  /** Previous contents of every file the sync replaces or deletes. */
  readonly files: readonly { readonly path: string; readonly data: Uint8Array }[];
}

export type LuaSyncStatus = 'done' | 'skipped' | 'failed';

export interface LuaSyncFileResult {
  readonly path: string;
  readonly action: LuaSyncAction;
  readonly status: LuaSyncStatus;
  readonly detail?: string;
}

export interface LuaSyncReport {
  readonly planId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly version: string;
  /** True only when every mutating entry completed. */
  readonly ok: boolean;
  readonly results: readonly LuaSyncFileResult[];
  /** Files whose previous contents were handed to the backup sink. */
  readonly backedUp: number;
  readonly receiptWritten: boolean;
  readonly notes: readonly string[];
}

export interface ApplyLuaSyncOptions {
  /**
   * Called ONCE with the previous contents of everything the sync will
   * destroy, before a single byte is written. Throwing aborts the sync with
   * the card untouched. Required whenever the plan replaces or deletes
   * anything: heliup does not destroy a pilot's file without handing a copy
   * to someone who can keep it.
   *
   * Stale `.luac` files are excluded deliberately — bytecode is derived from
   * the source sitting next to it and the radio regenerates it on next start,
   * so backing it up would only fill the archive.
   */
  readonly backup?: (artifact: LuaSyncBackup) => Promise<void> | void;
  readonly onProgress?: (done: number, total: number, path: string) => void;
  readonly now?: () => Date;
  /** Recorded in the receipt so a rollback can find the baseline this came from. */
  readonly baselineId?: string;
}

/**
 * Independent re-check of everything the plan asks for, run before the first
 * write.
 *
 * `planLuaSync` already refuses these, so reaching any of them means the plan
 * did not come from `planLuaSync` or was edited on the way here. Both are
 * possible — a plan is a plain object that crosses a UI — and this is the
 * cheapest place to make being wrong take two independent failures instead of
 * one.
 */
function refuseUnsafePlan(plan: LuaSyncPlan): void {
  for (const entry of plan.entries) {
    if (entry.action !== 'delete' && entry.action !== 'delete-bytecode') continue;
    if (isUnderDir(entry.path, HELIUP_DIR)) {
      throw new LuaSyncRefusedError(`"${entry.path}" is heliup's own metadata, not suite content`);
    }
    if (!isSuitePath(entry.path)) {
      throw new LuaSyncRefusedError(
        `"${entry.path}" is outside the Lua suite's footprint; heliup deletes nothing there`,
      );
    }
    if (entry.action === 'delete' && !mayDelete(entry.ownership)) {
      throw new LuaSyncRefusedError(
        `"${entry.path}" is marked ${entry.ownership}; heliup deletes only files it can show the ` +
          'suite owns',
      );
    }
  }
  for (const entry of plan.entries) {
    if (entry.action !== 'add' && entry.action !== 'replace') continue;
    if (!isSuitePath(entry.path)) {
      throw new LuaSyncRefusedError(
        `"${entry.path}" is outside the Lua suite's footprint; heliup writes nothing there`,
      );
    }
  }
}

/**
 * Run a plan against a card.
 *
 * Backup first, then the three phases in the order the module comment
 * justifies. Individual failures are collected rather than thrown: a sync
 * that stops halfway through its writes is no safer than one that finishes
 * them, and the report has to name every file either way. The one thing a
 * failure does change is what runs next — see the phase rules.
 */
export async function applyLuaSync(
  volume: SdVolume,
  plan: LuaSyncPlan,
  target: LuaSuiteArtifact,
  options: ApplyLuaSyncOptions = {},
): Promise<LuaSyncReport> {
  const startedAt = (options.now?.() ?? new Date()).toISOString();
  refuseUnsafePlan(plan);

  if (target.version !== plan.targetVersion) {
    throw new LuaSyncRefusedError(
      `plan targets ${plan.targetVersion} but the artifact supplied is ${target.version}`,
    );
  }
  const targetFiles = validateArtifact(target);

  const mutating = plan.entries.filter((entry) =>
    LUA_SYNC_MUTATING_ACTIONS.includes(entry.action),
  );
  const destructive = plan.entries.filter(
    (entry) => entry.action === 'replace' || entry.action === 'delete',
  );

  // --- backup ---------------------------------------------------------------
  let backedUp = 0;
  if (destructive.length > 0) {
    if (options.backup === undefined) {
      throw new LuaSyncBackupError(
        `this plan replaces or deletes ${destructive.length} file(s) and no backup sink was ` +
          'supplied; heliup does not destroy a file it cannot hand a copy of to someone first',
      );
    }
    const files: { path: string; data: Uint8Array }[] = [];
    for (const entry of destructive) {
      try {
        files.push({ path: entry.path, data: await volume.read(entry.path) });
      } catch (error) {
        throw new LuaSyncBackupError(
          `could not read "${entry.path}" to back it up (${
            error instanceof Error ? error.message : String(error)
          }); nothing has been changed`,
        );
      }
    }
    // Throwing here aborts with the card untouched, exactly as applyPlan
    // aborts an action whose backup() throws.
    await options.backup({ planId: plan.id, takenAt: startedAt, files });
    backedUp = files.length;
  }

  // --- run ------------------------------------------------------------------
  const results: LuaSyncFileResult[] = [];
  const notes: string[] = [];
  let done = 0;
  const total = mutating.length;
  const report = (path: string, action: LuaSyncAction, status: LuaSyncStatus, detail?: string) => {
    results.push({ path, action, status, ...(detail !== undefined ? { detail } : {}) });
    done += 1;
    options.onProgress?.(done, total, path);
  };

  // Phase 1: stale bytecode. A failure here blocks the paired source write.
  const blockedSources = new Set<string>();
  for (const entry of plan.entries) {
    if (entry.action !== 'delete-bytecode') continue;
    try {
      await volume.remove(entry.path);
      report(entry.path, entry.action, 'done');
    } catch (error) {
      blockedSources.add(foldPath(replaceExtension(entry.path, LUA_SOURCE_EXT)));
      report(
        entry.path,
        entry.action,
        'failed',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Phase 2: writes.
  let writeFailures = 0;
  for (const entry of plan.entries) {
    if (entry.action !== 'add' && entry.action !== 'replace') continue;
    if (blockedSources.has(foldPath(entry.path))) {
      writeFailures += 1;
      report(
        entry.path,
        entry.action,
        'skipped',
        'its stale .luac could not be removed; writing a new script under old bytecode would ' +
          'leave the radio running the old version',
      );
      continue;
    }
    const data = targetFiles.get(foldPath(entry.path));
    if (data === undefined) {
      writeFailures += 1;
      report(entry.path, entry.action, 'failed', 'not present in the artifact supplied');
      continue;
    }
    try {
      await volume.write(entry.path, data);
      report(entry.path, entry.action, 'done');
    } catch (error) {
      writeFailures += 1;
      report(
        entry.path,
        entry.action,
        'failed',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Phase 3: deletions, only if every write landed.
  const deletions = plan.entries.filter((entry) => entry.action === 'delete');
  if (writeFailures > 0 && deletions.length > 0) {
    notes.push(
      `${deletions.length} deletion(s) were skipped because ${writeFailures} file(s) did not ` +
        'write: the retired files are the only fallback left on this card',
    );
    for (const entry of deletions) {
      report(entry.path, entry.action, 'skipped', 'a write failed earlier in this sync');
    }
  } else {
    for (const entry of deletions) {
      try {
        await volume.remove(entry.path);
        report(entry.path, entry.action, 'done');
      } catch (error) {
        report(
          entry.path,
          entry.action,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  // --- receipt --------------------------------------------------------------
  const failed = new Set(
    results.filter((result) => result.status !== 'done').map((result) => foldPath(result.path)),
  );
  // The receipt claims exactly the files heliup can vouch for right now: the
  // target's files that are on the card with the right bytes, whether this
  // run wrote them or found them already correct.
  //
  // `retain`ed files — ones heliup installed and someone has since edited —
  // are deliberately NOT carried forward. heliup no longer knows what is in
  // them, so it has nothing true to record, and dropping them costs nothing:
  // without an entry the next inspection classes them as unaccounted-for,
  // which lands them in the same place, reported and untouched.
  //
  // A receipt IS written after a partial run, and it still carries the target
  // version. That is safe only because nothing reads the version from here:
  // `inspectLuaSuite` takes it from the card's own marker, which on a run
  // where the marker file failed to write is still the OLD version. The
  // receipt's job is to say which files heliup owns, and after a partial run
  // that answer is "the ones that landed" — which is exactly what this
  // records.
  const receiptFiles = new Map<string, ReceiptFile>();
  for (const entry of plan.entries) {
    if (entry.action !== 'add' && entry.action !== 'replace' && entry.action !== 'unchanged') {
      continue;
    }
    if (failed.has(foldPath(entry.path))) continue;
    const data = targetFiles.get(foldPath(entry.path));
    if (data === undefined) continue;
    receiptFiles.set(foldPath(entry.path), {
      path: entry.path,
      bytes: data.length,
      digest: digestOf(data),
    });
  }
  const receipt: LuaInstallReceipt = {
    schemaVersion: 1,
    version: target.version,
    installedAt: startedAt,
    ...(options.baselineId !== undefined ? { baselineId: options.baselineId } : {}),
    files: [...receiptFiles.values()],
  };
  let receiptWritten = false;
  try {
    await writeInstallReceipt(volume, receipt);
    receiptWritten = true;
  } catch (error) {
    notes.push(
      `the install receipt could not be written (${
        error instanceof Error ? error.message : String(error)
      }); the next sync will have less evidence of what heliup owns and will delete less`,
    );
  }

  return {
    planId: plan.id,
    startedAt,
    finishedAt: (options.now?.() ?? new Date()).toISOString(),
    version: target.version,
    ok: results.every((result) => result.status === 'done'),
    results,
    backedUp,
    receiptWritten,
    notes,
  };
}
