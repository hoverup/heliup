// SPDX-License-Identifier: GPL-3.0-only

/**
 * The radio's SD card, as an {@link SdVolume}, over a directory this process can
 * see.
 *
 * The SECOND real one. The browser's (`app/src/radio/fsVolume.ts`) is over the
 * File System Access API; this is over `node:fs`. `@heliup/core`'s eight radio
 * modules — identify an EdgeTX card, read its Lua suite, diff it against a
 * release, apply the difference without touching the pilot's own files — do not
 * know which they are running on, and that is the whole point of the interface.
 *
 * **THE RADIO IS READ OVER USB, NOT BY PULLING ITS CARD.** A TX15S has no
 * removable card: the handset goes into USB storage mode and appears as a
 * drive. So the directory named here is usually a mount point, not a card
 * reader, and heliup's copy says so — an operator sent looking for a slot that
 * is not there gives up on a working feature.
 *
 * ## FAT IS CASE-INSENSITIVE AND `node:fs` IS NOT
 *
 * That is the whole reason this is more than a wrapper. On a card whose
 * directory is `Scripts`, `mkdir('SCRIPTS')` does not fail on a case-sensitive
 * host — it CREATES A SECOND ONE, and heliup would write the Lua suite into a
 * directory the handset never reads. (On macOS and Windows the same call
 * succeeds against the existing one, so the bug is invisible on two of the
 * three platforms heliup runs on, which is the worst possible distribution.)
 *
 * So every path segment is resolved by LISTING the parent and matching on
 * `foldPath` — core's own FAT-folding rule, the same one `planLuaSync` uses to
 * decide two artifact paths are the same file. A segment that exists under any
 * casing resolves to the name actually on the card; only a segment that exists
 * under no casing is created, and then with the casing the caller asked for.
 *
 * The cost is a `readdir` per segment. An SD card walk is dominated by the
 * operator plugging the handset in, and correctness here is the difference
 * between a suite the radio loads and one it silently ignores.
 *
 * ## Writes are atomic per file
 *
 * `write` goes to a temporary name in the same directory and renames over the
 * target, because the volume is REMOVABLE and the operator's instinct on a long
 * operation is to unplug it. A half-written `.lua` the handset tries to compile
 * is a worse outcome than a file that was never replaced, and rename is the one
 * primitive that gives that guarantee on FAT.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { foldPath, type SdEntry, type SdVolume } from '@heliup/core';

/** Split a core path into segments, tolerating leading and doubled slashes. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export class SdVolumeError extends Error {
  constructor(path: string, detail: string) {
    super(`SD card path "${path}": ${detail}`);
    this.name = 'SdVolumeError';
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export class NodeSdVolume implements SdVolume {
  constructor(readonly root: string) {}

  /**
   * The name a child actually has on disk, whatever its casing — or undefined
   * when nothing there folds to this name.
   */
  private async existingName(parent: string, name: string): Promise<string | undefined> {
    const wanted = foldPath(name);
    let names: string[];
    try {
      names = await readdir(parent);
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw new SdVolumeError(parent, message(error));
    }
    // An exact match wins outright, so a case-sensitive filesystem that really
    // does hold both `Scripts` and `SCRIPTS` resolves to the one asked for
    // rather than to whichever `readdir` happened to return first.
    if (names.includes(name)) return name;
    return names.find((candidate) => foldPath(candidate) === wanted);
  }

  /**
   * Resolve a directory path, honouring the card's existing casing.
   *
   * `create` applies to the WHOLE path — `mkdirp` semantics — because that is
   * what `SdVolume.write` promises ("creates missing parent directories").
   */
  private async dir(path: string, create: boolean): Promise<string | undefined> {
    let current = this.root;
    for (const segment of segmentsOf(path)) {
      const actual = await this.existingName(current, segment);
      if (actual === undefined && !create) return undefined;
      current = join(current, actual ?? segment);
      if (actual === undefined) {
        try {
          await mkdir(current, { recursive: true });
        } catch (error) {
          throw new SdVolumeError(path, message(error));
        }
      }
    }
    return current;
  }

  /** Split a file path into its parent directory and the file's own name. */
  private split(path: string): { readonly dir: string; readonly name: string } {
    const segments = segmentsOf(path);
    const name = segments.pop();
    if (name === undefined) throw new SdVolumeError(path, 'is not a file path');
    return { dir: segments.join('/'), name };
  }

  private async filePath(path: string, create: boolean): Promise<string | undefined> {
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, create);
    if (parent === undefined) return undefined;
    const actual = await this.existingName(parent, name);
    return join(parent, actual ?? name);
  }

  async list(path: string): Promise<SdEntry[]> {
    const dir = await this.dir(path, false);
    // An absent directory lists as EMPTY rather than throwing: core's `listDir`
    // distinguishes "missing" from "unreadable", and a card simply without a
    // SCRIPTS directory is the former.
    if (dir === undefined) return [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw new SdVolumeError(path, message(error));
    }
    return entries.map((entry) => ({
      name: entry.name,
      // Core's vocabulary is 'dir', node's is `isDirectory()`.
      kind: entry.isDirectory() ? ('dir' as const) : ('file' as const),
    }));
  }

  async read(path: string): Promise<Uint8Array> {
    const file = await this.filePath(path, false);
    if (file === undefined) throw new SdVolumeError(path, 'no such file');
    try {
      return new Uint8Array(await readFile(file));
    } catch (error) {
      throw new SdVolumeError(path, message(error));
    }
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const file = await this.filePath(path, true);
    if (file === undefined) throw new SdVolumeError(path, 'could not be created');
    // Same directory, so the rename is within one filesystem and is atomic.
    // A cross-device rename would fall back to a copy and lose the guarantee.
    const temporary = `${file}.heliup-tmp`;
    try {
      await writeFile(temporary, data);
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new SdVolumeError(path, message(error));
    }
  }

  async mkdirp(path: string): Promise<void> {
    await this.dir(path, true);
  }

  async remove(path: string): Promise<void> {
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, false);
    if (parent === undefined) return;
    const actual = await this.existingName(parent, name);
    // Absent is the desired end state, so removing nothing is a success: core
    // plans deletions from a listing that may be a moment stale.
    if (actual === undefined) return;
    try {
      await rm(join(parent, actual), { recursive: true, force: true });
    } catch (error) {
      throw new SdVolumeError(path, message(error));
    }
  }

  async exists(path: string): Promise<boolean> {
    const segments = segmentsOf(path);
    if (segments.length === 0) return true;
    const { dir, name } = this.split(path);
    const parent = await this.dir(dir, false);
    if (parent === undefined) return false;
    return (await this.existingName(parent, name)) !== undefined;
  }
}

/**
 * Open a directory as a radio volume, refusing anything that is not one.
 *
 * A path that does not exist, or is a file, is a typo rather than a card, and
 * `mountRadio` would otherwise go on to decide it is "not an EdgeTX card" —
 * true, but a confusing thing to say about a path that is not there at all.
 */
export async function openSdVolume(path: string): Promise<NodeSdVolume> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (isEnoent(error)) throw new SdVolumeError(path, 'there is nothing at this path');
    throw new SdVolumeError(path, message(error));
  }
  if (!info.isDirectory()) {
    throw new SdVolumeError(path, 'is not a directory');
  }
  return new NodeSdVolume(path);
}
