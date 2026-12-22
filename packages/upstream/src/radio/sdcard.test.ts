// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from '@heliup/core';
import {
  ensureRadioIdentity,
  inspectRadioSdCard,
  parseSdContentVersion,
  readYamlTopLevelScalar,
} from './sdcard.js';

/**
 * A RadioMaster TX15 card as EdgeTX leaves it. Root layout and the
 * `edgetx.sdcard.version` contents are from the real `c480x320.zip` of
 * edgetx-sdcard v2.12.1 (`sdcard.json` maps "RadioMaster TX15" to that
 * variant). `radio.yml` is assembled from EdgeTX's own writer rather than
 * captured from a handset: `struct_RadioData` emits `semver` then `board`
 * through `w_semver`/`w_board`, the separator is `": "` and the line ending
 * is CRLF (`yaml_tree_walker.cpp:151`), top-level keys are unindented, and
 * `FLAVOUR` for this target is `tx15`
 * (`radio/src/targets/tx15/CMakeLists.txt:66`).
 */
const RADIO_YML = [
  'semver: 2.11.5',
  'board: tx15',
  'manuallyEdited: 0',
  'calib:',
  '   - mid: 1024',
  '     spanNeg: 800',
].join('\r\n');

function tx15Card(overrides: Record<string, string> = {}): FatSdVolume {
  return FatSdVolume.from({
    'edgetx.sdcard.version': '2.12.1\n',
    'RADIO/radio.yml': RADIO_YML,
    'RADIO/README.txt': 'radio settings live here',
    'MODELS/models.yml': '- name: Goosky S2 Ultra',
    'LOGS/readme.txt': 'logs',
    'SCRIPTS/TOOLS/readme.txt': 'tools',
    'SOUNDS/README.txt': 'sounds',
    'THEMES/readme.txt': 'themes',
    'WIDGETS/BattCheck/main.lua': 'return {}',
    ...overrides,
  });
}

describe('readYamlTopLevelScalar', () => {
  it('reads the keys EdgeTX writes, CRLF and all', () => {
    expect(readYamlTopLevelScalar(RADIO_YML, 'semver')).toBe('2.11.5');
    expect(readYamlTopLevelScalar(RADIO_YML, 'board')).toBe('tx15');
  });

  it('ignores indented keys', () => {
    // EdgeTX indents three spaces per level from level 2, so anything
    // indented belongs to a nested struct. A `board:` inside a calibration
    // entry is not the radio's board, and matching it would put a stranger's
    // string into the registry as this radio's identity.
    const nested = ['calib:', '   - board: notaboard', 'board: tx15'].join('\r\n');
    expect(readYamlTopLevelScalar(nested, 'board')).toBe('tx15');
  });

  it('returns null rather than guessing when the key is missing', () => {
    expect(readYamlTopLevelScalar('semver: 2.11.5\r\n', 'board')).toBeNull();
  });
});

describe('parseSdContentVersion', () => {
  it('accepts every form the file has shipped in', () => {
    // Read out of edgetx-sdcard at each tag. The trailing newline appeared at
    // v2.9.0; before that there was none.
    expect(parseSdContentVersion('2.8')).toBe('2.8');
    expect(parseSdContentVersion('2.12.1\n')).toBe('2.12.1');
    expect(parseSdContentVersion('2.4V0037')).toBe('2.4V0037');
  });

  it('treats an empty marker as unreadable, not as a version', () => {
    expect(parseSdContentVersion('   \n')).toBeNull();
  });
});

