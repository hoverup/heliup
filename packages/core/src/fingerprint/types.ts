// SPDX-License-Identifier: GPL-3.0-only

/**
 * A REAL IDENTITY FOR EVERY MANAGED THING — a hash, not a version string.
 *
 * ## Why this exists
 *
 * heliup's safety model is hash-based everywhere it touches bytes it fetched:
 * artifacts are sha256-pinned in the manifest and verified before a flash, a
 * board config carries no version so it is pinned to an immutable COMMIT, and
 * the only proof anybody accepted that the ESC flash worked was an INDEPENDENT
 * read-back hashing byte-identical to the official AM32 build. And yet every
 * surface heliup draws compares version STRINGS, which is the one field on a
 * device that can lie: `CLAUDE.md` says so outright — *a fork of 4.6.0
 * announces itself over MSP as `4.6.0` and is indistinguishable from the
 * release by version alone*.
 *
 * The deeper reason is the SOURCE-OF-TRUTH table, and it is the whole argument.
 * Something whose SOT is **upstream** can always be re-fetched, so a version
 * number is a usable identity: heliup can go and get exactly those bytes again
 * and hash-check them on the way in. Something whose SOT is **the device** —
 * the FC's `diff all`, the ESC's settings page, the radio's models, a
 * hand-edited Lua script — cannot be re-fetched from anywhere, so there is no
 * reference copy to compare a version against, and in most cases NO VERSION
 * EXISTS AT ALL. A configuration does not have a version. The only thing that
 * can say whether device-SOT state is the same state as last time is a
 * fingerprint of the state itself.
 *
 * So: upstream-SOT things get a pin; device-SOT things get a fingerprint. That
 * is the same fact stated on both halves of the table.
 *
 * ## The four rules that make a fingerprint honest
 *
 * 1. **A FINGERPRINT MUST SAY WHAT IT COVERS.** `sha256(diff all)` and
 *    `sha256(identity tuple)` are different claims about different things, and
 *    a bare hex string on a screen implies "this is what is on the device".
 *    {@link Fingerprint.covers} names the input in operator words and is
 *    required, so a hash cannot be emitted without it.
 * 2. **NEVER IMPLY A FLASH READ-BACK.** heliup cannot read flight-controller
 *    flash over MSP or the CLI. The ESC's application hash IS the bytes; the
 *    FC's fingerprints are metadata ABOUT a build, or text the firmware printed
 *    about its own settings. {@link FingerprintEvidence} is what keeps those
 *    apart IN THE TYPE rather than in a comment — see its own doc for why that
 *    matters more than it looks.
 * 3. **A FINGERPRINT IS NOT A VERDICT.** Two different hashes mean "these
 *    differ", never "this one is wrong". A config fingerprint that changed
 *    after a restore is expected; one that changed after nothing means somebody
 *    used another tool. Only a human knows which. {@link compareFingerprints}
 *    returns a comparison, deliberately not a status.
 * 4. **DETERMINISTIC AND STABLE.** Same input, same hash, forever. Where an
 *    input needs normalising before it can be stable — a CLI dump carries the
 *    firmware's build date in a comment — the normalisation is part of the
 *    contract, is documented at the function that performs it, and is tested
 *    against realistic input. A fingerprint that changes when nothing did is
 *    worse than no fingerprint at all: it trains the operator to ignore it.
 */

/**
 * What kind of thing a hash was taken OF — the distinction rule 2 is about.
 *
 * This is a field rather than a sentence in a doc-comment because a caller must
 * not be able to render an FC fingerprint and an ESC read-back identically BY
 * ACCIDENT. Both are 64 hex characters; nothing about the digits says which one
 * is a copy of what is stored on the device. If the only thing keeping them
 * apart were prose in this file, the first surface to print `fp.hex` would have
 * lost it.
 *
 * - `read-back`  heliup asked the device for these exact bytes and hashed what
 *                came back. The hash IS the thing. Only the ESC can do this:
 *                its bootloader serves `DeviceRead` over the 4-way link, which
 *                is how the settings page and the application region are both
 *                obtained.
 * - `reported`   the device produced a DESCRIPTION of its own state and heliup
 *                hashed that. A `diff all` is the flight controller's own
 *                serialisation of its configuration — the only form obtainable,
 *                since MSP and the CLI cannot read flash — so the hash tracks
 *                the configuration faithfully while being no kind of image of
 *                it.
 * - `derived`    heliup assembled the input itself, out of several answers or
 *                out of a list of other fingerprints. It describes; it never
 *                contains. A build tuple and a whole-suite roll-up are both
 *                this.
 */
export type FingerprintEvidence = 'read-back' | 'reported' | 'derived';

/**
 * The sentence that must travel with the hash. Rendered by
 * {@link describeFingerprint} and by both view models, so the claim a
 * fingerprint makes cannot be softened or sharpened at a call site.
 */
export const FINGERPRINT_EVIDENCE_TEXT: Record<FingerprintEvidence, string> = {
  'read-back': 'read back off the device — this is a hash of the bytes themselves',
  reported:
    'hashed from what the device reported about itself; heliup cannot read this ' +
    'flash, so it is not an image of what is stored',
  derived:
    'hashed from a description heliup assembled; it describes the device and ' +
    'contains nothing that was read out of it',
};

