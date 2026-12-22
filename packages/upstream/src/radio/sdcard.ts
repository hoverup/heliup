// SPDX-License-Identifier: GPL-3.0-only

/**
 * Identifying a radio from its SD card.
 *
 * The handoff brief (§8) lists identifying a TX15S over USB as an open
 * question, with "SD ID file" as the fallback. This module is the SD side of
 * that answer, and it is worth being precise about what a card can and cannot
 * prove, because two of the three readings available are weaker than they
 * look.
 *
 *   1. `/edgetx.sdcard.version` — the SD CONTENT generation. Written by the
 *      edgetx-sdcard distribution, not by the firmware; the string
 *      `edgetx.sdcard.version` appears nowhere in EdgeTX's C++ sources, so
 *      nothing reads it, nothing enforces it, and reflashing the radio does
 *      not change it. It also does not track patch releases: the v2.10.0 and
 *      v2.10.5 card packages both contain `2.10`. It answers "which SD card
 *      package was unpacked here", and heliup must not let it answer anything
 *      else — reporting it as the EdgeTX version would tell an operator on
 *      2.11.5 firmware with a 2.10 card that their radio is out of date.
 *
 *   2. `/RADIO/radio.yml` `semver:` and `board:` — written by the FIRMWARE.
 *      `struct_RadioData` opens with two write-only custom attributes whose
 *      reader is `nullptr`, emitting the `VERSION` and `FLAVOUR` macros. This
 *      is the strongest identity a card carries: `board: tx15` is the
 *      RadioMaster TX15's build flavour and nothing else produces it. It
 *      lags, though — it describes the build that last SAVED radio settings,
 *      so a radio reflashed this morning still reports yesterday's version
 *      until the pilot changes a setting. heliup labels it accordingly and
 *      never presents it as "the running version".
 *
 *   3. `/HELIUP/radio.json` — heliup's own ID file, minted on first sight.
 *      This is the only durable identity: a card can be reformatted, but so
 *      can any identity scheme, and unlike the other two it is stable across
 *      EdgeTX upgrades. It identifies the CARD, which is not the same thing
 *      as the radio — swapping cards between two handsets swaps their
 *      identities. That is a real limitation and it is recorded in the file
 *      rather than papered over; `board` from radio.yml is the corroborating
 *      signal that the card is still in the radio it was minted in.
 *
 * Everything here is read-only except `ensureRadioIdentity`, which writes one
 * small JSON file into a root directory of heliup's own.
 */

import {
  HELIUP_RADIO_FILE,
  foldPath,
  listDir,
  readTextFile,
  type Observed,
  type SdVolume,
} from '@heliup/core';
import {
  EDGETX_BOARD_NAMES,
  EDGETX_COLOR_ONLY_DIRS,
  EDGETX_RADIO_SETTINGS_FILE,
  EDGETX_ROOT_DIRS,
  EDGETX_SDCARD_VERSION_FILE,
} from './edgetxCard.js';

export interface EdgeTxBoard {
  /** The `FLAVOUR` string exactly as radio.yml carries it, e.g. `tx15`. */
  readonly flavour: string;
  /** A human name when heliup knows one; absent for a flavour it has not been taught. */
  readonly name?: string;
}

export interface RadioSdCard {
  /**
   * Root directories found, upper-cased. Present so a caller can see what
   * heliup actually looked at rather than trusting a boolean.
   */
  readonly rootDirs: readonly string[];
  /**
   * True when the root carries enough of EdgeTX's own directory layout to be
   * a radio card. Two matches is the threshold: a single `SCRIPTS` directory
   * is something anyone might create.
   */
  readonly looksLikeEdgeTx: boolean;
  /** Colour radio, inferred from IMAGES/THEMES/LAYOUTS/WIDGETS. A hint, not an identity. */
  readonly colorLcd: Observed<boolean>;
  /** SD card PACKAGE generation from `/edgetx.sdcard.version`. Not the firmware version. */
  readonly sdContentVersion: Observed<string>;
  /** Firmware version that last saved radio settings, from `RADIO/radio.yml`. */
  readonly firmwareVersion: Observed<string>;
  /** Board flavour from `RADIO/radio.yml`. */
  readonly board: Observed<EdgeTxBoard>;
  /** heliup's own id for this card, when one has been minted. */
  readonly heliupRadioId: Observed<string>;
}

/**
 * Pull one top-level scalar out of an EdgeTX YAML file.
 *
 * Not a YAML parser, and deliberately so: heliup wants two scalars from a
 * file the firmware wrote, and a general parser would happily accept forms
 * EdgeTX's writer cannot emit. The writer is a tag, `": "`, the value, then
 * `"\r\n"` (`yaml_tree_walker.cpp:151`), with three spaces of indent per
 * level starting at level 2 — so a top-level key is at column 0 and anything
 * indented belongs to a nested structure and must not match. `\r` is stripped
 * because EdgeTX writes CRLF.
 */