describe('inspectRadioSdCard', () => {
  it('reads the firmware version and board from radio.yml', async () => {
    const card = await inspectRadioSdCard(tx15Card());
    expect(card.looksLikeEdgeTx).toBe(true);
    expect(card.firmwareVersion).toMatchObject({ status: 'read', value: '2.11.5' });
    expect(card.board).toMatchObject({
      status: 'read',
      value: { flavour: 'tx15', name: 'RadioMaster TX15' },
    });
    // The provenance has to travel with the reading: radio.yml is written on
    // save, so it describes the build that last wrote settings, not
    // necessarily the one running now.
    expect(card.firmwareVersion.status === 'read' && card.firmwareVersion.source).toMatch(
      /last saved radio settings/,
    );
  });

  it('keeps the SD content version and the firmware version apart', async () => {
    // This is the trap. edgetx-sdcard v2.10.0 and v2.10.5 both ship "2.10",
    // and nothing rewrites the file when the radio is reflashed — the string
    // `edgetx.sdcard.version` does not appear anywhere in EdgeTX's C++
    // sources. Reporting it as the EdgeTX version would tell an operator
    // running 2.11.5 firmware on a 2.10 card that their radio is out of date,
    // and a manifest range like ">=2.10" would be evaluated against the wrong
    // number entirely.
    const card = await inspectRadioSdCard(
      tx15Card({ 'edgetx.sdcard.version': '2.10\n', 'RADIO/radio.yml': 'semver: 2.11.5\r\nboard: tx15\r\n' }),
    );
    expect(card.sdContentVersion).toMatchObject({ status: 'read', value: '2.10' });
    expect(card.firmwareVersion).toMatchObject({ status: 'read', value: '2.11.5' });
  });

  it('reports an unknown flavour verbatim instead of guessing a radio', async () => {
    const card = await inspectRadioSdCard(
      tx15Card({ 'RADIO/radio.yml': 'semver: 2.11.5\r\nboard: someNewRadio\r\n' }),
    );
    expect(card.board).toMatchObject({ status: 'read', value: { flavour: 'someNewRadio' } });
    expect(card.board.status === 'read' && card.board.value.name).toBeUndefined();
  });

  it("says 'absent' when it looked and 'unreadable' when it could not tell", async () => {
    // The distinction the whole Observed type exists for. A card with no
    // radio.yml is a fresh card; a card whose radio.yml cannot be read is a
    // card in trouble, and heliup must not present the second as the first.
    const missing = await inspectRadioSdCard(
      FatSdVolume.from({ 'MODELS/x.yml': 'a', 'SCRIPTS/TOOLS/readme.txt': 'b' }),
    );
    expect(missing.firmwareVersion.status).toBe('absent');
    expect(missing.sdContentVersion.status).toBe('absent');

    const broken = tx15Card();
    broken.failNext('RADIO/radio.yml', 'CRC error');
    const unreadable = await inspectRadioSdCard(broken);
    expect(unreadable.firmwareVersion).toMatchObject({
      status: 'unreadable',
      detail: 'CRC error',
    });
  });

  it('claims nothing at all when the volume root will not list', async () => {
    const volume = tx15Card();
    volume.failNext('', 'no card inserted');
    const card = await inspectRadioSdCard(volume);
    // Not a single field may read 'absent' here: heliup did not look, so it
    // knows nothing, and "no EdgeTX found" would be a lie about a card it
    // never opened.
    for (const observed of [
      card.sdContentVersion,
      card.firmwareVersion,
      card.board,
      card.heliupRadioId,
    ]) {
      expect(observed.status).toBe('unreadable');
    }
    expect(card.looksLikeEdgeTx).toBe(false);
  });

  it('needs more than one matching directory to call a volume a radio card', async () => {
    // Anyone can have a SCRIPTS folder on a USB stick. Writing a Lua suite
    // onto the wrong volume is not destructive, but claiming it is a radio is
    // how a registry entry gets attached to a stranger's drive.
    const notACard = await inspectRadioSdCard(FatSdVolume.from({ 'SCRIPTS/notes.txt': 'x' }));
    expect(notACard.looksLikeEdgeTx).toBe(false);
    expect(notACard.colorLcd.status).toBe('absent');
  });

  it('treats the colour-LCD directories as a hint with its evidence attached', async () => {
    const colour = await inspectRadioSdCard(tx15Card());
    expect(colour.colorLcd).toMatchObject({ status: 'read', value: true });
    expect(colour.colorLcd.status === 'read' && colour.colorLcd.source).toMatch(/THEMES|WIDGETS/);
  });
});

describe('ensureRadioIdentity', () => {
  it('mints an id once and never again', async () => {
    const volume = tx15Card();
    const first = await ensureRadioIdentity(volume, {
      radioId: 'radio-1',
      now: () => new Date('2026-08-04T10:00:00Z'),
    });
    expect(first).toMatchObject({ radioId: 'radio-1', minted: true });

    const second = await ensureRadioIdentity(volume, { radioId: 'radio-2' });
    // The registry entry, its pinned baselines and its links all hang off this id.
    // Replacing it because a caller passed a different one would silently
    // orphan every one of them.
    expect(second).toMatchObject({ radioId: 'radio-1', minted: false });
    expect(volume.writtenPaths().filter((path) => path === 'HELIUP/radio.json')).toHaveLength(1);
  });

  it('records the board so a card moved between handsets shows up', async () => {
    const volume = tx15Card();
    await ensureRadioIdentity(volume, { radioId: 'radio-1' });
    const moved = FatSdVolume.from({
      'edgetx.sdcard.version': '2.12.1\n',
      'RADIO/radio.yml': 'semver: 2.11.5\r\nboard: tx16s\r\n',
      'MODELS/models.yml': '- name: other',
      'HELIUP/radio.json': new TextDecoder().decode(await volume.read('HELIUP/radio.json')),
    });
    const result = await ensureRadioIdentity(moved, { radioId: 'radio-9' });
    expect(result).toMatchObject({
      radioId: 'radio-1',
      minted: false,
      boardChanged: { recorded: 'tx15', current: 'tx16s' },
    });
  });

  it('refuses to overwrite an id file it cannot understand', async () => {
    // Whatever is in there is the only link between this card and its
    // history. Replacing it silently would make heliup look like it worked
    // while the previous radio's snapshots became unreachable.
    const volume = tx15Card({ 'HELIUP/radio.json': '{ not json' });
    await expect(ensureRadioIdentity(volume, { radioId: 'radio-1' })).rejects.toThrow(
      /refusing to overwrite/,
    );
    expect(volume.writtenPaths()).toHaveLength(0);
  });

  it('rejects valid JSON whose shape does not match RadioIdentityFile', async () => {
    const badSchema = tx15Card({
      'HELIUP/radio.json': JSON.stringify({ schemaVersion: 2, radioId: 'radio-1' }),
    });
    const inspected = await inspectRadioSdCard(badSchema);
    expect(inspected.heliupRadioId.status).toBe('unreadable');
    await expect(ensureRadioIdentity(badSchema, { radioId: 'radio-2' })).rejects.toThrow(
      /refusing to overwrite/,
    );
    expect(badSchema.writtenPaths()).toHaveLength(0);

    const badBoard = tx15Card({
      'HELIUP/radio.json': JSON.stringify({ schemaVersion: 1, radioId: 'radio-1', board: 123 }),
    });
    await expect(ensureRadioIdentity(badBoard, { radioId: 'radio-2' })).rejects.toThrow(
      /refusing to overwrite/,
    );
    expect(badBoard.writtenPaths()).toHaveLength(0);
  });

  it('touches nothing but its own file', async () => {
    const volume = tx15Card();
    await ensureRadioIdentity(volume, { radioId: 'radio-1' });
    expect(volume.writtenPaths()).toEqual(['HELIUP/radio.json']);
    expect(volume.removedPaths()).toEqual([]);
  });
});
