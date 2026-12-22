// SPDX-License-Identifier: GPL-3.0-only

/**
 * These tests exist for one reason: **FAT is case-insensitive and the File
 * System Access API is not.**
 *
 * A real EdgeTX card carries `SCRIPTS`, but plenty carry `Scripts` — the
 * handset does not care, and neither does the filesystem it was formatted
 * with. `getDirectoryHandle('SCRIPTS', { create: true })` does not find
 * `Scripts`; it asks for a second directory with a different name, which on
 * FAT is the same directory. heliup would be writing the Lua suite somewhere
 * the handset may never read, and no error would be raised anywhere.
 *
 * So the fake below is deliberately case-SENSITIVE, exactly as the real API
 * is. If `FileSystemDirectoryVolume` ever stops folding, these fail.
 */

import { describe, expect, it } from 'vitest';
import {
  FileSystemDirectoryVolume,
  ensureSdRadioMarker,
  readSdRadioMarker,
} from './fsVolume.js';

/* --------------------------------------------------- a case-sensitive fake */

type Node = FakeDir | Uint8Array;

class FakeDir {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, Node>();
  entriesCalls = 0;
  keysCalls = 0;
  constructor(readonly name: string) {}

  private makeFileHandle(name: string): unknown {
    const dir = this;
    return {
      kind: 'file',
      name,
      async getFile() {
        const data = dir.children.get(name);
        const bytes = data instanceof Uint8Array ? data : new Uint8Array();
        return {
          size: bytes.length,
          async arrayBuffer() {
            return bytes.slice().buffer;
          },
        };
      },
      async createWritable() {
        return {
          async write(chunk: ArrayBuffer) {
            dir.children.set(name, new Uint8Array(chunk));
          },
          async close() {
            /* commit is the set above */
          },
        };
      },
    };
  }

  async *keys(): AsyncIterableIterator<string> {
    this.keysCalls += 1;
    for (const key of this.children.keys()) yield key;
  }

  async *entries(): AsyncIterableIterator<[string, unknown]> {
    this.entriesCalls += 1;
    for (const [key, value] of this.children) {
      yield [key, value instanceof FakeDir ? value : this.makeFileHandle(key)];
    }
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDir> {
    const found = this.children.get(name);
    if (found instanceof FakeDir) return found;
    if (found !== undefined) throw new Error(`${name} is a file`);
    if (options?.create !== true) throw new Error(`no such directory ${name}`);
    const made = new FakeDir(name);
    this.children.set(name, made);
    return made;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<unknown> {
    const found = this.children.get(name);
    if (found === undefined) {
      if (options?.create !== true) throw new Error(`no such file ${name}`);
      this.children.set(name, new Uint8Array());
    } else if (found instanceof FakeDir) {
      throw new Error(`${name} is a directory`);
    }
    return this.makeFileHandle(name);
  }

  async removeEntry(name: string, _options?: { recursive?: boolean }): Promise<void> {
    if (!this.children.delete(name)) throw new Error(`no such entry ${name}`);
  }
}

const volumeOf = (root: FakeDir): FileSystemDirectoryVolume =>
  new FileSystemDirectoryVolume(root as unknown as FileSystemDirectoryHandle);

const card = (): FakeDir => new FakeDir('');

describe('the card is FAT, so paths fold', () => {
  it('finds a directory the card spells differently', async () => {
    const root = card();
    await root.getDirectoryHandle('Scripts', { create: true });
    const volume = volumeOf(root);
    // Core asks in upper case; the card has mixed case. Same directory.
    expect(await volume.exists('SCRIPTS')).toBe(true);
  });

  it('writes INTO the existing directory rather than beside it', async () => {
    // The failure this file exists to prevent. A second `SCRIPTS` next to
    // `Scripts` is the same directory on FAT, so what the handset ends up
    // loading depends on how the OS resolved the collision — and heliup would
    // report a clean sync either way.
    const root = card();
    const scripts = await root.getDirectoryHandle('Scripts', { create: true });
    await scripts.getDirectoryHandle('Rf2', { create: true });

    const volume = volumeOf(root);
    await volume.write('SCRIPTS/RF2/main.lua', Uint8Array.of(1, 2, 3));

    expect([...root.children.keys()]).toEqual(['Scripts']);
    const rf2 = (await root.getDirectoryHandle('Scripts')).children.get('Rf2');
    expect(rf2).toBeInstanceOf(FakeDir);
    expect([...(rf2 as FakeDir).children.keys()]).toEqual(['main.lua']);
  });

  it('creates with the casing asked for when nothing is there', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('SCRIPTS/RF2/main.lua', Uint8Array.of(9));
    expect([...root.children.keys()]).toEqual(['SCRIPTS']);
  });

  it('reads back what it wrote, through a differently-cased path', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('Scripts/Rf2/main.lua', Uint8Array.of(4, 5, 6));
    expect(await volume.read('SCRIPTS/RF2/MAIN.LUA')).toEqual(Uint8Array.of(4, 5, 6));
  });

  it('removes an entry whatever case it is stored under', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('Scripts/Rf2/old.lua', Uint8Array.of(1));
    await volume.remove('SCRIPTS/RF2/OLD.LUA');
    expect(await volume.exists('Scripts/Rf2/old.lua')).toBe(false);
  });

