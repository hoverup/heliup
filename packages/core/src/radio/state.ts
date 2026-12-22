// SPDX-License-Identifier: GPL-3.0-only

/**
 * The pilot's own work on a radio, and the only two things heliup may do to it.
 *
 * ## Source of truth decides the operations
 *
 * Everything heliup manages falls into one of two kinds, and the kind is
 * decided by where the authoritative copy lives:
 *
 * | source of truth | what heliup can offer | what "rollback" means |
 * | --- | --- | --- |
 * | **upstream** | resolve a version → fetch → verify → install | install a different version |
 * | **the device** | back up → restore | restore an earlier backup |
 *
 * Two corollaries do all the work. Something whose source of truth is upstream
 * **never needs backing up** — heliup can always fetch it again, which is why
 * `planLuaSync` deletes its own files without ceremony and why a firmware
 * rollback is just a different artifact. And something whose source of truth is
 * the device **can never be upgraded** — there is no version to resolve and
 * nowhere to fetch from, so offering an "update" would be offering to invent
 * the pilot's data.
 *
 * Rotorflight firmware, the Lua suite, EdgeTX firmware and AM32 builds are all
 * upstream. A flight controller's `diff all`, an ESC's settings page, and
 * **everything in this module** are the device's.
 *
 * ## What this module covers, and what it deliberately does not
 *
 * `MODELS/` and `RADIO/` exist nowhere but on the radio that wrote them. A
 * model is years of setup — mixes, curves, rates, telemetry screens, logical
 * switches — and there is no upstream, no version and no way to reconstruct it.
 * Losing it is the worst data loss heliup's users can suffer, and until now
 * heliup protected it not at all: it snapshots a flight controller before every
 * flash and an ESC's settings before every write, and took nothing whatsoever
 * before touching a radio card.
 *
 * The code already knew — `layout.ts` says "MODELS, LOGS and SOUNDS are the
 * pilot's own work" and the sync engine correctly refuses to write there. It
 * simply had no way to say that unwritable and irreplaceable are different
 * problems.
 *
 * NOT covered, and each for a reason rather than by omission:
 *
 * - `SOUNDS/` — upstream ships a sound pack per language, so most of it is
 *   fetchable. A pilot's *added* sounds are theirs, but heliup cannot tell the
 *   two apart without the pack to compare against, and a backup that silently
 *   includes 747 upstream files is a backup nobody will keep.
 * - `THEMES/`, `IMAGES/`, `LAYOUTS/` — same problem, same reason.
 * - `LOGS/`, `SCREENSHOTS/` — written by the radio and genuinely disposable.
 *   Backing up telemetry logs would bury the models in the thing that matters.
 * - `SCRIPTS/`, `WIDGETS/` — upstream's, and the Lua sync already owns them.
 *
 * Those exclusions are stated in {@link RADIO_STATE_EXCLUDED} rather than left
 * implicit, because "heliup backed up my radio" must not be heard as a claim
 * about files it never read.
 */

import { canonicalPath, isUnderDir } from './layout.js';
import { digestOf, readFile, walkDir } from './volume.js';
import type { SdVolume } from '../transport/storage.js';

/**
 * Paths whose only copy is on the radio.
 *
 * `RADIO/` holds `radio.yml` (every global setting, plus the board name heliup
 * identifies the card by) and the model-list index. `MODELS/` holds the models.
 */
export const RADIO_STATE_DIRS = ['RADIO', 'MODELS'] as const;

/**
 * What a radio-state backup does NOT contain, and why — carried with the
 * backup so a restore can say what it will not put back.
 */
export const RADIO_STATE_EXCLUDED: Readonly<Record<string, string>> = {
  SOUNDS: 'upstream ships a sound pack per language; heliup cannot tell your additions from theirs',
  THEMES: 'upstream ships these; a pilot-modified theme is not distinguishable without the pack',
  IMAGES: 'upstream ships these',
  LAYOUTS: 'upstream ships these',
  LOGS: 'written by the radio and disposable',
  SCREENSHOTS: 'written by the radio and disposable',
  SCRIPTS: "upstream's, and the Lua sync owns this tree",
  WIDGETS: "upstream's, and the Lua sync owns this tree",
};

export interface RadioStateFile {
  /** Canonical path relative to the card root, e.g. `MODELS/model01.yml`. */
  readonly path: string;
  readonly data: Uint8Array;
  /**
   * Change-detection digest, from `digestOf` — the same MD5 the sync engine
   * uses. NOT a security property and not the sha256 an artifact carries: the
   * question here is only "is the file on the card the one in the backup", and
   * the answer is checked against a file heliup itself wrote.
   */
  readonly digest: string;
}

export interface RadioStateBackup {
  readonly takenAt: string;
  /** `radio.yml`'s `board:`, when it was readable — a restore checks it. */
  readonly board?: string;
  readonly files: readonly RadioStateFile[];
  readonly totalBytes: number;
  /** Paths that could not be read, with the reason. Never silently dropped. */
  readonly unreadable: readonly { path: string; reason: string }[];
}

