// SPDX-License-Identifier: GPL-3.0-only

/**
 * Backing up the one thing on a radio that has no upstream.
 *
 * Source of truth decides the operations. Firmware and the Lua suite come from
 * upstream, so heliup resolves a version, fetches it, and never needs a backup
 * — it can always fetch again. A pilot's MODELS have no upstream, no version
 * and no way to be reconstructed, so back-up-and-restore is the ONLY thing
 * heliup can offer, and "update your models" is not a coherent operation.
 *
 * heliup snapshots a flight controller before every flash and an ESC's settings
 * before every write. Until this module it took nothing at all before touching
 * a radio card — while `layout.ts` already said in prose that MODELS are "the
 * pilot's own work".
 */

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from './mockVolume.js';
import {
  RADIO_STATE_EXCLUDED,
  backupRadioState,
  describeRadioRestore,
  isRadioStatePath,
  planRadioRestore,
  type RadioStateBackup,
} from './state.js';

const card = (extra: Record<string, string> = {}): FatSdVolume =>
  FatSdVolume.from({
    'RADIO/radio.yml': 'board: tx15\nsemver: 2.12.2\n',
    'RADIO/models.yml': 'models:\n  - filename: model01.yml\n',
    'MODELS/model01.yml': 'header:\n  name: Goosky S2\n',
    'MODELS/model02.yml': 'header:\n  name: Logo 200\n',
    // Everything below is upstream's or disposable, and must not be swept up.
    'SOUNDS/en/SYSTEM/0.wav': 'riff',
    'SCRIPTS/RF2/tool.lua': '-- suite',
    'WIDGETS/RfTool/main.lua': '-- widget',
    'LOGS/model01-2026-08-05.csv': 'time,rssi',
    'THEMES/EdgeTX/theme.yml': 'name: default',
    ...extra,
  });

describe('what counts as the pilot’s own work', () => {
  it('claims MODELS and RADIO', () => {
    expect(isRadioStatePath('MODELS/model01.yml')).toBe(true);
    expect(isRadioStatePath('RADIO/radio.yml')).toBe(true);
  });

  it('claims nothing upstream ships or the radio regenerates', () => {
    for (const path of [
      'SOUNDS/en/SYSTEM/0.wav',
      'SCRIPTS/RF2/tool.lua',
      'WIDGETS/RfTool/main.lua',
      'LOGS/x.csv',
      'THEMES/EdgeTX/theme.yml',
      'IMAGES/heli.png',
    ]) {
      expect(isRadioStatePath(path), path).toBe(false);
    }
  });

  it('states its exclusions rather than leaving them implicit', () => {
    // "heliup backed up my radio" must not be heard as a claim about files it
    // never read, so every excluded tree carries its reason.
    for (const dir of ['SOUNDS', 'THEMES', 'LOGS', 'SCRIPTS', 'WIDGETS']) {
      expect(RADIO_STATE_EXCLUDED[dir], dir).toBeTruthy();
    }
  });
});

describe('taking the backup', () => {
  it('reads every model and the radio settings, and nothing else', async () => {
    const backup = await backupRadioState(card(), { now: () => new Date('2026-08-05T12:00:00Z') });
    expect(backup.files.map((f) => f.path)).toEqual([
      'MODELS/model01.yml',
      'MODELS/model02.yml',
      'RADIO/models.yml',
      'RADIO/radio.yml',
    ]);
    expect(backup.takenAt).toBe('2026-08-05T12:00:00.000Z');
    expect(backup.totalBytes).toBeGreaterThan(0);
    expect(backup.unreadable).toEqual([]);
  });

  it('RECORDS a file it could not read instead of skipping it', async () => {
    // A backup missing a model is worse than no backup, because it will be
    // trusted — and the one moment a pilot reads the file list is when
    // something has already gone wrong.
    const volume = card();
    const failing = new FatSdVolume({ failOn: { 'MODELS/model02.yml': 'I/O error' } });
    for (const file of await backupRadioState(volume).then((b) => b.files)) {
      failing.put(file.path, file.data);
    }
    const backup = await backupRadioState(failing);
    expect(backup.unreadable.map((u) => u.path)).toContain('MODELS/model02.yml');
    expect(backup.files.map((f) => f.path)).not.toContain('MODELS/model02.yml');
  });

  it('treats a fresh card with no MODELS as empty, not as broken', async () => {
    const backup = await backupRadioState(FatSdVolume.from({ 'RADIO/radio.yml': 'board: tx15\n' }));
    expect(backup.files.map((f) => f.path)).toEqual(['RADIO/radio.yml']);
    expect(backup.unreadable).toEqual([]);
  });
});