  it('strips .. segments so paths cannot traverse directories', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('SCRIPTS/RF2/main.lua', Uint8Array.of(1));
    await volume.write('SCRIPTS/../../secret.lua', Uint8Array.of(2));
    expect(await volume.exists('SCRIPTS/secret.lua')).toBe(true);
    expect(await volume.exists('secret.lua')).toBe(false);
    expect(await volume.read('SCRIPTS/../secret.lua')).toEqual(Uint8Array.of(2));
  });
});

describe('absence is not failure', () => {
  it('lists a missing directory as empty', async () => {
    // Core's `listDir` distinguishes missing from unreadable, and a card with
    // no SCRIPTS directory is simply a card heliup has not written to yet.
    expect(await volumeOf(card()).list('SCRIPTS')).toEqual([]);
  });

  it('removes something that is not there without complaining', async () => {
    // A sync plans deletions from a listing that may be a moment stale. The
    // desired end state is "absent", and it already is.
    await expect(volumeOf(card()).remove('SCRIPTS/RF2/gone.lua')).resolves.toBeUndefined();
  });

  it('refuses to read a file that does not exist', async () => {
    // Reading, unlike removing, has no benign interpretation.
    await expect(volumeOf(card()).read('SCRIPTS/RF2/gone.lua')).rejects.toThrow(/no such file/);
  });
});

describe('listing', () => {
  it('reports directories as "dir", which is core s word', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('RADIO/radio.yml', Uint8Array.of(1));
    await volume.mkdirp('SCRIPTS/RF2');
    const entries = await volume.list('');
    expect(entries.map((entry) => entry.kind).every((kind) => kind === 'dir')).toBe(true);
    expect(entries.map((entry) => entry.name).sort()).toEqual(['RADIO', 'SCRIPTS']);
  });

  it('lists files and directories side by side', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('SCRIPTS/RF2/main.lua', Uint8Array.of(1));
    await volume.mkdirp('SCRIPTS/RF2/gfx');
    const entries = await volume.list('SCRIPTS/RF2');
    expect(entries).toContainEqual({ name: 'main.lua', kind: 'file' });
    expect(entries).toContainEqual({ name: 'gfx', kind: 'dir' });
  });
});

describe('radio marker helpers', () => {
  it('writes a 0-byte /HELIUP/<radio-id> marker and reads it back', async () => {
    const root = card();
    const volume = volumeOf(root);
    expect(await readSdRadioMarker(volume)).toBeUndefined();
    expect(await ensureSdRadioMarker(volume, 'radio-a1b2c3d4')).toBe(true);
    expect(await volume.exists('HELIUP/radio-a1b2c3d4')).toBe(true);
    expect((await volume.read('HELIUP/radio-a1b2c3d4')).byteLength).toBe(0);
    expect(await readSdRadioMarker(volume)).toBe('radio-a1b2c3d4');
  });

  it('ignores non-marker files in /HELIUP when reading', async () => {
    const root = card();
    const volume = volumeOf(root);
    await volume.write('HELIUP/radio.json', Uint8Array.of(123, 125));
    await volume.write('HELIUP/lua-suite.json', Uint8Array.of(123, 125));
    expect(await readSdRadioMarker(volume)).toBeUndefined();
    await volume.write('heliup/radio-DEADBEEF', new Uint8Array(0));
    expect(await readSdRadioMarker(volume)).toBe('radio-deadbeef');
  });

  it('silently returns false when the volume is read-only or rejects writes', async () => {
    const root = card();
    const writable = volumeOf(root);
    const readOnly = {
      list: (path: string) => writable.list(path),
      read: (path: string) => writable.read(path),
      exists: (path: string) => writable.exists(path),
      mkdirp: async () => {
        throw new Error('NotAllowedError: read-only');
      },
      write: async () => {
        throw new Error('NotAllowedError: read-only');
      },
      remove: async () => {
        throw new Error('NotAllowedError: read-only');
      },
    };
    expect(await ensureSdRadioMarker(readOnly, 'radio-12345678')).toBe(false);
  });

  it('skips creating a marker when the radio ID does not match the marker pattern', async () => {
    const root = card();
    const volume = volumeOf(root);
    expect(await ensureSdRadioMarker(volume, 'not-a-valid-id')).toBe(false);
    expect(await volume.exists('HELIUP')).toBe(false);
  });
});

