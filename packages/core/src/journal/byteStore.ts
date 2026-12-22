// SPDX-License-Identifier: GPL-3.0-only

/**
 * The content-addressed byte store journal entries keep their binary payloads
 * in.
 *
 * AN INTERFACE, because where bytes can live is the one thing about the
 * journal that is host-shaped: the browser answers with IndexedDB, a process
 * answers with files under `<home>/objects/<sha256>`. The addressing is the
 * contract — `put` returns the sha256 of what it stored, the same bytes are
 * stored ONCE however many entries reference them, and `get(hash)` either
 * returns bytes that hash to `hash` or nothing. An implementation that could
 * return different bytes under a hash would silently corrupt every restore
 * built on it, which is why the hosts' implementations re-hash on read.
 *
 * This is NOT the artifact cache. That is a CACHE of re-fetchable upstream
 * bytes — safe to delete wholesale, keyed for other tools' benefit with file
 * extensions. This store holds device-SOT state (an ESC's application region
 * is the only copy anywhere), so the two must not share a directory: "clear
 * the cache" must never be a data-loss operation.
 */

import { sha256Hex } from '../fingerprint/index.js';

export interface ByteStore {
  /** Store the bytes (once — the same content is never duplicated) and return their sha256 hex. */
  put(bytes: Uint8Array): Promise<string>;
  /** The bytes stored under this hash, or undefined. Implementations verify the hash on the way out. */
  get(sha256: string): Promise<Uint8Array | undefined>;
  has(sha256: string): Promise<boolean>;
}

/** In-memory store for tests and as a last-resort default. Not persistence. */
export class MemoryByteStore implements ByteStore {
  private readonly objects = new Map<string, Uint8Array>();

  /** How many distinct objects are held — what a dedupe test asserts on. */
  get size(): number {
    return this.objects.size;
  }

  async put(bytes: Uint8Array): Promise<string> {
    const hex = await sha256Hex(bytes);
    if (!this.objects.has(hex)) this.objects.set(hex, bytes.slice());
    return hex;
  }

  async get(sha256: string): Promise<Uint8Array | undefined> {
    return this.objects.get(sha256)?.slice();
  }

  async has(sha256: string): Promise<boolean> {
    return this.objects.has(sha256);
  }
}
