// SPDX-License-Identifier: GPL-3.0-only

/**
 * Reading an `SdVolume` without losing information.
 *
 * `SdVolume` is a deliberately small interface — list, read, write, mkdirp,
 * remove, exists — and it has no `stat`. That has two consequences this
 * module exists to handle honestly.
 *
 * First, `exists()` cannot tell a file from a directory, and `list()` on a
 * file throws exactly like `list()` on a missing path. So "there is nothing
 * here" and "there is something here I could not read" arrive as the same
 * exception. Every helper below therefore checks `exists()` first and only
 * then attempts the operation, so an exception AFTER a positive `exists()` is
 * reported as `error`, not as `absent`. Collapsing the two would let a card
 * that is failing to read look like a card with no Lua suite on it, and
 * heliup would cheerfully offer to install one.
 *
 * Second, there is no modification time, anywhere. Nothing in this package
 * may be built on file timestamps — see `LUA_BYTECODE_EXT` in `layout.ts` for
 * what that costs.
 */

import type { SdEntry, SdVolume } from '../transport/storage.js';
import { md5Hex } from '../crypto/md5.js';
import { canonicalPath } from './layout.js';

export type ReadFileResult =
  | { readonly kind: 'file'; readonly data: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly detail: string };

export type ListDirResult =
  | { readonly kind: 'dir'; readonly entries: readonly SdEntry[] }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly detail: string };

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readFile(volume: SdVolume, path: string): Promise<ReadFileResult> {
  const target = canonicalPath(path);
  let present: boolean;
  try {
    present = await volume.exists(target);
  } catch (error) {
    return { kind: 'error', detail: detailOf(error) };
  }
  if (!present) return { kind: 'absent' };
  try {
    return { kind: 'file', data: await volume.read(target) };
  } catch (error) {
    // exists() said yes, so this is a directory or a read failure — either
    // way heliup looked and could not make sense of it.
    return { kind: 'error', detail: detailOf(error) };
  }
}

/**
 * Decode as UTF-8. Every file heliup parses off a card (Lua sources,
 * radio.yml, the SD version marker, its own JSON) is UTF-8 or a subset of it.
 * A byte-order mark is stripped: Windows tooling adds one, and the pilot who
 * edited a script in Notepad should not become an unreadable card.
 */
export function decodeText(data: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(data);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export async function readTextFile(
  volume: SdVolume,
  path: string,
): Promise<
  | { readonly kind: 'file'; readonly text: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly detail: string }
> {
  const result = await readFile(volume, path);
  if (result.kind !== 'file') return result;
  try {
    return { kind: 'file', text: decodeText(result.data) };
  } catch (error) {
    return { kind: 'error', detail: detailOf(error) };
  }
}

export async function listDir(volume: SdVolume, path: string): Promise<ListDirResult> {
  const target = canonicalPath(path);
  let present: boolean;
  try {
    present = await volume.exists(target);
  } catch (error) {
    return { kind: 'error', detail: detailOf(error) };
  }
  if (!present) return { kind: 'absent' };
  try {
    return { kind: 'dir', entries: await volume.list(target) };
  } catch (error) {
    return { kind: 'error', detail: detailOf(error) };
  }
}

export interface WalkResult {
  /** Canonical file paths, sorted, with the case the card actually stores. */
  readonly files: readonly string[];
  /** Directories heliup could not enumerate. Their contents are UNKNOWN, not empty. */
  readonly unreadable: readonly { readonly path: string; readonly detail: string }[];
  /** False when the root itself was not there. */
  readonly rootPresent: boolean;
}

/**
 * A directory cannot nest deeper than this before heliup gives up. FAT itself
 * imposes no limit and `SdVolume` has no cycle to trip over, but a volume
 * implementation that reports a directory as its own child would otherwise
 * hang the browser tab. Reported as an unreadable directory, so the caller
 * still sees that something was not enumerated.
 */
export const MAX_WALK_DEPTH = 24;

/** Recursively list every file under `root`. */
export async function walkDir(volume: SdVolume, root: string): Promise<WalkResult> {
  const files: string[] = [];
  const unreadable: { path: string; detail: string }[] = [];
  const start = canonicalPath(root);

  const first = await listDir(volume, start);
  if (first.kind === 'absent') return { files: [], unreadable: [], rootPresent: false };
  if (first.kind === 'error') {
    return { files: [], unreadable: [{ path: start, detail: first.detail }], rootPresent: true };
  }

  const queue: { path: string; entries: readonly SdEntry[]; depth: number }[] = [
    { path: start, entries: first.entries, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of current.entries) {
      const child = current.path === '' ? entry.name : `${current.path}/${entry.name}`;
      if (entry.kind === 'file') {
        files.push(child);
        continue;
      }
      if (current.depth + 1 > MAX_WALK_DEPTH) {
        unreadable.push({ path: child, detail: `nested deeper than ${MAX_WALK_DEPTH} levels` });
        continue;
      }
      const listed = await listDir(volume, child);
      if (listed.kind === 'dir') {
        queue.push({ path: child, entries: listed.entries, depth: current.depth + 1 });
      } else if (listed.kind === 'error') {
        unreadable.push({ path: child, detail: listed.detail });
      }
      // 'absent' between the list and the descent means the card changed
      // under us; nothing to record, and nothing was assumed about it.
    }
  }

  files.sort();
  return { files, unreadable, rootPresent: true };
}

/** Change-detection digest. See `InstalledFile.digest` for why MD5 is acceptable here. */
export function digestOf(data: Uint8Array): string {
  return md5Hex(data);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Run an async mapper over `items` with at most `limit` in-flight calls. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}
