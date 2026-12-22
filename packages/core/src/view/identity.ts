// SPDX-License-Identifier: GPL-3.0-only

/**
 * REAL IDENTITY, SHORT ENOUGH TO PUT ON A ROW.
 *
 * `fingerprint/` produces the values; this decides how one reaches a screen
 * without losing what makes it honest. The two are separate because the rules
 * that keep a hash truthful are rules about the RENDERING, not about the
 * hashing, and `fingerprintDetail` already proved a caller will otherwise print
 * `fp.hex` and be done with it.
 *
 * ## Why a row needs this at all
 *
 * Every surface heliup draws compares version STRINGS, which is the one field a
 * device can lie about: a fork of 4.6.0 announces itself over MSP as `4.6.0`
 * and is indistinguishable from the release by version alone. The rail's
 * `4.5.1 → 4.6.0` is a comparison of two claims; `rev e69823a` is a fact. Both
 * belong on the row, and the second is the one that survives a local build.
 *
 * ## The three rules, and how each is enforced HERE rather than by convention
 *
 * 1. **NEVER A BARE HASH.** {@link IdentityMark.covers} is required and is
 *    copied straight off the `Fingerprint`, so a mark cannot exist without the
 *    sentence that says what was hashed. A painter is free to put `covers`
 *    behind a disclosure — it may not construct a mark without it.
 * 2. **THE EVIDENCE TRAVELS TOO, AND IN TWO LENGTHS.**
 *    {@link IdentityMark.evidenceWord} is two or three words meant to sit ON the
 *    row beside the hex; {@link IdentityMark.evidenceText} is the sentence one
 *    interaction away. The short form exists because a row that cannot fit the
 *    sentence would otherwise drop the evidence entirely — and an ESC's
 *    `read-back` hash and a flight controller's `derived` one must never be able
 *    to look alike. heliup cannot read flight-controller flash over MSP or the
 *    CLI; a hex string beside `Flight controller` that reads like an image of
 *    its flash is a claim heliup cannot support.
 * 3. **ABBREVIATE TO TWELVE, EVERYWHERE.** {@link shortFingerprint}'s length,
 *    which is also what `ui/job.ts`, `cmd/render/plan.ts`, `flows/esc.ts` and
 *    the local-build note already print. Two surfaces abbreviating the same
 *    kind of value to different lengths is how an operator comes to believe
 *    they are looking at two different things — so the developer convention of
 *    seven or eight characters loses to the convention this product already
 *    has.
 *
 * A git revision is NOT abbreviated here: it arrives from `MSP_BUILD_INFO`
 * already short (`e69823a`), and truncating a value the firmware itself chose
 * the length of would produce a string that matches nothing an operator can
 * paste into `git`.
 *
 * Pure: no DOM, no transport.
 */

import {
  FINGERPRINT_EVIDENCE_TEXT,
  FINGERPRINT_SUBJECT_LABEL,
  shortFingerprint,
  type Fingerprint,
  type FingerprintEvidence,
} from '../fingerprint/index.js';
import type { ArtifactRef } from '../manifest/types.js';
import type { DeviceNode } from './devices.js';

/**
 * How a mark was come by. {@link FingerprintEvidence} plus one value it has no
 * business carrying: an artifact hash was never read off anything.
 *
 * `pinned` is a claim about heliup's own manifest — the sha256 it will verify
 * the download against before writing it — and folding it into `derived` would
 * put a value describing a FILE ON A SERVER in the same word as a value
 * describing a device. They answer different questions and one of them is about
 * the future.
 */
export type IdentityEvidence = FingerprintEvidence | 'pinned';

/**
 * The short form, for a row that has no space for a sentence.
 *
 * Three or four syllables each, and deliberately not synonyms: `read back` says
 * heliup holds the bytes, `as reported` says the device described itself,
 * `computed` says heliup assembled the input, `pinned` says nothing was read at
 * all. An operator who learns only these four words still cannot mistake an
 * ESC's application hash for a flight controller's build tuple.
 */
export const IDENTITY_EVIDENCE_WORD: Record<IdentityEvidence, string> = {
  'read-back': 'read back',
  reported: 'as reported',
  derived: 'computed',
  pinned: 'pinned',
};

export const IDENTITY_EVIDENCE_TEXT: Record<IdentityEvidence, string> = {
  ...FINGERPRINT_EVIDENCE_TEXT,
  pinned:
    'the sha256 heliup’s manifest pins for the file it would write, and would ' +
    'verify the download against; nothing here was read off the device',
};

/**
 * One identifying value as a row can carry it.
 *
 * `short` is what goes on the row, `full` is what a disclosure or a clipboard
 * gets, and `covers`/`evidenceText` are what stop either of them being a claim
 * heliup has not earned.
 */
