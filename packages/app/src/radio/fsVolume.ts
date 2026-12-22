// SPDX-License-Identifier: GPL-3.0-only

/**
 * The radio's SD card, as an {@link SdVolume}.
 *
 * The one real `SdVolume` there is. `packages/core/src/radio/` — eight modules
 * that identify an EdgeTX card, read its Lua suite, diff it against a target
 * release and apply the difference without touching the pilot's own files —
 * has been complete since M3 and had NOTHING to run against but a mock. This
 * file is the twenty lines of bridge that were missing, and until it existed
 * the entire radio half of "keep Rotorflight, EdgeTX, ExpressLRS and AM32 in
 * sync" was unreachable from the UI.
 *
 * **FAT IS CASE-INSENSITIVE AND THIS API IS NOT.** That is the whole reason
 * this file is more than a thin wrapper. `getDirectoryHandle('SCRIPTS')`
 * matches the name on disk exactly, so on a card whose directory is `Scripts`
 * it does not throw — it CREATES A SECOND ONE when `create: true`, and on FAT
 * those are the same directory, so the result depends on what the operating
 * system does with the collision. heliup would be writing the Lua suite into a
 * directory the handset may never read.
 *
 * So every path segment is resolved by LISTING the parent and matching on
 * `foldPath`, which is core's own FAT-folding rule — the same one
 * `planLuaSync` uses to decide that two artifact paths are the same file. A
 * segment that exists under any casing resolves to the name actually on the
 * card; only a segment that exists under no casing is created, and then with
 * the casing the caller asked for.
 *
 * The cost is a `list()` per segment. An SD card walk is already dominated by
 * the operator plugging it in, and correctness here is the difference between
 * a suite the handset loads and one it silently ignores.
 */

import { foldPath, type SdEntry, type SdVolume } from '@heliup/core';
import {
  HELIUP_RADIO_MARKER_DIR,
  HELIUP_RADIO_MARKER_PATTERN,
  parseHeliupRadioMarker,
} from '@heliup/upstream';

/** Split a core path into segments, tolerating leading and doubled slashes and rejecting traversal. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export class FileSystemVolumeError extends Error {
  constructor(path: string, detail: string) {
    super(`SD card path "${path}": ${detail}`);
    this.name = 'FileSystemVolumeError';
  }
}

interface CachedEntry {
  readonly name: string;
  readonly kind: 'dir' | 'file';
  readonly handle: FileSystemHandle;
}

/** Fold directory path segments into a canonical cache key (`''` for root). */
function foldedDirKey(segments: readonly string[]): string {
  return segments.map(foldPath).join('/');
}

/**
 * An `SdVolume` over a directory the operator picked with
 * `showDirectoryPicker()`.
 *
 * The handle must be opened `readwrite` for anything that writes; heliup asks
 * for that permission at pick time rather than mid-sync, because a permission
 * prompt appearing after the plan is agreed is a prompt an operator reads as
 * part of the flash rather than as a question.
 */
export class FileSystemDirectoryVolume implements SdVolume {
  private readonly dirHandles = new Map<string, FileSystemDirectoryHandle>();
  private readonly dirEntries = new Map<string, Map<string, CachedEntry>>();
  private readonly inflightEntries = new Map<string, Promise<Map<string, CachedEntry>>>();
  private cacheVersion = 0;

  constructor(private readonly root: FileSystemDirectoryHandle) {
    this.dirHandles.set('', root);
  }

