// SPDX-License-Identifier: GPL-3.0-only

/**
 * The one SHA-256 in heliup.
 *
 * It lived in `@heliup/flows` (`flash/artifacts.ts`), where it hashes an
 * artifact against its manifest pin — the oldest hash-based check in the
 * project. The fingerprints in this directory need exactly the same function,
 * and `flows` depends on `core` rather than the other way round, so the
 * implementation moved DOWN to the package both can reach and `artifacts.ts`
 * re-exports it. A second implementation of a digest would be two answers to
 * "what is the sha256 of these bytes", which is the shape of bug this codebase
 * has paid for repeatedly.
 *
 * `crypto.subtle` and not a hand-rolled routine: it is present in both hosts
 * heliup runs on and needs no runtime dependency, which is what keeps
 * `@heliup/core` framework-free. (`crypto/md5.ts` IS hand-rolled, and says why:
 * `crypto.subtle` has no MD5.)
 */

/** Lowercase hex SHA-256 of the given bytes. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // `.slice()` so a Uint8Array that is a VIEW onto a larger buffer hashes its
  // own bytes rather than the whole buffer behind it. Every 4-way read in
  // heliup hands back a subarray of a scratch buffer, so this is not
  // hypothetical.
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lowercase hex SHA-256 of a string, encoded UTF-8. */
export async function sha256HexOfText(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}
