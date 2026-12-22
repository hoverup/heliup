// SPDX-License-Identifier: GPL-3.0-only

/**
 * The `SdVolume` over a real directory.
 *
 * The interesting assertions are all about FAT: the interface's caller
 * (`planLuaSync`, `inspectRadioSdCard`) folds paths case-insensitively because
 * a card does, and a host that does not would write the Lua suite into a second
 * `SCRIPTS` directory the handset never reads.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeSdVolume, SdVolumeError, openSdVolume } from './sdVolume.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'heliup-sd-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('NodeSdVolume', () => {
  it('round-trips a file through directories it created itself', async () => {
    const volume = new NodeSdVolume(root);
    await volume.write('SCRIPTS/RF2/rf2.lua', bytes('return 1'));
    expect(new TextDecoder().decode(await volume.read('SCRIPTS/RF2/rf2.lua'))).toBe('return 1');
    expect(await volume.exists('SCRIPTS/RF2')).toBe(true);
  });

  // The whole reason this class is more than a wrapper. `mkdir('SCRIPTS')`
  // beside an existing `Scripts` succeeds on a case-sensitive host and creates a
  // SECOND directory; on the card those are one directory, so heliup would be
  // writing where the handset does not look.
  it('writes into the casing the card already has, rather than making a second directory', async () => {
    await mkdir(join(root, 'Scripts', 'Rf2'), { recursive: true });
    const volume = new NodeSdVolume(root);
    await volume.write('SCRIPTS/RF2/rf2.lua', bytes('x'));

    expect(await readdir(root)).toEqual(['Scripts']);
    expect(await readdir(join(root, 'Scripts'))).toEqual(['Rf2']);
    expect(await readFile(join(root, 'Scripts', 'Rf2', 'rf2.lua'), 'utf8')).toBe('x');
    // ...and the same folding applies to reading it back under either spelling.
    expect(await volume.exists('scripts/rf2/RF2.LUA')).toBe(true);
  });

  it('replaces a file whose name differs only in case, rather than adding one', async () => {
    await mkdir(join(root, 'SCRIPTS'), { recursive: true });
    await writeFile(join(root, 'SCRIPTS', 'Rf2.lua'), 'old');
    const volume = new NodeSdVolume(root);
    await volume.write('SCRIPTS/RF2.LUA', bytes('new'));
    expect(await readdir(join(root, 'SCRIPTS'))).toEqual(['Rf2.lua']);
    expect(await readFile(join(root, 'SCRIPTS', 'Rf2.lua'), 'utf8')).toBe('new');
  });

  // Core's `listDir` distinguishes "missing" from "unreadable", and a card
  // simply without a SCRIPTS directory is the former.
  it('lists an absent directory as empty rather than throwing', async () => {
    expect(await new NodeSdVolume(root).list('SCRIPTS')).toEqual([]);
  });

  // The sync plans deletions from a listing that may be a moment stale, so
  // removing something already gone is the desired end state, not an error.
  it('removes what is there, and succeeds at removing what is not', async () => {
    const volume = new NodeSdVolume(root);
    await volume.write('SOUNDS/en/beep.wav', bytes('w'));
    await volume.remove('SOUNDS/EN');
    expect(await volume.exists('SOUNDS/en')).toBe(false);
    await expect(volume.remove('SOUNDS/en')).resolves.toBeUndefined();
  });

  it('reports kinds in core’s vocabulary', async () => {
    const volume = new NodeSdVolume(root);
    await volume.write('RADIO/radio.yml', bytes('board: tx16s'));
    await volume.mkdirp('MODELS');
    const entries = await volume.list('');
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'MODELS', kind: 'dir' },
      { name: 'RADIO', kind: 'dir' },
    ]);
    expect(await volume.list('RADIO')).toEqual([{ name: 'radio.yml', kind: 'file' }]);
  });

  // A removable volume the operator may pull mid-sync: a half-written .lua the
  // handset tries to compile is worse than a file that was never replaced.
  it('leaves no temporary file behind after a write', async () => {
    const volume = new NodeSdVolume(root);
    await volume.write('SCRIPTS/a.lua', bytes('x'));
    expect(await readdir(join(root, 'SCRIPTS'))).toEqual(['a.lua']);
  });

  it('refuses a path that is not a directory, rather than calling it "not a radio"', async () => {
    await writeFile(join(root, 'file.txt'), 'x');
    await expect(openSdVolume(join(root, 'file.txt'))).rejects.toThrow(SdVolumeError);
    await expect(openSdVolume(join(root, 'nope'))).rejects.toThrow(/nothing at this path/);
    await expect(openSdVolume(root)).resolves.toBeInstanceOf(NodeSdVolume);
  });

  // `..` in a core path would reach outside the volume the operator picked.
  it('cannot be walked out of with ..', async () => {
    await writeFile(join(root, 'secret'), 'x');
    const inner = join(root, 'card');
    await mkdir(inner);
    const volume = new NodeSdVolume(inner);
    expect(await volume.exists('../secret')).toBe(false);
  });
});
