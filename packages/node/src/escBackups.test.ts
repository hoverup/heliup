// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredEscBackup } from '@heliup/flows';
import { EscBackupStoreError, FileEscBackupStore } from './escBackups.js';

let root: string;

beforeEach(async () => {
  root = join(await mkdtemp(join(tmpdir(), 'heliup-esc-')), 'esc-backups');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const backup = (over: Partial<StoredEscBackup> = {}): StoredEscBackup => ({
  id: 'esc0-2026-08-06T10-00-00-000Z',
  aircraftId: 'cafe0123beef4567deadd00d',
  escIndex: 0,
  takenAt: '2026-08-06T10:00:00.000Z',
  startAddress: 0x1000,
  signature: 0x1f06,
  mcu: 'STM32F051',
  escName: 'GOOSKY_3S_F421',
  version: '2.20',
  sha256: 'a'.repeat(64),
  application: Uint8Array.of(1, 2, 3, 4),
  settings: Uint8Array.of(9, 9),
  nameBlock: Uint8Array.of(7),
  ...over,
});

describe('FileEscBackupStore', () => {
  it('round-trips a backup byte for byte', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup());
    const back = await store.get('esc0-2026-08-06T10-00-00-000Z');
    expect(back?.application).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect(back?.settings).toEqual(Uint8Array.of(9, 9));
    expect(back?.nameBlock).toEqual(Uint8Array.of(7));
    expect(back?.escName).toBe('GOOSKY_3S_F421');
    expect(back?.signature).toBe(0x1f06);
  });

  // The one artifact worth having, readable by something that is not heliup: a
  // recovery path that needs heliup to work is not much of a recovery path.
  it('stores the application image as raw bytes the AM32 configurator could use', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup());
    const raw = await readFile(join(root, 'esc0-2026-08-06T10-00-00-000Z', 'application.bin'));
    expect(new Uint8Array(raw)).toEqual(Uint8Array.of(1, 2, 3, 4));
  });

  it('lists one aircraft’s backups newest first, and nobody else’s', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup({ id: 'a-1', takenAt: '2026-08-01T00:00:00.000Z' }));
    await store.put(backup({ id: 'a-2', takenAt: '2026-08-05T00:00:00.000Z' }));
    await store.put(backup({ id: 'b-1', aircraftId: 'other' }));
    const listed = await store.list('cafe0123beef4567deadd00d');
    expect(listed.map((entry) => entry.id)).toEqual(['a-2', 'a-1']);
  });

  it('answers "no such backup" rather than throwing for one it does not have', async () => {
    expect(await new FileEscBackupStore(root).get('a-1')).toBeUndefined();
    expect(await new FileEscBackupStore(root).list('anything')).toEqual([]);
  });

  // A store that throws on one damaged entry cannot list the nineteen good ones
  // beside it, and the list is what an operator reaches for after a bad flash.
  it('skips a damaged entry instead of failing the whole listing', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup({ id: 'good' }));
    await writeFile(join(root, 'not-a-backup'), 'rubbish');
    expect((await store.list('cafe0123beef4567deadd00d')).map((e) => e.id)).toEqual(['good']);
  });

  // The id arrives from the command line on a restore, and `..` there would
  // read bytes from anywhere on the disk and present them as an ESC image.
  it('refuses an id that could escape the store', async () => {
    const store = new FileEscBackupStore(root);
    await expect(store.get('../../etc/passwd')).rejects.toThrow(EscBackupStoreError);
    await expect(store.put(backup({ id: '../evil' }))).rejects.toThrow(EscBackupStoreError);
  });

  // A backup half-written when the process died must not be discoverable: a
  // partial backup that LISTS is worse than no backup, because it is the thing
  // an operator would reach for.
  it('leaves no staging directory in the listing', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup());
    expect((await readdir(root)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  // A collision means heliup is about to destroy a different copy of an ESC's
  // firmware. It must refuse and leave the original untouched.
  it('refuses to overwrite an existing backup ID and leaves the original intact', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup({ id: 'esc0-dup', version: '2.19', application: Uint8Array.of(1, 2, 3, 4) }));
    await expect(
      store.put(backup({ id: 'esc0-dup', version: '2.20', application: Uint8Array.of(9, 9, 9, 9) })),
    ).rejects.toThrow(/already exists/);
    const preserved = await store.get('esc0-dup');
    expect(preserved?.version).toBe('2.19');
    expect(preserved?.application).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect((await readdir(root)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('throws on corrupted sidecar JSON or invalid schema in get(), and warns while skipping in list()', async () => {
    const store = new FileEscBackupStore(root);
    await store.put(backup({ id: 'good' }));
    const badJsonDir = join(root, 'bad-json');
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, 'backup.json'), '{not-json');
    const badSchemaDir = join(root, 'bad-schema');
    await mkdir(badSchemaDir, { recursive: true });
    await writeFile(join(badSchemaDir, 'backup.json'), JSON.stringify({ id: 'bad-schema' }));

    await expect(store.get('bad-json')).rejects.toThrow(EscBackupStoreError);
    await expect(store.get('bad-schema')).rejects.toThrow(EscBackupStoreError);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const listed = await store.list('cafe0123beef4567deadd00d');
      expect(listed.map((e) => e.id)).toEqual(['good']);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