export function readYamlTopLevelScalar(text: string, key: string): string | null {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(' ') || line.startsWith('\t')) continue;
    const separator = line.indexOf(': ');
    if (separator === -1) continue;
    if (line.slice(0, separator) !== key) continue;
    let value = line.slice(separator + 2).trim();
    // The writer quotes strings (`yaml_output_string`); the custom writers for
    // semver and board do not. Accept both.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return null;
}

/**
 * Read the SD content marker.
 *
 * Trailing whitespace is trimmed because the file has been shipped both with
 * and without a trailing newline (v2.8.0 has none, v2.9.0 onwards do). An
 * empty file is `unreadable`, not `absent`: the marker is there, it just says
 * nothing, and that is a different fact about the card.
 */
export function parseSdContentVersion(text: string): string | null {
  const value = text.trim();
  return value === '' ? null : value;
}

async function readSdContentVersion(volume: SdVolume): Promise<Observed<string>> {
  const source = `/${EDGETX_SDCARD_VERSION_FILE}`;
  const result = await readTextFile(volume, EDGETX_SDCARD_VERSION_FILE);
  if (result.kind === 'absent') return { status: 'absent', source };
  if (result.kind === 'error') return { status: 'unreadable', source, detail: result.detail };
  const value = parseSdContentVersion(result.text);
  if (value === null) return { status: 'unreadable', source, detail: 'file is empty' };
  return { status: 'read', value, source };
}

const RADIO_YML_SOURCE = `/${EDGETX_RADIO_SETTINGS_FILE} (written by the firmware that last saved radio settings)`;

async function readRadioSettings(
  volume: SdVolume,
): Promise<{ firmwareVersion: Observed<string>; board: Observed<EdgeTxBoard> }> {
  const result = await readTextFile(volume, EDGETX_RADIO_SETTINGS_FILE);
  if (result.kind === 'absent') {
    return {
      firmwareVersion: { status: 'absent', source: RADIO_YML_SOURCE },
      board: { status: 'absent', source: RADIO_YML_SOURCE },
    };
  }
  if (result.kind === 'error') {
    return {
      firmwareVersion: { status: 'unreadable', source: RADIO_YML_SOURCE, detail: result.detail },
      board: { status: 'unreadable', source: RADIO_YML_SOURCE, detail: result.detail },
    };
  }
  const semver = readYamlTopLevelScalar(result.text, 'semver');
  const flavour = readYamlTopLevelScalar(result.text, 'board');
  return {
    firmwareVersion:
      semver === null || semver === ''
        ? {
            status: 'unreadable',
            source: RADIO_YML_SOURCE,
            detail: 'no top-level `semver` key',
          }
        : { status: 'read', value: semver, source: RADIO_YML_SOURCE },
    board:
      flavour === null || flavour === ''
        ? { status: 'unreadable', source: RADIO_YML_SOURCE, detail: 'no top-level `board` key' }
        : {
            status: 'read',
            value: {
              flavour,
              ...(EDGETX_BOARD_NAMES[flavour] !== undefined
                ? { name: EDGETX_BOARD_NAMES[flavour] }
                : {}),
            },
            source: RADIO_YML_SOURCE,
          },
  };
}

/** heliup's own ID file. Only the id is load-bearing; the rest is provenance for a human. */
export interface RadioIdentityFile {
  readonly schemaVersion: 1;
  readonly radioId: string;
  readonly createdAt: string;
  /** What radio.yml said when the id was minted, so a swapped card is visible. */
  readonly board?: string;
  readonly note?: string;
}

/** Runtime validator for `/HELIUP/radio.json`. Rejects malformed JSON shapes. */
export function parseRadioIdentityFile(raw: unknown): RadioIdentityFile | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record['radioId'] !== 'string' || record['radioId'] === '') return null;
  if (record['schemaVersion'] !== undefined && record['schemaVersion'] !== 1) return null;
  if (record['createdAt'] !== undefined && typeof record['createdAt'] !== 'string') return null;
  if (record['board'] !== undefined && typeof record['board'] !== 'string') return null;
  if (record['note'] !== undefined && typeof record['note'] !== 'string') return null;
  return {
    schemaVersion: 1,
    radioId: record['radioId'],
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : '',
    ...(typeof record['board'] === 'string' ? { board: record['board'] } : {}),
    ...(typeof record['note'] === 'string' ? { note: record['note'] } : {}),
  };
}

async function readRadioIdentity(volume: SdVolume): Promise<Observed<string>> {
  const source = `/${HELIUP_RADIO_FILE}`;
  const result = await readTextFile(volume, HELIUP_RADIO_FILE);
  if (result.kind === 'absent') return { status: 'absent', source };
  if (result.kind === 'error') return { status: 'unreadable', source, detail: result.detail };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch (error) {
    return {
      status: 'unreadable',
      source,
      detail: error instanceof Error ? error.message : 'invalid JSON',
    };
  }
  const identity = parseRadioIdentityFile(parsed);
  if (identity === null) {
    return { status: 'unreadable', source, detail: 'invalid radio identity file' };
  }
  return { status: 'read', value: identity.radioId, source };
}

