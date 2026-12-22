// SPDX-License-Identifier: GPL-3.0-only

/**
 * Getting a pilot's models off the card and back onto it.
 *
 * `MODELS/` and `RADIO/` are the only things heliup touches whose source of
 * truth is the DEVICE — there is no upstream, no version, and no way to
 * reconstruct them. So back up and restore are the only two coherent
 * operations, and "update your models" is not one (`core/radio/state.ts`).
 *
 * ## Why this downloads rather than only storing
 *
 * heliup's other device-SOT backups — a flight controller's `diff all`, an
 * ESC's settings page — live in IndexedDB, and the bench runbook is blunt about
 * what that is worth: *"IndexedDB is one Chrome profile away from gone."* It
 * tells the operator to download the FC snapshot to disk as the single most
 * important thing they do all session.
 *
 * Models are the same class of data and a larger one, so the primary
 * destination here is a FILE the operator keeps. A JSON envelope, because it
 * has to carry the digests and the unreadable list alongside the bytes, and
 * because a pilot restoring at 11pm needs one artifact rather than a directory
 * they must not reorganise.
 *
 * ## Restoring never deletes
 *
 * A model on the card that is not in the backup is left where it is. That is
 * the opposite of the Lua sync, and the difference is the source of truth: the
 * sync owns its files and can re-fetch anything it removes, while a model
 * heliup deleted is gone. See `planRadioRestore`.
 */

import {
  RADIO_STATE_EXCLUDED,
  backupRadioState,
  describeRadioRestore,
  isRead,
  planRadioRestore,
  type RadioStateBackup,
  type RadioStateFile,
} from '@heliup/core';
import type { RadioMount } from './radio.js';

/** Bumped only when the envelope's SHAPE changes, never for content. */
export const RADIO_BACKUP_FORMAT = 1;

/**
 * The on-disk envelope. Base64 rather than raw bytes because this is JSON an
 * operator may keep for years, and a format they can open and eyeball beats a
 * compact one they cannot.
 */
export interface RadioBackupFile {
  readonly format: number;
  readonly kind: 'heliup-radio-state';
  readonly takenAt: string;
  readonly board?: string;
  readonly radioName?: string;
  readonly totalBytes: number;
  /** What this backup deliberately does NOT contain, and why. */
  readonly excluded: Readonly<Record<string, string>>;
  readonly unreadable: readonly { path: string; reason: string }[];
  readonly files: readonly { path: string; digest: string; base64: string }[];
}