/**
 * What is being fingerprinted. A machine key — the words a human reads are in
 * {@link Fingerprint.covers} and {@link FINGERPRINT_SUBJECT_LABEL}.
 *
 * Deliberately narrow: a subject is added when heliup gains a new kind of
 * device-SOT state, and every one of these is data heliup ALREADY reads. None
 * of them costs a device round trip.
 */
export type FingerprintSubject =
  /** The flight controller's `diff all` — its configuration, which has no version. */
  | 'fc-config'
  /** The firmware's own account of itself, git revision included. */
  | 'fc-build'
  /** The AM32 settings page: motor direction, timing, everything a flash must not touch. */
  | 'esc-settings'
  /** The AM32 application region, read back byte for byte. */
  | 'esc-application'
  /** One file of the Lua suite as it sits on the card. */
  | 'lua-file'
  /** Every Lua suite file on the card, rolled up. */
  | 'lua-suite'
  /** Radio SD card user-data backup (/RADIO/, /MODELS/, /IMAGES/, /THEMES/, /WIDGETS/). */
  | 'radio-user-data'
  /** The version string a device reported for itself — a journal entry's identity when the reading is all there is. */
  | 'device-reading'
  /** A firmware image heliup wrote, hashed before writing — never a read-back. */
  | 'firmware-image'
  /** An intent statement (a pin, a template's desire) as heliup recorded it. */
  | 'intent';

/** How each subject is named on a screen. */
export const FINGERPRINT_SUBJECT_LABEL: Record<FingerprintSubject, string> = {
  'fc-config': 'Config fingerprint',
  'fc-build': 'Build fingerprint',
  'esc-settings': 'Settings fingerprint',
  'esc-application': 'Firmware fingerprint',
  'lua-file': 'File fingerprint',
  'lua-suite': 'Suite fingerprint',
  'radio-user-data': 'User data fingerprint',
  'device-reading': 'Reading fingerprint',
  'firmware-image': 'Image fingerprint',
  intent: 'Intent fingerprint',
};

export interface Fingerprint {
  readonly subject: FingerprintSubject;
  /**
   * Named rather than assumed. Every fingerprint heliup takes is SHA-256 and
   * the type says so, but a stored fingerprint outlives the code that wrote it,
   * and a persisted hash with no algorithm beside it is a hash nobody can check
   * later. (`InstalledFile.digest` is MD5 and is a different thing for a
   * different job — change detection inside one sync — which is exactly the
   * confusion this field prevents.)
   */
  readonly algorithm: 'sha256';
  /** Lowercase hex. */
  readonly hex: string;
  /**
   * WHAT WAS HASHED, in words an operator can act on, including whatever was
   * normalised away. Required — see rule 1.
   *
   * Written as a noun phrase that completes "covers …", so it reads correctly
   * both on its own in a table column and inside
   * {@link describeFingerprint}'s sentence.
   */
  readonly covers: string;
  readonly evidence: FingerprintEvidence;
  /** Size of the exact input that was hashed, after any normalisation. */
  readonly inputBytes: number;
}

/**
 * The hash with its claim attached, as one string — for a log line, a CLI
 * column, or anywhere a caller would otherwise be tempted to print `fp.hex`
 * alone.
 */
export function describeFingerprint(fingerprint: Fingerprint): string {
  return (
    `${fingerprint.algorithm}:${fingerprint.hex} — covers ${fingerprint.covers}. ` +
    `${FINGERPRINT_EVIDENCE_TEXT[fingerprint.evidence]}.`
  );
}

/**
 * The first twelve hex characters, for somewhere that genuinely cannot fit
 * sixty-four.
 *
 * Twelve, not eight: `LocalBuildRecord`'s note already abbreviates to twelve,
 * and two surfaces abbreviating the same kind of value to different lengths is
 * how an operator comes to believe they are looking at two different things.
 */
export function shortFingerprint(fingerprint: Fingerprint): string {
  return fingerprint.hex.slice(0, 12);
}

/**
 * `incomparable` is not a hedge — it is the answer whenever two fingerprints
 * cover different inputs, where "these hashes differ" would be a statement
 * about nothing at all.
 */
export type FingerprintComparison = 'same' | 'differs' | 'incomparable';

/**
 * Compare two fingerprints, and NOTHING MORE.
 *
 * There is no `stale`, no `modified`, no `ok`. Two different hashes mean the
 * inputs differ; what that means about the aircraft depends entirely on what
 * happened in between, and only the operator knows. A restore SHOULD change the
 * config fingerprint. A firmware flash SHOULD change the build fingerprint. The
 * same change with nothing in between means another tool has been here — which
 * is worth knowing and is still not a fault.
 *
 * `covers` is compared as well as `subject`, because two fingerprints of the
 * same subject taken under different normalisation rules are not comparable
 * either, and the covers string is where a normalisation change shows up.
 */
export function compareFingerprints(
  a: Fingerprint | undefined,
  b: Fingerprint | undefined,
): FingerprintComparison {
  if (a === undefined || b === undefined) return 'incomparable';
  if (a.subject !== b.subject || a.algorithm !== b.algorithm || a.covers !== b.covers) {
    return 'incomparable';
  }
  return a.hex === b.hex ? 'same' : 'differs';
}
