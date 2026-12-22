// SPDX-License-Identifier: GPL-3.0-only

/**
 * Full user-data backup collection from a radio SD card.
 *
 * Captures the directories holding operator setup, models, imagery, themes,
 * and widgets while never touching `/SOUNDS/`, `/LOGS/`, or `/FIRMWARE/`.
 * Read-only and deterministic: output files are always sorted by canonical
 * path, and unreadable directories/files are reported rather than dropped.
 */

import type { SdVolume } from '../transport/storage.js';
import { canonicalPath, foldPath } from './layout.js';
import { mapWithConcurrency, readFile, walkDir } from './volume.js';

/** Default top-level SD card directories included in a user-data backup. */
export const RADIO_BACKUP_DIRS = ['RADIO', 'MODELS', 'IMAGES', 'THEMES', 'WIDGETS'] as const;

const BACKUP_CONCURRENCY = 12;

export interface RadioBackupFileEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface RadioBackupCollection {
  readonly files: readonly RadioBackupFileEntry[];
  readonly totalBytes: number;
  readonly includedDirs: readonly string[];
  readonly unreadable: readonly { readonly path: string; readonly detail: string }[];
}

export interface CollectRadioBackupOptions {
  readonly dirs?: readonly string[];
  readonly onProgress?: (filesRead: number) => void;
}

/**
 * Recursively walk and read user-data directories from an EdgeTX SD card.
 * Absent directories are skipped cleanly; unreadable directories and files
 * are recorded in `unreadable`.
 */
export async function collectRadioBackup(
  volume: SdVolume,
  options: CollectRadioBackupOptions = {},
): Promise<RadioBackupCollection> {
  const dirs = options.dirs ?? RADIO_BACKUP_DIRS;
  const includedDirs: string[] = [];
  const unreadable: { path: string; detail: string }[] = [];
  const seenPaths = new Set<string>();
  const pathsToRead: string[] = [];

  for (const dir of dirs) {
    const canonicalDir = canonicalPath(dir);
    const walked = await walkDir(volume, canonicalDir);
    for (const bad of walked.unreadable) {
      unreadable.push({ path: bad.path, detail: bad.detail });
    }
    if (!walked.rootPresent) continue;
    includedDirs.push(canonicalDir);
    for (const filePath of walked.files) {
      const canonical = canonicalPath(filePath);
      const folded = foldPath(canonical);
      if (seenPaths.has(folded)) continue;
      seenPaths.add(folded);
      pathsToRead.push(canonical);
    }
  }

  pathsToRead.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let filesRead = 0;
  const outcomes = await mapWithConcurrency(pathsToRead, BACKUP_CONCURRENCY, async (path) => {
    const read = await readFile(volume, path);
    if (read.kind !== 'file') {
      return {
        ok: false as const,
        error: {
          path,
          detail: read.kind === 'absent' ? 'listed but then absent' : read.detail,
        },
      };
    }
    filesRead += 1;
    options.onProgress?.(filesRead);
    return {
      ok: true as const,
      entry: { path, data: read.data },
    };
  });

  const files: RadioBackupFileEntry[] = [];
  let totalBytes = 0;
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      unreadable.push(outcome.error);
      continue;
    }
    files.push(outcome.entry);
    totalBytes += outcome.entry.data.length;
  }

  return {
    files,
    totalBytes,
    includedDirs,
    unreadable,
  };
}