describe('planning a restore', () => {
  async function backupOf(volume: FatSdVolume, board?: string): Promise<RadioStateBackup> {
    return backupRadioState(volume, board !== undefined ? { board } : {});
  }

  const digests = (backup: RadioStateBackup): Map<string, string> =>
    new Map(backup.files.map((f) => [f.path, f.digest]));

  it('writes nothing when the card already matches', async () => {
    const backup = await backupOf(card());
    const plan = planRadioRestore(backup, digests(backup));
    expect(plan.writes).toBe(0);
    expect(plan.unchanged).toBe(4);
    expect(plan.blockers).toEqual([]);
  });

  it('writes only what differs', async () => {
    const backup = await backupOf(card());
    const present = digests(backup);
    present.set('MODELS/model01.yml', 'a-different-digest');
    const plan = planRadioRestore(backup, present);
    expect(plan.writes).toBe(1);
    expect(plan.steps.find((s) => s.path === 'MODELS/model01.yml')?.verdict).toBe('write');
  });

  it('NEVER deletes a model that is not in the backup', async () => {
    // The opposite of the Lua sync, and the difference IS the source of truth:
    // the sync owns its files and can re-fetch anything it removes, while a
    // model heliup deleted is gone for good. A restore that only adds and
    // overwrites can be wrong; one that deletes can be unrecoverable.
    const backup = await backupOf(card());
    const present = digests(backup);
    present.set('MODELS/model99.yml', 'a-model-added-since');
    const plan = planRadioRestore(backup, present);
    expect(plan.steps.some((s) => s.path === 'MODELS/model99.yml')).toBe(false);
    expect(describeRadioRestore(plan).join(' ')).toMatch(/never deletes/);
  });

  it('BLOCKS a backup taken from a different radio', async () => {
    // Another radio's models are not a merge conflict, they are a different
    // handset's setup — the same class of hazard as importing another
    // helicopter's servo trims.
    const backup = await backupOf(card(), 'tx15');
    const plan = planRadioRestore(backup, digests(backup), { board: 'x9dp' });
    expect(plan.blockers.join(' ')).toMatch(/taken from a tx15 and this card is a x9dp/);
  });

  it('allows a restore when the board matches, case aside', async () => {
    const backup = await backupOf(card(), 'TX15');
    expect(planRadioRestore(backup, digests(backup), { board: 'tx15' }).blockers).toEqual([]);
  });

  it('BLOCKS an empty backup rather than reporting a clean no-op', async () => {
    const empty = await backupRadioState(FatSdVolume.from({}));
    expect(planRadioRestore(empty, new Map()).blockers.join(' ')).toMatch(/no files/);
  });

  it('REFUSES an entry outside MODELS/ and RADIO/', async () => {
    // Only reachable from a hand-edited or corrupted backup, and worth
    // catching: these paths are otherwise written blind onto a card.
    const backup: RadioStateBackup = {
      takenAt: '2026-08-05T12:00:00.000Z',
      files: [{ path: 'SCRIPTS/RF2/tool.lua', data: new Uint8Array([1]), digest: 'x' }],
      totalBytes: 1,
      unreadable: [],
    };
    const plan = planRadioRestore(backup, new Map());
    expect(plan.refusals).toBe(1);
    expect(plan.steps[0]?.reason).toMatch(/outside MODELS\/ and RADIO\//);
  });
});