  private async loadEntries(
    dirKey: string,
    handle: FileSystemDirectoryHandle,
  ): Promise<Map<string, CachedEntry>> {
    const cached = this.dirEntries.get(dirKey);
    if (cached !== undefined) return cached;
    const inflight = this.inflightEntries.get(dirKey);
    if (inflight !== undefined) return inflight;
    const version = this.cacheVersion;
    const promise = (async () => {
      const map = new Map<string, CachedEntry>();
      for await (const [name, child] of handle.entries()) {
        // Core's vocabulary is 'dir', the API's is 'directory'.
        map.set(foldPath(name), {
          name,
          kind: child.kind === 'directory' ? 'dir' : 'file',
          handle: child,
        });
      }
      // Only commit if no mutation invalidated the cache while in flight.
      if (this.cacheVersion === version) {
        this.dirEntries.set(dirKey, map);
      }
      return map;
    })();
    this.inflightEntries.set(dirKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inflightEntries.get(dirKey) === promise) {
        this.inflightEntries.delete(dirKey);
      }
    }
  }

  private invalidateDir(dirKey: string, recursive = false): void {
    this.cacheVersion += 1;
    this.dirEntries.delete(dirKey);
    this.inflightEntries.delete(dirKey);
    if (!recursive) return;
    const prefix = dirKey === '' ? '' : `${dirKey}/`;
    for (const key of this.dirHandles.keys()) {
      if (key !== '' && (key === dirKey || key.startsWith(prefix))) {
        this.dirHandles.delete(key);
      }
    }
    for (const key of this.dirEntries.keys()) {
      if (key === dirKey || key.startsWith(prefix)) {
        this.dirEntries.delete(key);
      }
    }
    for (const key of this.inflightEntries.keys()) {
      if (key === dirKey || key.startsWith(prefix)) {
        this.inflightEntries.delete(key);
      }
    }
  }

  /**
   * Resolve a directory path, honouring the card's existing casing.
   *
   * `create` applies to the WHOLE path — `mkdirp` semantics — because that is
   * what `SdVolume.write` promises ("creates missing parent directories").
   */
  private async dir(
    path: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | undefined> {
    let currentKey = '';
    let handle = this.root;
    for (const segment of segmentsOf(path)) {
      const segFolded = foldPath(segment);
      const nextKey = currentKey === '' ? segFolded : `${currentKey}/${segFolded}`;
      const cachedDir = this.dirHandles.get(nextKey);
      if (cachedDir !== undefined) {
        handle = cachedDir;
        currentKey = nextKey;
        continue;
      }
      const entries = await this.loadEntries(currentKey, handle);
      const entry = entries.get(segFolded);
      if (entry === undefined && !create) return undefined;
      if (entry !== undefined) {
        if (entry.kind !== 'dir') {
          if (!create) return undefined;
          throw new FileSystemVolumeError(path, `${entry.name} is not a directory`);
        }
        const dirHandle = entry.handle as FileSystemDirectoryHandle;
        this.dirHandles.set(nextKey, dirHandle);
        handle = dirHandle;
        currentKey = nextKey;
        continue;
      }
      try {
        const created = await handle.getDirectoryHandle(segment, { create: true });
        this.invalidateDir(currentKey, false);
        this.dirHandles.set(nextKey, created);
        handle = created;
        currentKey = nextKey;
      } catch (error) {
        if (!create) return undefined;
        throw new FileSystemVolumeError(path, message(error));
      }
    }
    return handle;
  }

  /** Split a file path into its parent directory and the file's own name. */
  private split(path: string): { readonly dir: string; readonly name: string } {
    const segments = segmentsOf(path);
    const name = segments.pop();
    if (name === undefined) throw new FileSystemVolumeError(path, 'is not a file path');
    return { dir: segments.join('/'), name };
  }

  private async fileHandle(
    path: string,
    create: boolean,
  ): Promise<FileSystemFileHandle | undefined> {
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, create);
    if (parent === undefined) return undefined;
    const parentKey = foldedDirKey(segmentsOf(dir));
    const entries = await this.loadEntries(parentKey, parent);
    const entry = entries.get(foldPath(name));
    if (entry === undefined && !create) return undefined;
    if (entry !== undefined) {
      if (entry.kind !== 'file') {
        if (!create) return undefined;
        throw new FileSystemVolumeError(path, `${entry.name} is a directory`);
      }
      return entry.handle as FileSystemFileHandle;
    }
    try {
      const created = await parent.getFileHandle(name, { create: true });
      this.invalidateDir(parentKey, false);
      return created;
    } catch (error) {
      if (!create) return undefined;
      throw new FileSystemVolumeError(path, message(error));
    }
  }

  async list(path: string): Promise<SdEntry[]> {
    const handle = await this.dir(path, false);
    // An absent directory lists as empty rather than throwing: core's `listDir`
    // distinguishes "missing" from "unreadable" and a card simply without a
    // SCRIPTS directory is the former.
    if (handle === undefined) return [];
    const entries = await this.loadEntries(foldedDirKey(segmentsOf(path)), handle);
    return [...entries.values()].map(({ name, kind }) => ({ name, kind }));
  }

  async read(path: string): Promise<Uint8Array> {
    const handle = await this.fileHandle(path, false);
    if (handle === undefined) throw new FileSystemVolumeError(path, 'no such file');
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const { dir } = this.split(path);
    const parentKey = foldedDirKey(segmentsOf(dir));
    const handle = await this.fileHandle(path, true);
    if (handle === undefined) throw new FileSystemVolumeError(path, 'could not be created');
    const writable = await handle.createWritable();
    try {
      // `slice()` detaches nothing and gives a plain ArrayBuffer; passing the
      // view directly is fine in Chrome but not in every implementation.
      await writable.write(data.slice().buffer);
    } finally {
      // Closing is what commits. A `createWritable` left open on a removable
      // volume is a partially written file the handset may still try to load.
      await writable.close();
      this.invalidateDir(parentKey, false);
    }
  }

  async mkdirp(path: string): Promise<void> {
    await this.dir(path, true);
  }

  async remove(path: string): Promise<void> {
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, false);
    if (parent === undefined) return;
    const parentKey = foldedDirKey(segmentsOf(dir));
    const nameFolded = foldPath(name);
    const entries = await this.loadEntries(parentKey, parent);
    const entry = entries.get(nameFolded);
    // Absent is the desired end state, so removing nothing is a success. Core
    // plans deletions from a listing that may be a moment stale.
    if (entry === undefined) return;
    try {
      await parent.removeEntry(entry.name, { recursive: true });
    } catch (error) {
      throw new FileSystemVolumeError(path, message(error));
    }
    const childKey = parentKey === '' ? nameFolded : `${parentKey}/${nameFolded}`;
    this.invalidateDir(parentKey, false);
    this.invalidateDir(childKey, true);
  }

  async exists(path: string): Promise<boolean> {
    const segments = segmentsOf(path);
    if (segments.length === 0) return true;
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, false);
    if (parent === undefined) return false;
    const entries = await this.loadEntries(foldedDirKey(segmentsOf(dir)), parent);
    return entries.has(foldPath(name));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read-only check for a `/HELIUP/<radio-id>` marker file on a mounted SD card.
 * Returns the matched radio ID (lowercased) or `undefined` if absent or unreadable.
 */
