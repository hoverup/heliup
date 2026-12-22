// SPDX-License-Identifier: GPL-3.0-only

/**
 * node's {@link EscBackupStore}: an ESC's firmware, on disk, one directory per
 * backup.
 *
 * The SHAPE lives in `@heliup/flows` because every flow that takes a backup is
 * host-free; the browser's implementation is IndexedDB and cannot leave the
 * browser. This is the half a process with a filesystem can provide.
 *
 * **The store is what stands between "the flash went wrong" and "the flash went
 * wrong and I have no way back".** `updateEscFirmware` treats a failed save as
 * a reason not to flash at all, so everything here fails loudly rather than
 * best-effort: a write that cannot be verified back off the disk throws, and
 * the flash never starts.
 *
 * ## Three binary files and a JSON sidecar, not one JSON document
 *
 * A backup is ~27 KB of application image plus a 1 KB settings page plus a
 * 32-byte name block. Base64 inside JSON would inflate it by a third and — the
 * part that matters — make the one artifact worth having unreadable by anything
 * else. `application.bin` is the bytes AM32 flashed, byte for byte; an operator
 * whose heliup install is gone can still write it back with the AM32
 * configurator. A recovery path that needs heliup to work is not much of a
 * recovery path.
 *
 * ## Written to a temporary directory and renamed into place
 *
 * Same reasoning as the registry document: a backup half-written when the
 * process dies must not be discoverable, because a partial backup that LISTS is
 * worse than no backup — it is the thing an operator would reach for.
 * `list()` therefore only ever sees complete directories.
 */

import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EscBackupStore, StoredEscBackup } from '@heliup/flows';

/** Everything about a backup that is not one of the three byte arrays. */
interface BackupSidecar {
  readonly id: string;
  readonly aircraftId: string;
  readonly escIndex: number;
  readonly takenAt: string;
  readonly startAddress: number;
  readonly signature: number;
  readonly mcu?: string;
  readonly escName?: string;
  readonly version?: string;
  readonly sha256: string;
}

const SIDECAR = 'backup.json';
const APPLICATION = 'application.bin';
const SETTINGS = 'settings.bin';
const NAME_BLOCK = 'name-block.bin';

export class EscBackupStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EscBackupStoreError';
  }
}

/**
 * A directory name that cannot escape the store.
 *
 * Backup ids are minted by heliup (`esc0-2026-08-06T…`), but the id also
 * arrives from the command line on a restore, and a `..` there would read a
 * file from anywhere on the disk and present it as an ESC image to write.
 */
