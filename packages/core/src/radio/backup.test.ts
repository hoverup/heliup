// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { RADIO_BACKUP_DIRS, collectRadioBackup } from './backup.js';
import { FatSdVolume } from './mockVolume.js';

describe('collectRadioBackup', () => {
  it('captures RADIO, MODELS, IMAGES, THEMES, and WIDGETS while excluding SOUNDS, LOGS, and FIRMWARE', async () => {
    const volume = FatSdVolume.from({
      'RADIO/radio.yml': 'board: tx15\n',
      'MODELS/model01.yml': 'name: S2 Ultra\n',
      'MODELS/nested/model02.yml': 'name: Raw 580\n',
      'IMAGES/s2.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      'THEMES/dark/theme.yml': 'name: dark\n',
      'WIDGETS/Custom/main.lua': 'return {}\n',
      'SOUNDS/en/hello.wav': new Uint8Array([1, 2, 3, 4]),
      'LOGS/flight.csv': 'time,vbat\n',
      'FIRMWARE/edgetx.bin': new Uint8Array([0xff, 0xee]),
    });

    const progress: number[] = [];
    const result = await collectRadioBackup(volume, {
      onProgress: (filesRead) => progress.push(filesRead),
    });

    expect(RADIO_BACKUP_DIRS).toEqual(['RADIO', 'MODELS', 'IMAGES', 'THEMES', 'WIDGETS']);
    expect(result.includedDirs).toEqual(['RADIO', 'MODELS', 'IMAGES', 'THEMES', 'WIDGETS']);
    expect(result.files.map((f) => f.path)).toEqual([
      'IMAGES/s2.png',
      'MODELS/model01.yml',
      'MODELS/nested/model02.yml',
      'RADIO/radio.yml',
      'THEMES/dark/theme.yml',
      'WIDGETS/Custom/main.lua',
    ]);
    expect(result.unreadable).toEqual([]);
    expect(result.totalBytes).toBe(result.files.reduce((sum, f) => sum + f.data.length, 0));
    expect(progress).toEqual([1, 2, 3, 4, 5, 6]);

    // Excluded directories must never be read or listed.
    const touched = volume.log.map((op) => op.path.toUpperCase());
    expect(touched.some((p) => p.startsWith('SOUNDS'))).toBe(false);
    expect(touched.some((p) => p.startsWith('LOGS'))).toBe(false);
    expect(touched.some((p) => p.startsWith('FIRMWARE'))).toBe(false);
  });

  it('skips absent directories cleanly', async () => {
    const volume = FatSdVolume.from({
      'RADIO/radio.yml': 'board: tx16s\n',
      'MODELS/model00.yml': 'name: Heli\n',
    });

    const result = await collectRadioBackup(volume);

    expect(result.includedDirs).toEqual(['RADIO', 'MODELS']);
    expect(result.files.map((f) => f.path)).toEqual(['MODELS/model00.yml', 'RADIO/radio.yml']);
    expect(result.unreadable).toEqual([]);
  });

  it('records unreadable files without dropping the rest of the backup', async () => {
    const volume = FatSdVolume.from({
      'RADIO/radio.yml': 'board: tx16s\n',
      'MODELS/model00.yml': 'name: Good\n',
      'MODELS/model01.yml': 'name: Bad\n',
    });
    volume.failNext('MODELS/model01.yml', 'CRC read error');

    const result = await collectRadioBackup(volume);

    expect(result.files.map((f) => f.path)).toEqual(['MODELS/model00.yml', 'RADIO/radio.yml']);
    expect(result.unreadable).toEqual([{ path: 'MODELS/model01.yml', detail: 'CRC read error' }]);
  });

  it('handles custom dirs and empty cards without errors', async () => {
    const empty = FatSdVolume.from({});
    const emptyResult = await collectRadioBackup(empty);
    expect(emptyResult).toEqual({
      files: [],
      totalBytes: 0,
      includedDirs: [],
      unreadable: [],
    });

    const volume = FatSdVolume.from({
      'RADIO/radio.yml': 'board: tx16s\n',
      'MODELS/model00.yml': 'name: Heli\n',
      'IMAGES/pic.png': new Uint8Array([1, 2]),
    });
    const subset = await collectRadioBackup(volume, { dirs: ['RADIO', 'MODELS'] });
    expect(subset.includedDirs).toEqual(['RADIO', 'MODELS']);
    expect(subset.files.map((f) => f.path)).toEqual(['MODELS/model00.yml', 'RADIO/radio.yml']);
  });

  it('never writes to or removes from the volume', async () => {
    const volume = FatSdVolume.from({
      'RADIO/radio.yml': 'board: tx16s\n',
      'MODELS/model00.yml': 'name: Heli\n',
    });

    await collectRadioBackup(volume);

    expect(volume.writtenPaths()).toEqual([]);
    expect(volume.removedPaths()).toEqual([]);
  });
});