function toBase64(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i += 0x8000) {
    binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export class RadioBackupFormatError extends Error {
  constructor(detail: string) {
    super(`this is not a heliup radio backup: ${detail}`);
    this.name = 'RadioBackupFormatError';
  }
}

/** Read a card's models and settings, and package them for the operator to keep. */
export async function backupRadioToFile(input: {
  readonly mount: RadioMount;
  readonly onLog?: (message: string) => void;
  readonly now?: () => Date;
}): Promise<{ backup: RadioStateBackup; file: RadioBackupFile }> {
  const log = input.onLog ?? ((): void => undefined);
  const board = isRead(input.mount.card.board)
    ? input.mount.card.board.value.flavour
    : undefined;
  const backup = await backupRadioState(input.mount.volume, {
    ...(board !== undefined ? { board } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  log(
    `read ${backup.files.length} file(s), ${(backup.totalBytes / 1024).toFixed(0)} KiB` +
      (backup.unreadable.length > 0 ? ` — ${backup.unreadable.length} UNREADABLE` : ''),
  );
  // Never silent: a backup missing a model is worse than no backup because it
  // will be trusted, and this is the moment to say so rather than at restore.
  for (const bad of backup.unreadable) log(`could not read ${bad.path}: ${bad.reason}`);

  return {
    backup,
    file: {
      format: RADIO_BACKUP_FORMAT,
      kind: 'heliup-radio-state',
      takenAt: backup.takenAt,
      ...(backup.board !== undefined ? { board: backup.board } : {}),
      radioName: input.mount.radio.name,
      totalBytes: backup.totalBytes,
      excluded: RADIO_STATE_EXCLUDED,
      unreadable: backup.unreadable.map((u) => ({ path: u.path, reason: u.reason })),
      files: backup.files.map((file) => ({
        path: file.path,
        digest: file.digest,
        base64: toBase64(file.data),
      })),
    },
  };
}

/**
 * Parse a backup file the operator supplies.
 *
 * Untrusted input, like an imported FC config: it arrives from a file picker
 * and the next thing that happens is writing it onto a card. Every field is
 * checked rather than cast.
 */
export function parseRadioBackupFile(text: string): RadioStateBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new RadioBackupFormatError(error instanceof Error ? error.message : String(error));
  }
  if (typeof raw !== 'object' || raw === null) throw new RadioBackupFormatError('not an object');
  const file = raw as Partial<RadioBackupFile>;
  if (file.kind !== 'heliup-radio-state') {
    throw new RadioBackupFormatError('missing the heliup-radio-state marker');
  }
  if (file.format !== RADIO_BACKUP_FORMAT) {
    throw new RadioBackupFormatError(
      `format ${String(file.format)}, and this heliup reads ${RADIO_BACKUP_FORMAT}`,
    );
  }
  if (!Array.isArray(file.files)) throw new RadioBackupFormatError('no file list');

  const files: RadioStateFile[] = file.files.map((entry, index) => {
    if (
      typeof entry?.path !== 'string' ||
      typeof entry?.digest !== 'string' ||
      typeof entry?.base64 !== 'string'
    ) {
      throw new RadioBackupFormatError(`entry ${index} is missing path, digest or base64`);
    }
    return { path: entry.path, data: fromBase64(entry.base64), digest: entry.digest };
  });
  return {
    takenAt: typeof file.takenAt === 'string' ? file.takenAt : 'unknown',
    ...(typeof file.board === 'string' ? { board: file.board } : {}),
    files,
    totalBytes: files.reduce((sum, f) => sum + f.data.length, 0),
    unreadable: Array.isArray(file.unreadable) ? file.unreadable : [],
  };
}

export interface RestoreRadioOutcome {
  readonly written: number;
  readonly unchanged: number;
  readonly failures: readonly { path: string; reason: string }[];
}

/** Put a backup back on a card, after showing exactly what that would do. */
export async function restoreRadioFromFile(input: {
  readonly mount: RadioMount;
  readonly backup: RadioStateBackup;
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (done: number, total: number) => void;
}): Promise<RestoreRadioOutcome> {
  const log = input.onLog ?? ((): void => undefined);
  const { mount, backup } = input;

  // What is on the card now, so the plan can say "already identical" instead of
  // rewriting every model to the bytes they already hold.
  const present = new Map<string, string>();
  const current = await backupRadioState(mount.volume);
  for (const file of current.files) present.set(file.path, file.digest);

  // A card whose radio.yml could not be read has no board to check against, and
  // that is a reason to say nothing rather than to invent a mismatch.
  const board = isRead(mount.card.board) ? mount.card.board.value.flavour : undefined;
  const plan = planRadioRestore(backup, present, board !== undefined ? { board } : {});
  for (const line of describeRadioRestore(plan)) log(line);

  if (plan.blockers.length > 0) {
    throw new Error(`refusing to restore: ${plan.blockers.join('; ')}`);
  }
  for (const step of plan.steps) {
    if (step.verdict === 'refused') log(`REFUSED ${step.path}: ${step.reason ?? 'no reason'}`);
  }
  const writes = plan.steps.filter((step) => step.verdict === 'write');
  if (writes.length === 0) {
    log('every file in this backup is already on the card, byte for byte');
    return { written: 0, unchanged: plan.unchanged, failures: [] };
  }
  if (!(await input.confirm(describeRadioRestore(plan)))) {
    log('cancelled — nothing was written');
    return { written: 0, unchanged: plan.unchanged, failures: [] };
  }

  const byPath = new Map(backup.files.map((file) => [file.path, file.data]));
  const failures: { path: string; reason: string }[] = [];
  let written = 0;
  for (const [index, step] of writes.entries()) {
    const data = byPath.get(step.path);
    if (data === undefined) continue;
    try {
      // `SdVolume.write` creates missing parents itself.
      await mount.volume.write(step.path, data);
      written++;
    } catch (error) {
      // One bad model must not cost the rest. A partial restore is reported,
      // never presented as a success.
      failures.push({
        path: step.path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    input.onProgress?.(index + 1, writes.length);
  }
  log(`restored ${written}/${writes.length} file(s), ${failures.length} failed`);
  for (const failure of failures) log(`FAILED ${failure.path}: ${failure.reason}`);
  return { written, unchanged: plan.unchanged, failures };
}