export async function readSdRadioMarker(volume: SdVolume): Promise<string | undefined> {
  try {
    const entries = await volume.list(HELIUP_RADIO_MARKER_DIR);
    for (const entry of entries) {
      if (entry.kind !== 'file') continue;
      const matched = parseHeliupRadioMarker(entry.name);
      if (matched !== undefined) return matched;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort write of a 0-byte `/HELIUP/<radio-id>` marker file so EdgeTX USB
 * serial (`ls /HELIUP`) can match this exact transmitter without guessing.
 * Never throws: read-only handles or permission errors silently return `false`.
 */
export async function ensureSdRadioMarker(
  volume: SdVolume,
  radioId: string,
): Promise<boolean> {
  if (!HELIUP_RADIO_MARKER_PATTERN.test(radioId)) return false;
  const markerPath = `${HELIUP_RADIO_MARKER_DIR}/${radioId.toLowerCase()}`;
  try {
    if (await volume.exists(markerPath)) return true;
    await volume.write(markerPath, new Uint8Array(0));
    return true;
  } catch {
    return false;
  }
}

/** True when this browser can open a directory at all. */
export function canMountSdCard(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/**
 * Ask the operator for the card, with write access up front.
 *
 * `readwrite` at pick time on purpose: requesting it later, after the sync
 * plan is on screen and agreed, produces a permission prompt in the middle of
 * what the operator has just been told is the writing step.
 */
export async function pickSdCard(): Promise<FileSystemDirectoryVolume | undefined> {
  if (!canMountSdCard()) {
    throw new Error(
      'this browser cannot open a directory — the SD card flow needs the File System Access API ' +
        '(Chrome or Edge on desktop)',
    );
  }
  try {
    const handle = await window.showDirectoryPicker({ id: 'heliup-radio-sd', mode: 'readwrite' });
    return new FileSystemDirectoryVolume(handle);
  } catch (error) {
    // The picker rejects with AbortError when the operator cancels, which is
    // not a fault and must not surface as one.
    if (error instanceof DOMException && error.name === 'AbortError') return undefined;
    throw error;
  }
}