/** True when a path is the pilot's own work rather than something upstream ships. */
export function isRadioStatePath(path: string): boolean {
  const canonical = canonicalPath(path);
  return RADIO_STATE_DIRS.some((dir) => isUnderDir(canonical, dir));
}

/**
 * Read every file whose only copy is on this card.
 *
 * A file that cannot be read is RECORDED, never skipped. A backup missing a
 * model is worse than no backup, because it will be trusted — and the one
 * moment a pilot reads the file list is when something has already gone wrong.
 */
export async function backupRadioState(
  volume: SdVolume,
  options: { readonly now?: () => Date; readonly board?: string } = {},
): Promise<RadioStateBackup> {
  const takenAt = (options.now?.() ?? new Date()).toISOString();
  const files: RadioStateFile[] = [];
  const unreadable: { path: string; reason: string }[] = [];
  let totalBytes = 0;

  for (const dir of RADIO_STATE_DIRS) {
    const walk = await walkDir(volume, dir);
    // A directory heliup could not enumerate has UNKNOWN contents, not empty
    // ones — `walkDir` draws that distinction and this must not flatten it.
    for (const bad of walk.unreadable) {
      unreadable.push({ path: bad.path, reason: bad.detail });
    }
    // An absent root is a legitimate state (a fresh card has no MODELS), so it
    // is not an error. It is also not a backup of anything.
    if (!walk.rootPresent) continue;
    for (const path of walk.files) {
      const read = await readFile(volume, path);
      if (read.kind === 'file') {
        files.push({ path: canonicalPath(path), data: read.data, digest: digestOf(read.data) });
        totalBytes += read.data.length;
        continue;
      }
      unreadable.push({
        path: canonicalPath(path),
        reason: read.kind === 'absent' ? 'vanished between listing and reading' : read.detail,
      });
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    takenAt,
    ...(options.board !== undefined ? { board: options.board } : {}),
    files,
    totalBytes,
    unreadable,
  };
}

export type RadioRestoreVerdict = 'write' | 'unchanged' | 'refused';

export interface RadioRestoreStep {
  readonly path: string;
  readonly verdict: RadioRestoreVerdict;
  readonly bytes: number;
  /** Why, when the verdict is `refused`. */
  readonly reason?: string;
}

export interface RadioRestorePlan {
  readonly steps: readonly RadioRestoreStep[];
  readonly writes: number;
  readonly unchanged: number;
  readonly refusals: number;
  /** Blocking problems with the backup as a whole. Non-empty means do not run. */
  readonly blockers: readonly string[];
}

/**
 * Work out what restoring this backup would do, before doing any of it.
 *
 * **Restoring never deletes.** A model on the card that is not in the backup is
 * left exactly where it is. That is deliberate and it is the opposite of the
 * Lua sync, and the difference is the source of truth: the sync owns its files
 * and can re-fetch anything it removes, while a model heliup deleted is gone
 * for good. A restore that only ever adds and overwrites can be wrong; one that
 * deletes can be unrecoverable.
 */
export function planRadioRestore(
  backup: RadioStateBackup,
  present: ReadonlyMap<string, string>,
  options: { readonly board?: string } = {},
): RadioRestorePlan {
  const blockers: string[] = [];
  if (backup.files.length === 0) {
    blockers.push('this backup contains no files');
  }
  // Another radio's models are not a merge conflict, they are a different
  // aircraft's setup on this handset.
  if (
    backup.board !== undefined &&
    options.board !== undefined &&
    backup.board.toLowerCase() !== options.board.toLowerCase()
  ) {
    blockers.push(
      `this backup was taken from a ${backup.board} and this card is a ${options.board}`,
    );
  }

  const steps: RadioRestoreStep[] = backup.files.map((file) => {
    if (!isRadioStatePath(file.path)) {
      // Only reachable from a hand-edited or corrupted backup, and worth
      // catching: these paths are written blind onto a card.
      return {
        path: file.path,
        verdict: 'refused' as const,
        bytes: file.data.length,
        reason: 'outside MODELS/ and RADIO/, which is all a radio-state backup may write',
      };
    }
    const existing = present.get(canonicalPath(file.path));
    if (existing === file.digest) {
      return { path: file.path, verdict: 'unchanged' as const, bytes: file.data.length };
    }
    return { path: file.path, verdict: 'write' as const, bytes: file.data.length };
  });

  return {
    steps,
    writes: steps.filter((s) => s.verdict === 'write').length,
    unchanged: steps.filter((s) => s.verdict === 'unchanged').length,
    refusals: steps.filter((s) => s.verdict === 'refused').length,
    blockers,
  };
}

/** One line per step, for a confirmation an operator will actually read. */
export function describeRadioRestore(plan: RadioRestorePlan): string[] {
  const lines = [
    `${plan.writes} file(s) to write, ${plan.unchanged} already identical.`,
    'Models on the card that are NOT in this backup are left alone — a restore never deletes.',
  ];
  if (plan.refusals > 0) {
    lines.push(`${plan.refusals} entr(y/ies) REFUSED — see the log.`);
  }
  for (const blocker of plan.blockers) lines.push(`BLOCKER: ${blocker}`);
  return lines;
}
