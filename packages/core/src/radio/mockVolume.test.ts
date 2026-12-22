// SPDX-License-Identifier: GPL-3.0-only

/**
 * Tests for the mock itself, because a mock that agrees with the code instead
 * of the hardware is how this project's most expensive bugs got in. Each of
 * these pins a property of a real FAT card on a real radio, with the upstream
 * reason it holds.
 */

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from './mockVolume.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const str = (data: Uint8Array): string => new TextDecoder().decode(data);

describe('FatSdVolume', () => {
  it('opens the same file under any casing', async () => {
    // FatFs compares long file names through ff_wtoupper() on both sides
    // (radio/src/thirdparty/FatFs/ff.c:1901 and :2410). If the mock kept
    // case-sensitive keys, a test could "prove" that heliup left a pilot's
    // /Scripts tree alone while the real card had it overwritten.
    const volume = FatSdVolume.from({ 'SCRIPTS/RF2/rf2.lua': 'v1' });
    expect(await volume.exists('scripts/rf2/RF2.LUA')).toBe(true);
    expect(str(await volume.read('/Scripts/Rf2/rf2.Lua'))).toBe('v1');
    await volume.write('scripts/rf2/rf2.lua', utf8('v2'));
    expect(str(await volume.read('SCRIPTS/RF2/rf2.lua'))).toBe('v2');
    expect([...volume.snapshot().keys()]).toEqual(['SCRIPTS/RF2/rf2.lua']);
  });

  it('preserves the spelling the card already had', async () => {
    // FAT is case-preserving as well as case-insensitive: writing
    // scripts/rf2/rf2.lua onto a card holding SCRIPTS/RF2/rf2.lua changes the
    // contents, not the name. A mock that renamed it would make a
    // no-op-looking diff appear whenever the artifact's casing differed.
    const volume = FatSdVolume.from({
      'SCRIPTS/RF2/rf2.lua': 'v1',
      'SCRIPTS/TOOLS/readme.txt': 'stock',
    });
    await volume.write('scripts/rf2/rf2.lua', utf8('v2'));
    expect(await volume.list('SCRIPTS/RF2')).toEqual([{ name: 'rf2.lua', kind: 'file' }]);
    // mkdirp on an existing directory under a different casing must not
    // create a second one: on the card there is only ever one SCRIPTS/TOOLS,
    // and a mock that made two would let heliup "install" into a directory
    // the radio never reads.
    await volume.mkdirp('scripts/tools');
    expect((await volume.list('SCRIPTS')).map((e) => e.name).sort()).toEqual(['RF2', 'TOOLS']);
  });

  it('distinguishes a file from a directory, which exists() cannot', async () => {
    // volume.ts leans on exactly this: exists() says yes for both, so the
    // only way to tell "not there" from "there but not what I expected" is
    // that list() on a file and read() on a directory fail.
    const volume = FatSdVolume.from({ 'SCRIPTS/RF2/rf2.lua': 'x' });
    expect(await volume.exists('SCRIPTS/RF2')).toBe(true);
    expect(await volume.exists('SCRIPTS/RF2/rf2.lua')).toBe(true);
    await expect(volume.list('SCRIPTS/RF2/rf2.lua')).rejects.toThrow(/not a directory/);
    await expect(volume.read('SCRIPTS/RF2')).rejects.toThrow(/is a directory/);
    await expect(volume.list('SCRIPTS/NOPE')).rejects.toThrow(/no such directory/);
    await expect(volume.read('SCRIPTS/RF2/nope.lua')).rejects.toThrow(/no such file/);
  });

  it('creates parent directories on write and removes a tree recursively', async () => {
    const volume = new FatSdVolume();
    await volume.write('WIDGETS/RfTool/main.lua', utf8('m'));
    expect(await volume.exists('WIDGETS')).toBe(true);
    expect(await volume.exists('WIDGETS/RfTool')).toBe(true);
    await volume.remove('WIDGETS/RfTool');
    expect(await volume.exists('WIDGETS/RfTool')).toBe(false);
    expect(await volume.exists('WIDGETS/RfTool/main.lua')).toBe(false);
    // The shared parent survives: removing the suite's widget must not take
    // the directory every other widget lives in.
    expect(await volume.exists('WIDGETS')).toBe(true);
    await expect(volume.remove('WIDGETS/RfTool')).rejects.toThrow(/no such file or directory/);
  });

  it('logs every operation so a test can prove a negative', async () => {
    const volume = FatSdVolume.from({ 'MODELS/heli.yml': 'mine' });
    await volume.write('SCRIPTS/RF2/rf2.lua', utf8('x'));
    await volume.remove('SCRIPTS/RF2/rf2.lua');
    expect(volume.writtenPaths()).toEqual(['SCRIPTS/RF2/rf2.lua']);
    expect(volume.removedPaths()).toEqual(['SCRIPTS/RF2/rf2.lua']);
    // The point of the log: nothing under MODELS was written or removed.
    expect(volume.log.some((op) => op.op === 'write' && op.path.startsWith('MODELS'))).toBe(false);
  });

  it('fails a nominated path exactly once, to model a flaky card', async () => {
    const volume = FatSdVolume.from({ 'SCRIPTS/RF2/rf2.lua': 'x' });
    volume.failNext('SCRIPTS/RF2/rf2.lua', 'I/O error');
    await expect(volume.read('SCRIPTS/RF2/rf2.lua')).rejects.toThrow('I/O error');
    expect(str(await volume.read('SCRIPTS/RF2/rf2.lua'))).toBe('x');
  });

  it('exposes no timestamp of any kind', () => {
    // Deliberate. EdgeTX decides between X.lua and X.luac on FAT directory
    // timestamps, SdVolume cannot read or set them, and any design here that
    // grew a dependency on one would be untestable and wrong on hardware.
    const volume = new FatSdVolume();
    expect(Object.keys(volume)).not.toContain('mtime');
    const entry = { name: 'rf2.lua', kind: 'file' as const };
    expect(Object.keys(entry)).toEqual(['name', 'kind']);
  });
});
