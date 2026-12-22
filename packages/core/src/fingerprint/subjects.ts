// SPDX-License-Identifier: GPL-3.0-only

/**
 * The things heliup fingerprints, and exactly what each fingerprint covers.
 *
 * Every input here is data heliup ALREADY reads on a path it already runs. None
 * of these functions talks to a device, and none of them may ever be given a
 * transport: a fingerprint that costs a round trip is a fingerprint somebody
 * will skip.
 *
 * See `types.ts` for the argument. In one line: anything whose source of truth
 * is the DEVICE cannot be re-fetched, so a version number says nothing about
 * whether it changed — and most of it has no version at all.
 */

import { sha256Hex } from './sha256.js';
import type { Fingerprint } from './types.js';

const encoder = new TextEncoder();

async function ofText(
  subject: Fingerprint['subject'],
  evidence: Fingerprint['evidence'],
  covers: string,
  text: string,
): Promise<Fingerprint> {
  const bytes = encoder.encode(text);
  return {
    subject,
    algorithm: 'sha256',
    hex: await sha256Hex(bytes),
    covers,
    evidence,
    inputBytes: bytes.length,
  };
}

// ---------------------------------------------------------------------------
// 1. The flight controller's configuration
// ---------------------------------------------------------------------------

/**
 * What the config fingerprint says it covers. A CONSTANT because
 * {@link compareFingerprints} refuses to compare two fingerprints whose
 * `covers` differ — that is how a change to the normalisation rules below
 * announces itself as "incomparable" instead of silently reading as a
 * configuration change on every aircraft heliup has ever seen.
 */
export const FC_CONFIG_COVERS =
  'the flight controller’s own `diff all` — every setting it reports as ' +
  'differing from firmware defaults, with comment lines and the batch/save ' +
  'wrapper removed';

/** `batch start`, `batch end` and a bare `save`: how a dump is applied, not what it says. */
const DUMP_ENVELOPE = /^(?:batch\s+(?:start|end)|save)$/i;

/**
 * Reduce a CLI dump to the configuration it states, and nothing else.
 *
 * **This normalisation IS the contract.** A fingerprint that changes when
 * nothing did is worse than none, so what is thrown away is listed here and
 * justified one item at a time. Nothing is reordered and nothing is
 * case-folded: a dump is a script that gets REPLAYED, `profile 1` scopes every
 * `set` after it, and values are case-sensitive.
 *
 *  - **CR from CRLF.** The CLI sends CRLF; an imported file may have either.
 *    A line ending is not a setting.
 *  - **Leading and trailing whitespace on each line.** Terminal padding and
 *    editor trimming. No CLI command has significant indentation.
 *  - **Blank lines.** Cosmetic separators between sections.
 *  - **Comment lines (`#`).** THE IMPORTANT EXCLUSION, and the one that makes
 *    this fingerprint mean what it claims. A Rotorflight dump opens with
 *    `# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 06:36:57 (e69823a)
 *    MSP API: 12.8` — firmware version, build DATE, build TIME and git
 *    revision, none of which is configuration. Left in, a firmware update that
 *    changed no setting would change the config fingerprint, and two boards
 *    configured identically from different builds would never match. Those
 *    facts are not lost: they are precisely what {@link fingerprintFcBuild}
 *    covers, which is why there are two fingerprints and not one.
 *    The rest of the comments are section headers (`# master`, `# profile 1`,
 *    `# name: S2 Ultra`) and every one of them is restated by a real command
 *    line — `printConfig` emits `profile 0` as a COMMAND, not only as a
 *    heading, and the craft name is a `set name = …`. So dropping them loses no
 *    semantic content; it only stops a firmware that rewords its own headings
 *    from reading as a reconfigured helicopter.
 *  - **`batch start` / `batch end` / a bare `save`.** The replay envelope,
 *    which is a property of the tool that captured the dump rather than of the
 *    aircraft: heliup deliberately never replays batch lines (`isBatchLine` —
 *    one rejected line inside a batch voids an entire restore) and issues its
 *    own `save`. Dropping them is what lets a Configurator export and a heliup
 *    capture of the same board fingerprint the same.
 *
 * What is KEPT that might look like ceremony: `defaults nosave`. It is a
 * command that changes the board, and its presence distinguishes a full dump
 * from a `BARE` one — genuinely different documents.
 *
 * `mcu_id` and `board_name` are kept too. They are commands, they are replayed,
 * and a restore puts board identity back — so they are part of what the dump
 * says. It follows that this fingerprint is per-BOARD: two identically
 * configured helicopters do not match, and were never meant to. The question it
 * answers is "has THIS aircraft's configuration changed", which is the one an
 * operator asks.
 */
