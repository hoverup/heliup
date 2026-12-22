// SPDX-License-Identifier: GPL-3.0-only

import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '@heliup/core';
import { ByteStoreCorruptError, FileByteStore, objectsPath } from './byteStore.js';

let root: string;
let store: FileByteStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'heliup-objects-'));
  store = new FileByteStore(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('FileByteStore', () => {
  it('round-trips bytes under their sha256, storing identical content once', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const key = await store.put(bytes);
    expect(key).toBe(await sha256Hex(bytes));
    expect(await store.put(new Uint8Array([1, 2, 3, 4, 5]))).toBe(key);
    expect(await readdir(root)).toEqual([key]);
    expect(await store.get(key)).toEqual(bytes);
    expect(await store.has(key)).toBe(true);
  });

  it('answers undefined for an object it does not hold', async () => {
    expect(await store.get('0'.repeat(64))).toBeUndefined();
    expect(await store.has('0'.repeat(64))).toBe(false);
  });

  it('refuses a key that is not a sha256, so an id cannot escape the store', async () => {
    await expect(store.get('../../etc/passwd')).rejects.toThrow('not a sha256 hex key');
  });

  it('THROWS on a damaged object rather than returning plausible bytes', async () => {
    // A restore built on silently wrong bytes is a second, deliberate
    // corruption; the store re-hashes on the way out so it cannot happen.
    const key = await store.put(new Uint8Array([9, 9, 9]));
    await writeFile(join(root, key), new Uint8Array([9, 9, 8]));
    await expect(store.get(key)).rejects.toBeInstanceOf(ByteStoreCorruptError);
  });

  it('names its directory beside the artifact cache, never inside it', () => {
    expect(objectsPath('/home/x/.heliup')).toBe(join('/home/x/.heliup', 'objects'));
  });
});