export interface IdentityMark {
  /** Stable within a row, so a painter can key on it: `fc-build`, `rev`, `image`. */
  readonly id: string;
  /**
   * WHAT KIND OF VALUE THIS IS, as one lower-case word for the row: `rev`,
   * `build`, `settings`, `firmware`, `image`. Deliberately shorter than
   * {@link FINGERPRINT_SUBJECT_LABEL}, which is a column heading on the
   * all-fields page and is far too wide for a tree.
   */
  readonly label: string;
  /** The full label, for a disclosure and for anything with room. */
  readonly title: string;
  /** Twelve hex characters, or a git revision verbatim. */
  readonly short: string;
  readonly full: string;
  /** Required. See rule 1 — a mark cannot be built without it. */
  readonly covers: string;
  readonly evidence: IdentityEvidence;
  /** Two or three words, for the row itself. */
  readonly evidenceWord: string;
  /** The sentence, one interaction away. */
  readonly evidenceText: string;
  /**
   * True when this names something heliup WOULD WRITE rather than something it
   * read. A painter must be able to tell the two apart without parsing a label:
   * a future value drawn like a present one is heliup describing an aircraft
   * that does not exist yet.
   */
  readonly prospective?: boolean;
}

/**
 * The whole claim as one string — for a `title` attribute, a log line, or a CLI
 * column. Nothing may print `mark.short` without this being reachable.
 */
export function describeIdentity(mark: IdentityMark): string {
  return `${mark.title}: ${mark.full} — covers ${mark.covers}. ${mark.evidenceText}.`;
}

const SUBJECT_SHORT: Record<Fingerprint['subject'], string> = {
  'fc-config': 'config',
  'fc-build': 'build',
  'esc-settings': 'settings',
  'esc-application': 'firmware',
  'lua-file': 'file',
  'lua-suite': 'suite',
  'radio-user-data': 'user-data',
  'device-reading': 'reading',
  'firmware-image': 'image',
  intent: 'intent',
};

/** A fingerprint, with everything that makes it honest carried across. */
export function fingerprintMark(fingerprint: Fingerprint): IdentityMark {
  return {
    id: fingerprint.subject,
    label: SUBJECT_SHORT[fingerprint.subject],
    title: FINGERPRINT_SUBJECT_LABEL[fingerprint.subject],
    short: shortFingerprint(fingerprint),
    full: fingerprint.hex,
    covers: fingerprint.covers,
    evidence: fingerprint.evidence,
    evidenceWord: IDENTITY_EVIDENCE_WORD[fingerprint.evidence],
    evidenceText: IDENTITY_EVIDENCE_TEXT[fingerprint.evidence],
  };
}

/**
 * THE ONE FIELD A VERSION CANNOT FAKE.
 *
 * `MSP_BUILD_INFO`'s `gitRevision` is what tells a released 4.6.0 from a fork
 * of it that reports the same number, which is exactly the case
 * `Aircraft.localBuild` exists for. It is `reported` — the firmware said so, and
 * heliup has no way to check it against the flash — and it is NOT a hash, so
 * the evidence sentence is written for it rather than borrowed.
 */
export function revisionMark(revision: string): IdentityMark {
  return {
    id: 'rev',
    label: 'rev',
    title: 'Git revision',
    short: revision,
    full: revision,
    covers: 'the source revision this firmware was built from, as it reports it',
    evidence: 'reported',
    evidenceWord: IDENTITY_EVIDENCE_WORD.reported,
    evidenceText:
      'the firmware’s own answer to MSP_BUILD_INFO; heliup cannot read flight-' +
      'controller flash, so it has no way to check this against what is running',
  };
}

/**
 * Every identifying value heliup holds for ONE device, in reading order.
 *
 * The revision comes first because it is the only one an operator can act on
 * without a second reading in hand — `e69823a` can be pasted into `git`, where
 * a sha256 of a settings page can only be compared with another sha256 of a
 * settings page. The fingerprints follow in the order the tree recorded them.
 *
 * A device nobody has fingerprinted gets an EMPTY list rather than a
 * placeholder: the rule that "not read" and "read and unremarkable" are
 * different facts holds here as everywhere, and a row with no marks says the
 * first of them by having nothing to show.
 */
export function identityMarks(node: DeviceNode): readonly IdentityMark[] {
  return [
    ...(node.revision !== undefined ? [revisionMark(node.revision)] : []),
    ...(node.fingerprints ?? []).map(fingerprintMark),
  ];
}

/**
 * WHAT WOULD BE WRITTEN, by its manifest sha256.
 *
 * Marked {@link IdentityMark.prospective} because it is the only value on a row
 * that is about the future. A pinned hash rendered like a reading would say
 * "this is what is on the device" about a file that is still on a server, which
 * is the same error `fc-build` was given its own evidence word to prevent.
 */
export function artifactMark(artifact: ArtifactRef, what: string): IdentityMark {
  return {
    id: 'image',
    label: 'image',
    title: 'Image heliup would write',
    short: artifact.sha256.slice(0, 12),
    full: artifact.sha256,
    covers: `the ${what} the manifest pins for this device, before it is written`,
    evidence: 'pinned',
    evidenceWord: IDENTITY_EVIDENCE_WORD.pinned,
    evidenceText: IDENTITY_EVIDENCE_TEXT.pinned,
    prospective: true,
  };
}