export function normaliseSettingsDump(dump: string): string {
  const lines: string[] = [];
  for (const raw of dump.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#')) continue;
    if (DUMP_ENVELOPE.test(line)) continue;
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Fingerprint a flight controller's configuration.
 *
 * **THE IMPORTANT ONE.** Two boards on the same firmware version can be
 * configured entirely differently, and a configuration has no version to
 * compare — it is the purest device-SOT state heliup holds. It is also the
 * state `captureSettingsSnapshot` already stores, so this costs nothing beyond
 * the hash.
 *
 * `reported`, never `read-back`: this is the text the firmware PRINTED about
 * its own settings. heliup cannot read flight-controller flash over MSP or the
 * CLI, and nothing here may be rendered as though it had.
 */
export async function fingerprintSettingsDump(dump: string): Promise<Fingerprint> {
  return ofText('fc-config', 'reported', FC_CONFIG_COVERS, normaliseSettingsDump(dump));
}

// ---------------------------------------------------------------------------
// 2. The flight controller's build
// ---------------------------------------------------------------------------

export const FC_BUILD_COVERS =
  'what this firmware says it is — variant, version, MSP API version, board ' +
  'name, MCU target, build date and time, and git revision';

/**
 * The fields a build fingerprint is taken over. A structural subset of
 * `FcIdentity` plus the build info, so a caller passes what it already read
 * from `MSP_FC_VARIANT` / `MSP_FC_VERSION` / `MSP_BOARD_INFO` / `MSP_BUILD_INFO`.
 */
export interface FcBuildIdentity {
  readonly variant: string;
  readonly version: string;
  readonly apiVersion?: string | undefined;
  readonly boardName?: string | undefined;
  readonly targetName?: string | undefined;
  readonly buildDate?: string | undefined;
  readonly buildTime?: string | undefined;
  /** `MSP_BUILD_INFO`'s revision — the one field a version cannot fake. */
  readonly gitRevision?: string | undefined;
}

/**
 * Fingerprint the firmware's account of itself.
 *
 * **This is what catches a local build claiming a released version.** A fork of
 * 4.6.0 reports `4.6.0` over MSP and is indistinguishable from the release by
 * version alone; it is not indistinguishable by `gitRevision`, which is the one
 * field a version number cannot restate. Rolling the whole tuple into one hash
 * gives a single value two aircraft — or one aircraft on two days — can be
 * compared on, without a caller having to remember which seven fields matter.
 *
 * `derived`, and emphatically not `read-back`: this hashes a DESCRIPTION heliup
 * assembled out of five MSP answers. It contains no firmware. A caller that
 * renders it next to the ESC's application hash without the evidence text
 * beside it is making a claim heliup cannot support — which is why the evidence
 * is a required field rather than a convention.
 *
 * Absent fields are hashed as empty rather than skipped, so a firmware that
 * stops answering `MSP_BUILD_INFO` produces a DIFFERENT fingerprint instead of
 * silently colliding with one that never had a revision to report.
 */
export async function fingerprintFcBuild(identity: FcBuildIdentity): Promise<Fingerprint> {
  const text = [
    `variant=${identity.variant}`,
    `version=${identity.version}`,
    `api=${identity.apiVersion ?? ''}`,
    `board=${identity.boardName ?? ''}`,
    `target=${identity.targetName ?? ''}`,
    `date=${identity.buildDate ?? ''}`,
    `time=${identity.buildTime ?? ''}`,
    `revision=${identity.gitRevision ?? ''}`,
  ].join('\n');
  return ofText('fc-build', 'derived', FC_BUILD_COVERS, text);
}

// ---------------------------------------------------------------------------
// 3. The ESC's settings page
// ---------------------------------------------------------------------------

/**
 * Fingerprint the AM32 settings page.
 *
 * heliup reads this page before AND after every flash and reports
 * `settingsIntact` — a flash that silently changed motor direction or timing is
 * a crash on a heli's tail motor, not a cosmetic bug. Until now that check
 * compared the bytes in one operation and left nothing behind, so "the settings
 * did not change" was believed across a session rather than known. A hash makes
 * it checkable against a reading taken any time, by anyone.
 *
 * `read-back`, legitimately: the ESC bootloader serves `DeviceRead`, so these
 * are the bytes that are on the device.
 *
 * The address is optional because the page's location comes from the ESC's
 * device signature (`AM32_MCU_VARIANTS`, in `@heliup/upstream` — hard-coding
 * STM32F051's offset would erase the bootloader on an NXP part) and this
 * package may not import it. Passed in, it is named in `covers`; absent, the
 * claim is simply narrower.
 */
export async function fingerprintEscSettings(
  page: Uint8Array,
  address?: number,
): Promise<Fingerprint> {
  const where = address !== undefined ? ` at 0x${address.toString(16)}` : '';
  return {
    subject: 'esc-settings',
    algorithm: 'sha256',
    hex: await sha256Hex(page),
    covers:
      `the ESC’s settings page — the ${page.length} bytes${where} holding motor ` +
      'direction, timing, protocol and every other configured value',
    evidence: 'read-back',
    inputBytes: page.length,
  };
}

// ---------------------------------------------------------------------------
// 4. The ESC's application region — already hashed, given the same shape
// ---------------------------------------------------------------------------

/**
 * Wrap the application-region hash `readEscFirmware` already produces.
 *
 * The digest is NOT recomputed here — there is nothing to recompute it from,
 * and there should not be: 27 KB read back over a link the FC bit-bangs is the
 * expensive reading in this system, and it is already taken and already stored
 * on `EscReading.firmware`. This exists so the one true read-back heliup has
 * carries the same `covers`/`evidence` as everything else, which is what makes
 * `read-back` a state a surface has actually seen rather than a theoretical
 * value in an enum.
 */
export function escApplicationFingerprint(firmware: {
  readonly sha256: string;
  readonly bytes: number;
  readonly startAddress?: number;
}): Fingerprint {
  const where =
    firmware.startAddress !== undefined ? ` from 0x${firmware.startAddress.toString(16)}` : '';
  return {
    subject: 'esc-application',
    algorithm: 'sha256',
    hex: firmware.sha256.toLowerCase(),
    covers: `the ${firmware.bytes} bytes of the ESC’s application region, read back${where}`,
    evidence: 'read-back',
    inputBytes: firmware.bytes,
  };
}

// ---------------------------------------------------------------------------
// 5. The Lua suite on a card
// ---------------------------------------------------------------------------

/**
 * Fingerprint one file of the Lua suite as it sits on the card.
 *
 * Taken from bytes `inspectLuaSuite` has already read — it reads every file in
 * the footprint to digest it, and used to throw the contents away — so this
 * costs no extra I/O on a volume that may be a handset over USB.
 *
 * Separate from `InstalledFile.digest`, which is MD5 and stays MD5. That digest
 * is change detection WITHIN one sync (does this file match the target's bytes,
 * does it match what the receipt says heliup wrote) and it is compared against
 * values in heliup's own receipt, so both sides move together. A fingerprint is
 * a value that leaves the sync: it is stored, shown, and compared against
 * readings taken on other days by other code, which is exactly where an
 * algorithm nobody would choose today becomes a liability.
 */
export async function fingerprintLuaFile(path: string, data: Uint8Array): Promise<Fingerprint> {
  return {
    subject: 'lua-file',
    algorithm: 'sha256',
    hex: await sha256Hex(data),
    covers: `the ${data.length} bytes of ${path} as they are on the card`,
    evidence: 'read-back',
    inputBytes: data.length,
  };
}

export const LUA_SUITE_COVERS =
  'every Lua suite file heliup found on the card — each path with the sha256 ' +
  'of its contents, sorted';

/**
 * Roll a card's suite up into one value.
 *
 * `derived`: the input is a LIST of paths and hashes that heliup built, not the
 * files. Two cards with the same hash hold byte-identical suites; two cards
 * with different hashes differ somewhere, and the per-file fingerprints say
 * where. That is the whole of the claim.
 *
 * Paths are lowercased before hashing because the card is FAT, where
 * `RF2.LUA` and `rf2.lua` are the same file — the same reason `foldPath` exists
 * — and a suite that fingerprinted differently after a case-preserving copy
 * would be a fingerprint that changed when nothing did.
 *
 * **What this does NOT do is dissolve `edits-indistinguishable`.** That warning
 * is not about failing to notice a file differs — `planLuaSync` already knows
 * which files differ, by digest. It is about ATTRIBUTION: on a card heliup did
 * not install, it cannot tell a pilot's edit from an ordinary version
 * difference, because it has no reference for the version currently installed.
 * Fixing that needs per-file hashes of THAT release, which means a manifest
 * that pins them; it does not need a better hash of the card. See
 * `radio/sync.ts`.
 */
export async function fingerprintLuaSuite(
  files: readonly { readonly path: string; readonly fingerprint: Fingerprint }[],
): Promise<Fingerprint> {
  const text = files
    .map((file) => `${file.path.toLowerCase()}\t${file.fingerprint.hex}`)
    .sort()
    .join('\n');
  return ofText('lua-suite', 'derived', LUA_SUITE_COVERS, text);
}

// ---------------------------------------------------------------------------
// 6. Journal identities — for entries whose state has no bytes to hash
// ---------------------------------------------------------------------------

export const VERSION_READING_COVERS =
  'the version string the device reported for itself, keyed by its device id — ' +
  'no bytes were read; a version is the one field a device can misstate';

/**
 * The identity of a bare version reading — what a journal entry gets when the
 * only evidence heliup holds is what the device SAID it runs. `reported`, and
 * the covers text says so out loud: a fork of 4.6.0 reads identically to the
 * release here, which is exactly why the write entries beside it carry image
 * hashes instead.
 */
export async function fingerprintVersionReading(
  device: string,
  version: string,
): Promise<Fingerprint> {
  return ofText('device-reading', 'reported', VERSION_READING_COVERS, `${device}\n${version}`);
}

export const VERSIONS_RECORD_COVERS =
  'the component versions recorded at capture time — no settings dump was taken';

/**
 * The identity of a dump-less snapshot: nothing but the component versions
 * running when it was recorded. Sorted so field order cannot change the hash.
 */
export async function fingerprintVersionsRecord(
  versions: Readonly<Partial<Record<string, string>>>,
): Promise<Fingerprint> {
  const text = Object.entries(versions)
    .filter((pair): pair is [string, string] => pair[1] !== undefined)
    .map(([component, version]) => `${component}=${version}`)
    .sort()
    .join('\n');
  return ofText('device-reading', 'derived', VERSIONS_RECORD_COVERS, text);
}

export const FIRMWARE_IMAGE_COVERS =
  'the firmware image heliup wrote — its exact bytes, hashed before writing, ' +
  'never read back off the device';

/**
 * Wrap a hash heliup already holds for an image it wrote — an artifact's
 * manifest pin, a local build's digest, an ESC image hashed before the sweep.
 * Nothing is recomputed (there may be nothing to recompute it from), and it is
 * `derived`, emphatically not `read-back`: this names what was SENT, and only
 * the ESC path independently proves what arrived.
 */
export function firmwareImageFingerprint(image: {
  readonly sha256: string;
  readonly bytes: number;
}): Fingerprint {
  return {
    subject: 'firmware-image',
    algorithm: 'sha256',
    hex: image.sha256.toLowerCase(),
    covers: FIRMWARE_IMAGE_COVERS,
    evidence: 'derived',
    inputBytes: image.bytes,
  };
}

export const INTENT_COVERS =
  'the intent statement heliup recorded — the device id, what was decided, and ' +
  'the version it names';

/** The identity of a pin change or a template's materialised desire. */
export async function fingerprintIntent(
  device: string,
  decision: string,
  version: string | undefined,
): Promise<Fingerprint> {
  return ofText('intent', 'derived', INTENT_COVERS, `${device}\n${decision}\n${version ?? ''}`);
}

export const RADIO_USER_DATA_COVERS =
  'the radio SD card user-data files (/RADIO/, /MODELS/, /IMAGES/, /THEMES/, /WIDGETS/) — ' +
  'each sorted path with the sha256 of its contents';

/**
 * Deterministic fingerprint over a sorted set of radio user-data backup files.
 * Paths are lowercased to match FAT case-insensitivity on the SD card.
 */
export async function fingerprintRadioUserData(
  files: readonly { readonly path: string; readonly data: Uint8Array }[],
): Promise<Fingerprint> {
  let totalBytes = 0;
  const entries = await Promise.all(
    files.map(async (file) => {
      totalBytes += file.data.length;
      const fileHash = await sha256Hex(file.data);
      return `${file.path.toLowerCase()}\t${fileHash}`;
    }),
  );
  entries.sort();
  const manifestBytes = encoder.encode(entries.join('\n'));
  return {
    subject: 'radio-user-data',
    algorithm: 'sha256',
    hex: await sha256Hex(manifestBytes),
    covers: RADIO_USER_DATA_COVERS,
    evidence: 'derived',
    inputBytes: totalBytes,
  };
}
