// SPDX-License-Identifier: GPL-3.0-only

/**
 * node's {@link ByteStore}: content-addressed objects at `<home>/objects/<sha256>`.
 *
 * The same addressing scheme as the artifact cache and DELIBERATELY NOT the
 * same directory. `<home>/artifacts/` is a CACHE — re-fetchable upstream bytes,
 * safe to delete wholesale, filenames carrying extensions so other tools can
 * open them. This directory holds the journal's device-SOT payloads — an ESC's
 * application region is the only copy anywhere — so "clear the cache" must
 * never be able to destroy it. Different retention class, different directory.
 *
 * Writes are tmp-then-rename in the same directory (the registry's rule: a
 * half-written object must not be discoverable), and reads RE-HASH what comes
 * off the disk: a store whose name promises bytes it cannot prove it holds
 * would silently corrupt every restore built on it, so a mismatch throws
 * rather than returning plausible bytes.
 */

import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256Hex, type ByteStore } from '@heliup/core';

export class ByteStoreCorruptError extends Error {
  constructor(sha256: string, actual: string) {
    super(
      `object ${sha256.slice(0, 12)}… reads back hashing ${actual.slice(0, 12)}… — the copy on ` +
        'this disk is damaged. Nothing was returned.',
    );
    this.name = 'ByteStoreCorruptError';
  }
}

/** A key that cannot escape the store: exactly 64 lowercase hex characters. */
function safeKey(sha256: string): string {
  const key = sha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new Error(`"${sha256}" is not a sha256 hex key`);
  }
  return key;
}

export class FileByteStore implements ByteStore {
  /** `<home>/objects/<sha256>`. */
  constructor(private readonly root: string) {}

  async put(bytes: Uint8Array): Promise<string> {
    const key = await sha256Hex(bytes);
    const destination = join(this.root, key);
    try {
      await access(destination);
      return key; // Content-addressed: an existing object IS these bytes.
    } catch {
      // Not there yet; write it.
    }
    await mkdir(this.root, { recursive: true });
    const temporary = join(this.root, `.tmp-${randomBytes(6).toString('hex')}`);
    try {
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return key;
  }

  async get(sha256: string): Promise<Uint8Array | undefined> {
    const key = safeKey(sha256);
    let data: Uint8Array;
    try {
      data = new Uint8Array(await readFile(join(this.root, key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const actual = await sha256Hex(data);
    if (actual !== key) throw new ByteStoreCorruptError(key, actual);
    return data;
  }

  async has(sha256: string): Promise<boolean> {
    try {
      await access(join(this.root, safeKey(sha256)));
      return true;
    } catch {
      return false;
    }
  }
}

/** Where a home keeps the journal's content-addressed objects. */
export function objectsPath(home: string): string {
  return join(home, 'objects');
}