describe('directory handle and entry caching', () => {
  it('lists each directory only once when reading multiple files sequentially or concurrently', async () => {
    const root = card();
    const scripts = await root.getDirectoryHandle('SCRIPTS', { create: true });
    const rf2 = await scripts.getDirectoryHandle('RF2', { create: true });
    rf2.children.set('a.lua', Uint8Array.of(1));
    rf2.children.set('b.lua', Uint8Array.of(2));
    rf2.children.set('c.lua', Uint8Array.of(3));
    rf2.children.set('d.lua', Uint8Array.of(4));

    const volume = volumeOf(root);
    // Concurrent reads on a cold cache must deduplicate directory enumeration.
    const [a, b] = await Promise.all([
      volume.read('SCRIPTS/RF2/a.lua'),
      volume.read('scripts/rf2/b.lua'),
    ]);
    // Sequential follow-up reads must reuse the cached handles and entries.
    const c = await volume.read('SCRIPTS/RF2/c.lua');
    const d = await volume.read('SCRIPTS/RF2/d.lua');
    const listed = await volume.list('SCRIPTS/RF2');

    expect([a, b, c, d]).toEqual([
      Uint8Array.of(1),
      Uint8Array.of(2),
      Uint8Array.of(3),
      Uint8Array.of(4),
    ]);
    expect(listed.map((e) => e.name).sort()).toEqual(['a.lua', 'b.lua', 'c.lua', 'd.lua']);
    expect(root.entriesCalls).toBe(1);
    expect(scripts.entriesCalls).toBe(1);
    expect(rf2.entriesCalls).toBe(1);
    expect(root.keysCalls + scripts.keysCalls + rf2.keysCalls).toBe(0);
  });

  it('invalidates cached entries on write, mkdirp, and remove (including removed subtrees)', async () => {
    const root = card();
    const volume = volumeOf(root);

    await volume.write('SCRIPTS/RF2/sub/one.lua', Uint8Array.of(10));
    expect(await volume.list('SCRIPTS/RF2/sub')).toEqual([{ name: 'one.lua', kind: 'file' }]);
    expect(await volume.read('SCRIPTS/RF2/sub/one.lua')).toEqual(Uint8Array.of(10));

    // Overwrite and add sibling file in the cached directory.
    await volume.write('SCRIPTS/RF2/sub/one.lua', Uint8Array.of(20));
    await volume.write('SCRIPTS/RF2/sub/two.lua', Uint8Array.of(30));
    expect(await volume.read('SCRIPTS/RF2/sub/one.lua')).toEqual(Uint8Array.of(20));
    expect((await volume.list('SCRIPTS/RF2/sub')).map((e) => e.name).sort()).toEqual([
      'one.lua',
      'two.lua',
    ]);

    // Remove one file and confirm cache reflects the deletion.
    await volume.remove('SCRIPTS/RF2/sub/one.lua');
    expect(await volume.exists('SCRIPTS/RF2/sub/one.lua')).toBe(false);
    expect(await volume.list('SCRIPTS/RF2/sub')).toEqual([{ name: 'two.lua', kind: 'file' }]);

    // Create a sibling directory and confirm parent cache reflects it.
    await volume.mkdirp('SCRIPTS/RF2/extra');
    expect((await volume.list('SCRIPTS/RF2')).map((e) => e.name).sort()).toEqual(['extra', 'sub']);

    // Remove a directory recursively and confirm descendant handles/entries are cleared.
    await volume.remove('SCRIPTS/RF2/sub');
    expect(await volume.exists('SCRIPTS/RF2/sub')).toBe(false);
    expect(await volume.list('SCRIPTS/RF2/sub')).toEqual([]);
    await expect(volume.read('SCRIPTS/RF2/sub/two.lua')).rejects.toThrow(/no such file/);
  });
});
