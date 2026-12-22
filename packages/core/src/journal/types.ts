// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE JOURNAL: one append-only history per device per facet, content-addressed.
 *
 * `docs/data-model.md` §2 names journalling every iteration as the backbone of
 * the store, and this is that backbone. Nothing in a journal is ever edited or
 * dropped; every state a device has been observed in, and every state heliup
 * put it in, is an entry. "Put it back" is picking an entry; "what changed" is
 * diffing two; "somebody else's tool was here" is a `cause: 'observed'` entry
 * appearing between two of heliup's own.
 *
 * ## The entry is `(when, facet, fingerprint, content-or-ref, cause, provenance)`
 *
 * The FINGERPRINT is the entry's identity. Two entries with one fingerprint are
 * ONE STATE OBSERVED TWICE — both observations are recorded (each is a fact
 * about a moment), the bytes are stored once, and {@link JournalState} is how
 * the API says "same state" instead of presenting duplicates.
 *
 * ## Content is addressed by hash, and stored once
 *
 * An entry never carries bytes inline. Text (a `diff all`, an install record)
 * goes into the registry document's own text pool keyed by sha256, so ten
 * captures of an unchanged configuration cost one copy. Binary (an ESC's
 * application region) goes into the host's {@link ByteStore} under the same
 * addressing. And something heliup can RE-FETCH — a manifest-pinned artifact —
 * is stored as a `ref` and nothing else, because the SOT table says upstream
 * state never needs backing up: the hash is the identity and the manifest is
 * the copy.
 *
 * ## What the facets are
 *
 * Stage 2's model: `firmware` / `settings` / `packages` / `user-data`, because
 * the facet is where the source of truth lives — firmware is upstream-SOT
 * (unless pinned or local), settings are always the device's, packages are
 * upstream with the install record as evidence, user data is the device's and
 * the worst possible loss.
 */

import type { ComponentId, DeviceId } from '../devices.js';
import type { Fingerprint } from '../fingerprint/index.js';
import type { SnapshotOrigin } from '../registry/types.js';

export const JOURNAL_FACETS = ['firmware', 'settings', 'packages', 'user-data'] as const;
export type JournalFacet = (typeof JOURNAL_FACETS)[number];

/**
 * WHAT APPENDED the entry. Never a verdict — `observed` in particular means
 * only "a re-detect read a state that differs from the newest entry"; whether
 * that was another tool or an expected consequence of something adjacent in
 * the journal is for a reader with both entries in view.
 *
 * - `capture`  heliup read this state off the device (a snapshot, a backup).
 * - `import`   the operator supplied the content (a Configurator export).
 * - `write`    heliup put this state ON the device (a flash, an install).
 * - `restore`  heliup put an EARLIER state back.
 * - `template` a template application recorded an intent for this device.
 * - `pin`      the operator pinned or released this device.
 * - `observed` a re-detect read something that differs from the newest entry.
 */
export type JournalCause =
  | 'capture'
  | 'import'
  | 'write'
  | 'restore'
  | 'template'
  | 'pin'
  | 'observed';

/**
 * Where an entry's content lives — always by hash, never inline.
 *
 * - `text`      in the registry document's text pool ({@link JournalDoc.texts}).
 * - `bytes`     in the host's {@link ByteStore}.
 * - `artifact`  NOT STORED: a reference to bytes heliup can re-fetch and
 *               verify, because they are manifest-pinned (upstream SOT — the
 *               one kind of state that never needs a copy kept).
 * - `none`      an event with no payload (a pin change, an observed reading).
 */
export type JournalContent =
  | { readonly kind: 'text'; readonly sha256: string; readonly bytes: number }
  | { readonly kind: 'bytes'; readonly sha256: string; readonly bytes: number }
  | { readonly kind: 'artifact'; readonly sha256: string; readonly url?: string }
  | { readonly kind: 'none' };

/**
 * A settings snapshot's own record, carried VERBATIM on the entry that absorbed
 * it — this is what the read-through shim rebuilds `SettingsSnapshot` from, so
 * every field is exactly what the snapshot store held, never re-derived.
 * `baselineId` in particular is kept as stored: re-deriving it is how a
 * snapshot comes to disagree with itself, and the `artifact-mismatch` guard
 * exists precisely because pre-fix snapshots carry pairings that must survive
 * unaltered for the guard to catch them.
 */
