// SPDX-License-Identifier: GPL-3.0-only

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@heliup/core';
import { IdbByteStore, IdbByteStoreCorruptError } from './byteStore.js';

let dbCounter = 0;
const freshDbName = (): string => `heliup-objects-test-${++dbCounter}`;

describe('IdbByteStore', () => {
  it('round-trips bytes under their sha256, across store instances', async () => {
    const dbName = freshDbName();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const key = await new IdbByteStore(dbName).put(bytes);
    expect(key).toBe(await sha256Hex(bytes));
    // Persistence is the point: a NEW instance over the same database reads it.
    expect(await new IdbByteStore(dbName).get(key)).toEqual(bytes);
    expect(await new IdbByteStore(dbName).has(key)).toBe(true);
  });

  it('stores identical content once — the second put lands on the same key', async () => {
    const dbName = freshDbName();
    const store = new IdbByteStore(dbName);
    const first = await store.put(new Uint8Array([7, 7, 7]));
    const second = await store.put(new Uint8Array([7, 7, 7]));
    expect(second).toBe(first);
  });

  it('answers undefined for an object it does not hold', async () => {
    const store = new IdbByteStore(freshDbName());
    expect(await store.get('0'.repeat(64))).toBeUndefined();
    expect(await store.has('0'.repeat(64))).toBe(false);
  });

  it('persists its own copy: mutating the caller’s buffer afterwards changes nothing', async () => {
    const store = new IdbByteStore(freshDbName());
    const bytes = new Uint8Array([9, 9, 9]);
    const key = await store.put(bytes);
    bytes[0] = 0;
    expect(await store.get(key)).toEqual(new Uint8Array([9, 9, 9]));
    expect(IdbByteStoreCorruptError.name).toBe('IdbByteStoreCorruptError');
  });
});
