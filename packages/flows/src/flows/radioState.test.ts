// SPDX-License-Identifier: GPL-3.0-only

/**
 * Getting a pilot's models off a card and back onto it.
 *
 * These are the only files heliup touches that have no upstream: no version to
 * resolve, nowhere to fetch from, no way to reconstruct them. Backup and
 * restore are the whole vocabulary, and every test here is about not being
 * trusted more than heliup deserves — a backup that silently omitted a model
 * would be worse than none, because it would be relied on.
 */

import { describe, expect, it } from 'vitest';
import { FatSdVolume, MemoryRegistryStore, Registry } from '@heliup/core';
import { mountRadio } from './radio.js';
import {
  RADIO_BACKUP_FORMAT,
  RadioBackupFormatError,
  backupRadioToFile,
  parseRadioBackupFile,
  restoreRadioFromFile,
} from './radioState.js';

const CARD = {
  'RADIO/radio.yml': 'board: tx16s\r\nsemver: 2.10.5\r\n',
  'RADIO/models.yml': 'models:\r\n  - filename: model01.yml\r\n',
  'MODELS/model01.yml': 'header:\r\n  name: Goosky S2\r\n',
  'MODELS/model02.yml': 'header:\r\n  name: Logo 200\r\n',
  'SCRIPTS/README.txt': 'scripts live here',
  'SOUNDS/en/SYSTEM/0.wav': 'riff-upstream',
  'edgetx.sdcard.version': '2.10\r\n',
};

async function mount(files: Record<string, string> = CARD) {
  const volume = FatSdVolume.from(files);
  const registry = await Registry.open(new MemoryRegistryStore());
  let n = 0;
  const m = await mountRadio({ volume, registry, newCardId: () => `sd-test-${++n}` });
  return { mount: m, volume };
}

describe('taking a backup the operator can keep', () => {
  it('captures the models and radio settings, and nothing upstream ships', async () => {
    const { mount: m } = await mount();
    const { file } = await backupRadioToFile({ mount: m });
    expect(file.files.map((f) => f.path)).toEqual([
      'MODELS/model01.yml',
      'MODELS/model02.yml',
      'RADIO/models.yml',
      'RADIO/radio.yml',
    ]);
    expect(file.kind).toBe('heliup-radio-state');
    expect(file.format).toBe(RADIO_BACKUP_FORMAT);
    expect(file.board).toBe('tx16s');
  });

  it('carries its own exclusions, so it cannot be read as a full-card backup', async () => {
    // "heliup backed up my radio" must not be heard as a claim about files it
    // never read — and the moment somebody reads this file is the moment
    // something has already gone wrong.
    const { mount: m } = await mount();
    const { file } = await backupRadioToFile({ mount: m });
    expect(Object.keys(file.excluded)).toContain('SOUNDS');
    expect(file.excluded['SOUNDS']).toMatch(/upstream/i);
  });

  it('round-trips byte for byte through the envelope', async () => {
    const { mount: m } = await mount();
    const { file } = await backupRadioToFile({ mount: m });
    const parsed = parseRadioBackupFile(JSON.stringify(file));
    expect(parsed.files).toHaveLength(4);
    const model = parsed.files.find((f) => f.path === 'MODELS/model01.yml');
    expect(new TextDecoder().decode(model!.data)).toBe('header:\r\n  name: Goosky S2\r\n');
  });
});

describe('a backup file is untrusted input', () => {
  it('refuses text that is not JSON', () => {
    expect(() => parseRadioBackupFile('not json')).toThrow(RadioBackupFormatError);
  });

  it('refuses JSON that is not a heliup radio backup', () => {
    // The next thing that happens to this is writing it onto a card.
    expect(() => parseRadioBackupFile('{"files":[]}')).toThrow(/heliup-radio-state marker/);
  });

  it('refuses a format it does not read', () => {
    expect(() =>
      parseRadioBackupFile('{"kind":"heliup-radio-state","format":99,"files":[]}'),
    ).toThrow(/format 99/);
  });

  it('refuses an entry missing its bytes', () => {
    expect(() =>
      parseRadioBackupFile(
        `{"kind":"heliup-radio-state","format":${RADIO_BACKUP_FORMAT},"files":[{"path":"MODELS/a.yml"}]}`,
      ),
    ).toThrow(/missing path, digest or base64/);
  });
});

describe('restoring', () => {
  const yes = async (): Promise<boolean> => true;

  it('writes nothing when the card already matches, and asks nothing either', async () => {
    // A no-op restore that opened a confirmation dialog would teach the
    // operator to click through them.
    const { mount: m } = await mount();
    const { backup } = await backupRadioToFile({ mount: m });
    let asked = false;
    const outcome = await restoreRadioFromFile({
      mount: m,
      backup,
      confirm: async () => {
        asked = true;
        return true;
      },
    });
    expect(outcome.written).toBe(0);
    expect(asked).toBe(false);
  });

  it('puts back a model that was changed on the card', async () => {
    const { mount: m } = await mount();
    const { backup } = await backupRadioToFile({ mount: m });
    await m.volume.write('MODELS/model01.yml', new TextEncoder().encode('WRECKED'));

    const outcome = await restoreRadioFromFile({ mount: m, backup, confirm: yes });
    expect(outcome.written).toBe(1);
    expect(new TextDecoder().decode(await m.volume.read('MODELS/model01.yml'))).toBe(
      'header:\r\n  name: Goosky S2\r\n',
    );
  });

  it('NEVER deletes a model added since the backup', async () => {
    // The opposite of the Lua sync, and the difference is the source of truth:
    // the sync can re-fetch what it removes; a model heliup deleted is gone.
    const { mount: m } = await mount();
    const { backup } = await backupRadioToFile({ mount: m });
    await m.volume.write('MODELS/model99.yml', new TextEncoder().encode('added later'));
    await m.volume.write('MODELS/model01.yml', new TextEncoder().encode('WRECKED'));

    await restoreRadioFromFile({ mount: m, backup, confirm: yes });
    expect(await m.volume.exists('MODELS/model99.yml')).toBe(true);
  });

  it('REFUSES a backup taken from a different handset', async () => {
    // Another radio's models are not a merge conflict — it is a different
    // aircraft's setup on this handset, the same hazard as importing another
    // helicopter's servo trims.
    const { mount: m } = await mount();
    const { backup } = await backupRadioToFile({ mount: m });
    const foreign = { ...backup, board: 'x9dp' };
    await expect(
      restoreRadioFromFile({ mount: m, backup: foreign, confirm: yes }),
    ).rejects.toThrow(/taken from a x9dp and this card is a tx16s/);
  });

  it('writes nothing when the operator says no', async () => {
    const { mount: m } = await mount();
    const { backup } = await backupRadioToFile({ mount: m });
    await m.volume.write('MODELS/model01.yml', new TextEncoder().encode('WRECKED'));
    const outcome = await restoreRadioFromFile({
      mount: m,
      backup,
      confirm: async () => false,
    });
    expect(outcome.written).toBe(0);
    expect(new TextDecoder().decode(await m.volume.read('MODELS/model01.yml'))).toBe('WRECKED');
  });
});
