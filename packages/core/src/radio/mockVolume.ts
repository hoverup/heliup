// SPDX-License-Identifier: GPL-3.0-only

/**
 * An `SdVolume` that behaves like the FAT filesystem on a radio's card,
 * rather than like the code under test.
 *
 * The costliest recurring bug in this project has been mocks that agree with
 * the implementation instead of the hardware — the AM32 mock kept answering
 * `DeviceInitFlash` after a reset, so nine tests encoded a bug that failed the
 * first real flash. `MemorySdVolume` in `transport/mock.ts` is a fine
 * dictionary of paths, but a radio's card is not a dictionary, and three of
 * its differences change what correct code has to do:
 *
 *   1. **Case-insensitive, case-preserving.** FatFs compares long file names
 *      through `ff_wtoupper()` on both sides
 *      (`radio/src/thirdparty/FatFs/ff.c`, lines 1901 and 2410), so
 *      `SCRIPTS/rf2.lua` and `scripts/RF2.LUA` are one file. A mock with
 *      case-sensitive keys lets heliup "install" a suite alongside the one
 *      already there and report a clean card; on real hardware the second
 *      write lands on top of the first. Directory names keep the case they
 *      were created with, which is why `list()` here returns the stored
 *      spelling and not the one the caller asked for.
 *
 *   2. **A file is not a directory.** `list()` on a file fails, `read()` on a
 *      directory fails. `SdVolume.exists()` cannot tell them apart, so the
 *      only way heliup can distinguish "absent" from "there but not what I
 *      expected" is by these failing — and `volume.ts` depends on it.
 *
 *   3. **No timestamps at all.** Nothing here exposes one, because
 *      `SdVolume` does not and because a design that needed one would be
 *      wrong: see `LUA_BYTECODE_EXT` in `layout.ts`.
 *
 * Every operation is logged, which is how a test proves the negative that
 * matters most here — that a sync wrote nothing outside the suite's
 * footprint and removed nothing it was not entitled to.
 */

import type { SdEntry, SdVolume } from '../transport/storage.js';
import { canonicalPath, foldPath } from './layout.js';

export type FatOp =
  | { readonly op: 'list'; readonly path: string }
  | { readonly op: 'read'; readonly path: string }
  | { readonly op: 'write'; readonly path: string; readonly bytes: number }
  | { readonly op: 'mkdirp'; readonly path: string }
  | { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'exists'; readonly path: string };

export interface FatSdVolumeOptions {
  /**
   * Paths whose next operation fails, keyed by canonical path (matched
   * case-insensitively). Used to prove that a failed write cancels the
   * deletions that depended on it, and that a backup that cannot be taken
   * aborts before anything is touched.
   */
  readonly failOn?: Readonly<Record<string, string>>;
}

interface FatNode {
  /** The spelling stored on the card. */
  readonly name: string;
  readonly kind: 'file' | 'dir';
  data?: Uint8Array;
}

/** In-memory FAT-alike volume. */
export class FatSdVolume implements SdVolume {
  /** key: folded canonical path -> node. The root is the empty key. */
  private readonly nodes = new Map<string, FatNode>();
  /** key: folded canonical dir path -> folded child paths, insertion ordered. */
  private readonly children = new Map<string, Set<string>>();
  readonly log: FatOp[] = [];
  private failures: Map<string, string>;

  constructor(options: FatSdVolumeOptions = {}) {
    this.nodes.set('', { name: '', kind: 'dir' });
    this.children.set('', new Set());
    this.failures = new Map(
      Object.entries(options.failOn ?? {}).map(([path, message]) => [foldPath(path), message]),
    );
  }

  /** Build a card from a path -> contents map. Strings are encoded as UTF-8. */
  static from(files: Readonly<Record<string, string | Uint8Array>>): FatSdVolume {
    const volume = new FatSdVolume();
    const encoder = new TextEncoder();
    for (const [path, contents] of Object.entries(files)) {
      volume.put(path, typeof contents === 'string' ? encoder.encode(contents) : contents);
    }
    return volume;
  }

  /** Seed a file without going through the logged/faulting write path. */
  put(path: string, data: Uint8Array): void {
    const canonical = canonicalPath(path);
    this.makeDirs(parentOf(canonical));
    const folded = foldPath(canonical);
    const existing = this.nodes.get(folded);
    if (existing?.kind === 'dir') throw new Error(`is a directory: "${canonical}"`);
    this.nodes.set(folded, { name: nameOf(canonical), kind: 'file', data: data.slice() });
    this.children.get(foldPath(parentOf(canonical)))?.add(folded);
  }