/**
 * Everything a card can say about which radio it belongs to. Read-only: it
 * creates nothing and changes nothing, so it is safe to run against a card
 * the operator has not agreed to let heliup modify.
 */
export async function inspectRadioSdCard(volume: SdVolume): Promise<RadioSdCard> {
  const root = await listDir(volume, '');
  if (root.kind !== 'dir') {
    // The volume root could not be listed at all. Nothing below is knowable,
    // and saying so is the whole point of this shape: no field claims 'absent'.
    const detail = root.kind === 'error' ? root.detail : 'volume root is missing';
    const unreadable: Observed<never> = { status: 'unreadable', source: '/', detail };
    return {
      rootDirs: [],
      looksLikeEdgeTx: false,
      colorLcd: unreadable,
      sdContentVersion: unreadable,
      firmwareVersion: unreadable,
      board: unreadable,
      heliupRadioId: unreadable,
    };
  }

  const rootDirs = root.entries
    .filter((entry) => entry.kind === 'dir')
    .map((entry) => entry.name.toUpperCase())
    .sort();
  const known = new Set(EDGETX_ROOT_DIRS.map((dir) => foldPath(dir)));
  const matches = rootDirs.filter((dir) => known.has(dir));
  const looksLikeEdgeTx = matches.length >= 2;

  const settings = await readRadioSettings(volume);
  const present = new Set(rootDirs);
  const colorHits = EDGETX_COLOR_ONLY_DIRS.filter((dir) => present.has(foldPath(dir)));

  return {
    rootDirs,
    looksLikeEdgeTx,
    colorLcd: looksLikeEdgeTx
      ? {
          status: 'read',
          value: colorHits.length > 0,
          source: `root directories (${colorHits.length > 0 ? colorHits.join(', ') : 'none of IMAGES/LAYOUTS/THEMES/WIDGETS'})`,
        }
      : { status: 'absent', source: 'root directory listing' },
    sdContentVersion: await readSdContentVersion(volume),
    firmwareVersion: settings.firmwareVersion,
    board: settings.board,
    heliupRadioId: await readRadioIdentity(volume),
  };
}

export interface EnsureRadioIdentityOptions {
  /**
   * Id to mint if the card has none. Supplied by the caller — the registry
   * already owns id generation, and core stays deterministic by not inventing
   * one here.
   */
  readonly radioId: string;
  readonly now?: () => Date;
  readonly note?: string;
}

export interface RadioIdentityResult {
  readonly radioId: string;
  /** False when the card already had an id and heliup left it alone. */
  readonly minted: boolean;
  /**
   * Set when the card's recorded board no longer matches radio.yml. The card
   * has been moved between handsets, or the radio was replaced under it —
   * either way the registry entry this id points at may be the wrong radio.
   */
  readonly boardChanged?: { readonly recorded: string; readonly current: string };
}

/**
 * Read the card's heliup id, minting one only if there is none.
 *
 * Never overwrites an existing id, and never overwrites a file it could not
 * parse: an unreadable `radio.json` is left exactly as it is and reported, so
 * that whatever is in there can be recovered by a human. Silently replacing
 * it would break the link between this card and its registry entry — every
 * snapshot and every pinned baseline hangs off that link.
 */
export async function ensureRadioIdentity(
  volume: SdVolume,
  options: EnsureRadioIdentityOptions,
): Promise<RadioIdentityResult> {
  const existing = await readTextFile(volume, HELIUP_RADIO_FILE);
  if (existing.kind === 'error') {
    throw new Error(
      `heliup radio id file /${HELIUP_RADIO_FILE} exists but could not be read (${existing.detail}); ` +
        'refusing to overwrite it',
    );
  }
  const settings = await readRadioSettings(volume);
  const currentBoard = settings.board.status === 'read' ? settings.board.value.flavour : undefined;

  if (existing.kind === 'file') {
    let raw: unknown;
    try {
      raw = JSON.parse(existing.text);
    } catch {
      raw = undefined;
    }
    const parsed = parseRadioIdentityFile(raw);
    if (parsed !== null) {
      const recorded = parsed.board;
      return {
        radioId: parsed.radioId,
        minted: false,
        ...(recorded !== undefined && currentBoard !== undefined && recorded !== currentBoard
          ? { boardChanged: { recorded, current: currentBoard } }
          : {}),
      };
    }
    throw new Error(
      `heliup radio id file /${HELIUP_RADIO_FILE} is present but carries no valid radioId; ` +
        'refusing to overwrite it',
    );
  }

  const file: RadioIdentityFile = {
    schemaVersion: 1,
    radioId: options.radioId,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    ...(currentBoard !== undefined ? { board: currentBoard } : {}),
    ...(options.note !== undefined ? { note: options.note } : {}),
  };
  await volume.write(HELIUP_RADIO_FILE, new TextEncoder().encode(JSON.stringify(file, null, 2)));
  return { radioId: options.radioId, minted: true };
}
