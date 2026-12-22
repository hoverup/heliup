// SPDX-License-Identifier: GPL-3.0-only

import { FatSdVolume, MemoryRegistryStore, Registry } from '@heliup/core';
import { describe, expect, it } from 'vitest';
import { mountRadio } from './radio.js';
import { backupRadioSdCard } from './radioBackup.js';

async function openMountedRadio(files: Readonly<Record<string, string | Uint8Array>>) {
  const volume = FatSdVolume.from({
    'edgetx.sdcard.version': '2.12.1',
    'RADIO/radio.yml': 'board: tx15\n',
    ...files,
  });
  const registry = await Registry.open(new MemoryRegistryStore(), {
    now: () => new Date('2026-12-21T07:00:00.000Z'),
  });
  const mount = await mountRadio({ volume, registry });
  return { volume, registry, mount };
}

describe('backupRadioSdCard', () => {
  it('collects user-data files, hashes deterministically, and appends a user-data journal entry', async () => {
    const files = {
      'MODELS/model01.yml': 'name: Goosky S2\n',
      'IMAGES/s2.png': new Uint8Array([1, 2, 3, 4]),
      'THEMES/default/theme.yml': 'name: default\n',
      'WIDGETS/Stats/main.lua': 'return {}\n',
      'SOUNDS/en/beep.wav': new Uint8Array([9, 9, 9]),
      'LOGS/log.csv': 't,v\n',
    };
    const { registry, mount } = await openMountedRadio(files);
    const logs: string[] = [];
    const progress: number[] = [];

    const result = await backupRadioSdCard({
      mount,
      registry,
      onLog: (m) => logs.push(m),
      onProgress: (n) => progress.push(n),
      now: () => new Date('2026-12-21T07:05:00.000Z'),
    });

    expect(result.includedDirs).toEqual(['RADIO', 'MODELS', 'IMAGES', 'THEMES', 'WIDGETS']);
    expect(result.files.map((f) => f.path)).toEqual([
      'IMAGES/s2.png',
      'MODELS/model01.yml',
      'RADIO/radio.yml',
      'THEMES/default/theme.yml',
      'WIDGETS/Stats/main.lua',
    ]);
    expect(result.unreadable).toEqual([]);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
    expect(logs.some((line) => line.includes('5 files'))).toBe(true);

    // Journal entry recorded with exact typed schema.
    const entries = registry.journalEntries(mount.radio.id, {
      device: 'sd',
      facet: 'user-data',
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      device: 'sd',
      facet: 'user-data',
      cause: 'capture',
      when: '2026-12-21T07:05:00.000Z',
      content: { kind: 'none' },
    });
    expect(entries[0]!.note).toMatch(/^SD backup \(5 files · /);
    expect(entries[0]!.fingerprint.subject).toBe('radio-user-data');
    expect(entries[0]!.fingerprint.hex).toBe(result.sha256);

    // Repeat backup yields identical SHA-256 fingerprint.
    const repeat = await backupRadioSdCard({ mount, registry });
    expect(repeat.sha256).toBe(result.sha256);
  });

  it('produces a different fingerprint when any user-data file changes', async () => {
    const a = await openMountedRadio({ 'MODELS/model01.yml': 'name: S2\n' });
    const b = await openMountedRadio({ 'MODELS/model01.yml': 'name: S2 v2\n' });

    const resA = await backupRadioSdCard({ mount: a.mount, registry: a.registry });
    const resB = await backupRadioSdCard({ mount: b.mount, registry: b.registry });

    expect(resA.sha256).not.toBe(resB.sha256);
  });
});