  /** Every file on the card, canonical path -> bytes, sorted. For assertions. */
  snapshot(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const [folded, node] of this.nodes) {
      if (node.kind === 'file' && node.data) out.set(this.spellingOf(folded), node.data.slice());
    }
    return new Map([...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  }

  /** Reassemble the stored spelling of a folded path, segment by segment. */
  private spellingOf(folded: string): string {
    const parts = folded === '' ? [] : folded.split('/');
    const names: string[] = [];
    let prefix = '';
    for (const part of parts) {
      prefix = prefix === '' ? part : `${prefix}/${part}`;
      names.push(this.nodes.get(prefix)?.name ?? part);
    }
    return names.join('/');
  }

  /** Arm (or re-arm) a one-shot failure on a path. */
  failNext(path: string, message: string): void {
    this.failures.set(foldPath(path), message);
  }

  private trip(path: string): void {
    const folded = foldPath(path);
    const message = this.failures.get(folded);
    if (message !== undefined) {
      this.failures.delete(folded);
      throw new Error(message);
    }
  }

  private makeDirs(path: string): void {
    const canonical = canonicalPath(path);
    if (canonical === '') return;
    const parts = canonical.split('/');
    let current = '';
    for (const part of parts) {
      const parent = current;
      current = current === '' ? part : `${current}/${part}`;
      const folded = foldPath(current);
      const existing = this.nodes.get(folded);
      if (existing === undefined) {
        this.nodes.set(folded, { name: part, kind: 'dir' });
        this.children.set(folded, new Set());
        this.children.get(foldPath(parent))?.add(folded);
      } else if (existing.kind === 'file') {
        throw new Error(`not a directory: "${current}"`);
      }
      // An existing directory keeps the spelling it was created with, exactly
      // as FAT does — creating "scripts" when "SCRIPTS" exists is a no-op.
    }
  }

  async list(path: string): Promise<SdEntry[]> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'list', path: canonical });
    this.trip(canonical);
    const node = this.nodes.get(foldPath(canonical));
    if (node === undefined) throw new Error(`no such directory: "${path}"`);
    if (node.kind === 'file') throw new Error(`not a directory: "${path}"`);
    const kids = this.children.get(foldPath(canonical)) ?? new Set<string>();
    const entries: SdEntry[] = [];
    for (const folded of kids) {
      const child = this.nodes.get(folded);
      if (child) entries.push({ name: child.name, kind: child.kind });
    }
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async read(path: string): Promise<Uint8Array> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'read', path: canonical });
    this.trip(canonical);
    const node = this.nodes.get(foldPath(canonical));
    if (node === undefined) throw new Error(`no such file: "${path}"`);
    if (node.kind === 'dir') throw new Error(`is a directory: "${path}"`);
    return (node.data ?? new Uint8Array()).slice();
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'write', path: canonical, bytes: data.length });
    this.trip(canonical);
    this.makeDirs(parentOf(canonical));
    const folded = foldPath(canonical);
    const existing = this.nodes.get(folded);
    if (existing?.kind === 'dir') throw new Error(`is a directory: "${path}"`);
    // Case-preserving: an existing file keeps the name the card stored.
    const name = existing?.name ?? nameOf(canonical);
    this.nodes.set(folded, { name, kind: 'file', data: data.slice() });
    this.children.get(foldPath(parentOf(canonical)))?.add(folded);
  }

  async mkdirp(path: string): Promise<void> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'mkdirp', path: canonical });
    this.trip(canonical);
    this.makeDirs(canonical);
  }

  async remove(path: string): Promise<void> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'remove', path: canonical });
    this.trip(canonical);
    const folded = foldPath(canonical);
    const node = this.nodes.get(folded);
    if (node === undefined) throw new Error(`no such file or directory: "${path}"`);
    if (folded === '') throw new Error('refusing to remove the volume root');
    const doomed = [folded];
    if (node.kind === 'dir') {
      for (const other of this.nodes.keys()) {
        if (other.startsWith(`${folded}/`)) doomed.push(other);
      }
    }
    for (const key of doomed) {
      this.nodes.delete(key);
      this.children.delete(key);
    }
    this.children.get(foldPath(parentOf(canonical)))?.delete(folded);
  }

  async exists(path: string): Promise<boolean> {
    const canonical = canonicalPath(path);
    this.log.push({ op: 'exists', path: canonical });
    this.trip(canonical);
    return this.nodes.has(foldPath(canonical));
  }

  /** Canonical paths of everything written since the volume was created. */
  writtenPaths(): string[] {
    return this.log.filter((entry) => entry.op === 'write').map((entry) => entry.path);
  }

  /** Canonical paths of everything removed since the volume was created. */
  removedPaths(): string[] {
    return this.log.filter((entry) => entry.op === 'remove').map((entry) => entry.path);
  }
}

function parentOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function nameOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? path : path.slice(index + 1);
}