function safeId(id: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id.startsWith('.')) {
    throw new EscBackupStoreError(
      `"${id}" is not a backup id heliup could have written (letters, digits, dot, dash and ` +
        'underscore only)',
    );
  }
  return id;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function parseBackupSidecar(raw: unknown, dirName: string): BackupSidecar {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new EscBackupStoreError(`backup "${dirName}": sidecar ${SIDECAR} is not a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const reqString = (key: string): string => {
    const val = obj[key];
    if (typeof val !== 'string' || val.length === 0) {
      throw new EscBackupStoreError(`backup "${dirName}": sidecar ${SIDECAR} has invalid "${key}"`);
    }
    return val;
  };
  const reqNumber = (key: string): number => {
    const val = obj[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new EscBackupStoreError(`backup "${dirName}": sidecar ${SIDECAR} has invalid "${key}"`);
    }
    return val;
  };
  const optString = (key: string): string | undefined => {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (typeof val !== 'string') {
      throw new EscBackupStoreError(`backup "${dirName}": sidecar ${SIDECAR} has invalid "${key}"`);
    }
    return val;
  };
  const mcu = optString('mcu');
  const escName = optString('escName');
  const version = optString('version');
  return {
    id: reqString('id'),
    aircraftId: reqString('aircraftId'),
    escIndex: reqNumber('escIndex'),
    takenAt: reqString('takenAt'),
    startAddress: reqNumber('startAddress'),
    signature: reqNumber('signature'),
    ...(mcu !== undefined ? { mcu } : {}),
    ...(escName !== undefined ? { escName } : {}),
    ...(version !== undefined ? { version } : {}),
    sha256: reqString('sha256'),
  };
}

export class FileEscBackupStore implements EscBackupStore {
  /** `<home>/esc-backups/<id>/`. */
  constructor(private readonly root: string) {}

  async put(backup: StoredEscBackup): Promise<void> {
    const id = safeId(backup.id);
    await mkdir(this.root, { recursive: true });
    const staging = await mkdtemp(join(this.root, '.tmp-'));
    try {
      const sidecar: BackupSidecar = {
        id: backup.id,
        aircraftId: backup.aircraftId,
        escIndex: backup.escIndex,
        takenAt: backup.takenAt,
        startAddress: backup.startAddress,
        signature: backup.signature,
        ...(backup.mcu !== undefined ? { mcu: backup.mcu } : {}),
        ...(backup.escName !== undefined ? { escName: backup.escName } : {}),
        ...(backup.version !== undefined ? { version: backup.version } : {}),
        sha256: backup.sha256,
      };
      await writeFile(join(staging, SIDECAR), `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
      await writeFile(join(staging, APPLICATION), backup.application);
      await writeFile(join(staging, SETTINGS), backup.settings);
      await writeFile(join(staging, NAME_BLOCK), backup.nameBlock);
      const destination = join(this.root, id);
      // A backup is never rewritten: the id carries the timestamp it was taken
      // at, so a collision means heliup is about to destroy a different copy of
      // an ESC's firmware. Refuse rather than overwrite.
      let exists = false;
      try {
        await stat(destination);
        exists = true;
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      if (exists) {
        throw new EscBackupStoreError(
          `backup "${id}" already exists; refusing to overwrite an existing ESC backup`,
        );
      }
      await rename(staging, destination);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof EscBackupStoreError) throw error;
      throw new EscBackupStoreError(
        `could not store the ESC backup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async list(aircraftId: string): Promise<StoredEscBackup[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw new EscBackupStoreError(
        `could not list ESC backups: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const backups: StoredEscBackup[] = [];
    for (const name of names) {
      // Skip staging directories a crash may have left behind.
      if (name.startsWith('.')) continue;
      let backup: StoredEscBackup;
      try {
        backup = await this.load(name);
      } catch (error) {
        const code = errorCode(error);
        // Plain files or incomplete directories beside backups are ignored.
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        // Permission / OS I/O errors fail loudly rather than hiding backups.
        if (code !== undefined && !(error instanceof EscBackupStoreError)) {
          throw new EscBackupStoreError(
            `could not read ESC backup "${name}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // Corrupt sidecar: log loudly so damage is visible while still listing good backups.
        console.warn(
          `[heliup] skipping unreadable ESC backup "${name}": ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (backup.aircraftId === aircraftId) backups.push(backup);
    }
    return backups.sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1));
  }

  async get(id: string): Promise<StoredEscBackup | undefined> {
    const safe = safeId(id);
    try {
      return await this.load(safe);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      if (error instanceof EscBackupStoreError) throw error;
      throw new EscBackupStoreError(
        `could not read ESC backup "${safe}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async load(id: string): Promise<StoredEscBackup> {
    const dir = join(this.root, id);
    const sidecarText = await readFile(join(dir, SIDECAR), 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(sidecarText);
    } catch (error) {
      throw new EscBackupStoreError(
        `backup "${id}": invalid JSON in ${SIDECAR}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const sidecar = parseBackupSidecar(raw, id);
    return {
      ...sidecar,
      application: new Uint8Array(await readFile(join(dir, APPLICATION))),
      settings: new Uint8Array(await readFile(join(dir, SETTINGS))),
      nameBlock: new Uint8Array(await readFile(join(dir, NAME_BLOCK))),
    };
  }
}

/** Where a home keeps its ESC backups. */
export function escBackupsPath(home: string): string {
  return join(home, 'esc-backups');
}
