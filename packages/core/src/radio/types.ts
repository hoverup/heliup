// SPDX-License-Identifier: GPL-3.0-only

/**
 * The vocabulary the radio modules share.
 *
 * The one idea worth stating up front is `Observed<T>`. Everywhere else in
 * heliup a missing reading is `undefined`, and the version layer already
 * carries a scar from that: `tryParseVersion` returns `null` so that a
 * `=== undefined` guard cannot silently never fire, and `satisfies` returns
 * false for anything it cannot parse, which renders an unreadable version as
 * "out of date".
 *
 * An SD card makes that worse, because there are FOUR distinguishable
 * outcomes for any question you can ask it and `undefined` collapses them:
 *
 *   'read'          the file was there and made sense
 *   'absent'        heliup looked in the right place and it was not there
 *   'unreadable'    it was there and heliup could not make sense of it
 *   'not-inspected' heliup never looked
 *
 * They call for opposite responses. 'absent' for the Lua version marker on a
 * card that has an `SCRIPTS/RF2` tree means an ancient install. 'unreadable'
 * means something is corrupt or newer than heliup understands. 'not-inspected'
 * means the operator has not plugged the card in yet and the UI must not say
 * anything about it at all. Only 'read' may ever be compared against a target
 * version — the other three are `unknown`, and unknown never renders as
 * "out of date".
 *
 * The union has no accessor that flattens it to `T | undefined` on purpose:
 * callers switch on `status`, or use `isRead`, and the compiler makes them.
 */

import type { Fingerprint } from '../fingerprint/index.js';

export type Observed<T> =
  | { readonly status: 'read'; readonly value: T; readonly source: string }
  | { readonly status: 'absent'; readonly source: string }
  | { readonly status: 'unreadable'; readonly source: string; readonly detail: string }
  | { readonly status: 'not-inspected' };

export function isRead<T>(
  observed: Observed<T>,
): observed is { status: 'read'; value: T; source: string } {
  return observed.status === 'read';
}

/** Never say "out of date" about anything this returns true for. */
export function isUnknown<T>(observed: Observed<T>): boolean {
  return observed.status !== 'read';
}

export function describeObserved<T>(observed: Observed<T>, what: string): string {
  switch (observed.status) {
    case 'read':
      return `${what}: ${String(observed.value)} (from ${observed.source})`;
    case 'absent':
      return `${what}: not present (looked in ${observed.source})`;
    case 'unreadable':
      return `${what}: unknown — ${observed.source} could not be read (${observed.detail})`;
    case 'not-inspected':
      return `${what}: not inspected`;
  }
}

/**
 * Why heliup believes it is allowed to touch a file. The whole deletion
 * policy is a function of this value, so the cases are deliberately narrow
 * and the default is 'none'.
 */
export type Ownership =
  /** heliup's own receipt records writing this exact path, and the bytes still match. */
  | 'heliup-receipt'
  /** heliup wrote it, but the bytes have changed since — someone else has been here. */
  | 'heliup-receipt-modified'
  /** The card's own `COMPILE/scripts.lua` lists it, so the suite says it is part of the suite. */
  | 'suite-manifest'
  /** The version being installed contains this path; it is about to be overwritten anyway. */
  | 'target-artifact'
  /** `X.luac` beside an owned `X.lua`: the radio compiled it from a file the suite owns. */
  | 'derived-bytecode'
  /** No evidence at all. A pilot's file. Never touched, always reported. */
  | 'none';

/** Ownership values that permit deletion. Everything else is left alone. */
export const DELETABLE_OWNERSHIP: readonly Ownership[] = [
  'heliup-receipt',
  'suite-manifest',
  'derived-bytecode',
];

export function mayDelete(ownership: Ownership): boolean {
  return DELETABLE_OWNERSHIP.includes(ownership);
}

/** A file as it exists on the card right now. */
export interface InstalledFile {
  /** Canonical path, e.g. `SCRIPTS/RF2/rf2.lua`. Case as found on the card. */
  readonly path: string;
  readonly bytes: number;
  /**
   * MD5 of the contents, hex. Change detection only, and never a security
   * claim — see `crypto/md5.ts`, which says the same about its own use.
   *
   * Two decisions read it, and they are not equally forgiving, so both are
   * stated rather than the stronger claim being made for both:
   *
   *   - Ownership. A digest that does not match what heliup recorded writing
   *     downgrades a file from 'heliup-receipt' to 'heliup-receipt-modified',
   *     which REFUSES the deletion. This direction cannot fail dangerously: a
   *     collision would have to be a file the pilot edited into an MD5
   *     collision, at the same length, with the exact bytes heliup wrote.
   *   - Equality against the target, which decides `unchanged` versus
   *     `replace`. Here a collision would skip a write that should have
   *     happened. Length is compared as well, so it would have to be a
   *     length-preserving collision placed on the pilot's own card. Noted
   *     because it is the one place the digest is not purely conservative,
   *     not because it is a plausible failure.
   */
  readonly digest: string;
  readonly ownership: Ownership;
  /**
   * SHA-256 of the same bytes, as a {@link Fingerprint} — a value that LEAVES
   * this sync.
   *
   * Not a duplicate of `digest`, because the two have different jobs and only
   * one of them can be MD5. `digest` is compared against the target artifact's
   * bytes and against heliup's own receipt, inside one run, where both sides
   * move together and the collision analysis above holds. A fingerprint is
   * stored, shown to an operator, and compared against a reading taken on
   * another day by other code — which is precisely where an algorithm nobody
   * would choose today stops being a local decision.
   *
   * Costs no extra I/O: `inspectLuaSuite` already reads every file in the
   * footprint in order to digest it, and used to throw the bytes away.
   *
   * Optional because an `InstalledFile` can be constructed by a test or a
   * fixture without one; `inspectLuaSuite` always sets it.
   */
  readonly fingerprint?: Fingerprint;
}

/** A file in the version heliup is installing. */
export interface LuaSuiteFile {
  /** Canonical path relative to the SD card root, e.g. `SCRIPTS/RF2/rf2.lua`. */
  readonly path: string;
  readonly data: Uint8Array;
}

/**
 * A release of the Lua suite, unpacked. Whoever produced this — the manifest
 * artifact fetcher, or an operator handing over a ZIP — is responsible for
 * the paths being the release's own; `planLuaSync` refuses paths outside the
 * suite's known footprint rather than trusting them.
 */
export interface LuaSuiteArtifact {
  readonly version: string;
  readonly files: readonly LuaSuiteFile[];
}