export interface JournalSnapshotMeta {
  readonly id: string;
  readonly baselineId?: string;
  readonly versions: Readonly<Partial<Record<ComponentId, string>>>;
  /**
   * The fingerprint the snapshot itself recorded — absent on snapshots taken
   * before fingerprints existed, and kept absent so the rebuilt view is
   * field-for-field what was stored. The ENTRY's own fingerprint is always
   * present and may be computed at migration; the two are different claims.
   */
  readonly configFingerprint?: Fingerprint;
  readonly note?: string;
  readonly origin?: SnapshotOrigin;
  readonly identityVerified?: boolean;
}

/**
 * An ESC backup's sidecar, carried on the firmware-facet entry that absorbed
 * it. The three byte arrays live in the {@link ByteStore}; `sha256` (the
 * application) doubles as the content hash, and the settings page and name
 * block are named here so ONE entry reconstructs the whole `StoredEscBackup`.
 */
export interface JournalEscBackupMeta {
  readonly id: string;
  readonly escIndex: number;
  readonly startAddress: number;
  readonly signature: number;
  readonly mcu?: string;
  readonly escName?: string;
  readonly version?: string;
  /** sha256 of the application region — the content hash. */
  readonly sha256: string;
  readonly settingsSha256: string;
  readonly nameBlockSha256: string;
}

export interface JournalEntry {
  readonly id: string;
  /** When the STATE was taken/written — an absorbed record keeps its own time. */
  readonly when: string;
  readonly device: DeviceId;
  readonly facet: JournalFacet;
  readonly cause: JournalCause;
  /** How heliup came by this state, in operator words. */
  readonly provenance: string;
  /** THE ENTRY'S IDENTITY — same hash, same state. */
  readonly fingerprint: Fingerprint;
  readonly content: JournalContent;
  /**
   * The version this state reports or targets, where one exists. This is what
   * lets a re-detect tell "the newest entry already says 4.6.0" from "somebody
   * moved this device" without comparing incomparable fingerprints.
   */
  readonly version?: string;
  readonly note?: string;
  /** Present exactly when this entry absorbed a settings snapshot. */
  readonly snapshot?: JournalSnapshotMeta;
  /** Present exactly when this entry absorbed an ESC firmware backup. */
  readonly escBackup?: JournalEscBackupMeta;
}

/** An entry as stored: the journal is one log per document, keyed by machine. */
export interface MachineJournalEntry extends JournalEntry {
  /** The aircraft or radio the device belongs to. */
  readonly machineId: string;
}

/**
 * The journal as persisted on the registry document. `entries` is append-only
 * — there is no API that edits or removes one — and `texts` is the
 * content-addressed pool text payloads are stored in, once per distinct hash.
 */
export interface JournalDoc {
  entries: MachineJournalEntry[];
  texts: Record<string, string>;
}

export function emptyJournalDoc(): JournalDoc {
  return { entries: [], texts: {} };
}

/**
 * One STATE, with every observation of it — how the API says "same state
 * observed twice" instead of presenting duplicates. Entries share a state when
 * their fingerprints carry the same hash.
 */
export interface JournalState {
  readonly fingerprint: Fingerprint;
  /** Every entry that observed this state, newest first. */
  readonly observations: readonly JournalEntry[];
}

/** How content reaches an append: text is pooled by the registry, bytes are
 * already in the host's {@link ByteStore} (the caller stored them and passes
 * the hash), an artifact is a ref, `none` is an event. */
export type JournalContentInput =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bytes'; readonly sha256: string; readonly bytes: number }
  | { readonly kind: 'artifact'; readonly sha256: string; readonly url?: string }
  | { readonly kind: 'none' };

export interface JournalAppend {
  readonly device: DeviceId;
  readonly facet: JournalFacet;
  readonly cause: JournalCause;
  readonly provenance: string;
  readonly fingerprint: Fingerprint;
  readonly content: JournalContentInput;
  readonly version?: string;
  readonly note?: string;
  readonly snapshot?: JournalSnapshotMeta;
  readonly escBackup?: JournalEscBackupMeta;
  /** The original event time, for records that carry their own. Defaults to now. */
  readonly when?: string;
}
