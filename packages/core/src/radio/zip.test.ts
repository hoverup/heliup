// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ZipError, crc32, luaSuiteArtifactFromZip, readZip } from './zip.js';
import { planLuaSync } from './sync.js';
import { inspectLuaSuite } from './suite.js';
import { FatSdVolume } from './mockVolume.js';

const encoder = new TextEncoder();

/** A card with nothing on it — the state a first install starts from. */
const emptyCard = () => inspectLuaSuite(FatSdVolume.from({}));

// ---------------------------------------------------------------------------
// Building archives to read back
// ---------------------------------------------------------------------------

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

interface BuildEntry {
  readonly name: string;
  /** What the entry expands to — what the CRC and the uncompressed size describe. */
  readonly data: Uint8Array;
  /** What actually sits in the file. Defaults to `data` (stored). */
  readonly stored?: Uint8Array;
  readonly method?: number;
  readonly flags?: number;
  /** Override the CRC written to the directory, to prove the check fires. */
  readonly crc?: number;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function buildZip(entries: readonly BuildEntry[], comment = ''): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const stored = entry.stored ?? entry.data;
    const method = entry.method ?? METHOD_STORE;
    const flags = entry.flags ?? 0;
    const crc = entry.crc ?? crc32(entry.data);

    const local = new Uint8Array(30 + name.length + stored.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, stored.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(stored, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, stored.length, true);
    cv.setUint32(24, entry.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const directory = concat(centrals);
  const commentBytes = encoder.encode(comment);
  const eocd = new Uint8Array(22 + commentBytes.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, directory.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, commentBytes.length, true);
  eocd.set(commentBytes, 22);
  return concat([...locals, directory, eocd]);
}

/** A raw-DEFLATE stream of STORED blocks — legible, and valid deflate. */
function deflateStoredBlocks(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const MAX = 0xffff;
  for (let at = 0; at < Math.max(data.length, 1); at += MAX) {
    const chunk = data.subarray(at, Math.min(at + MAX, data.length));
    const last = at + MAX >= data.length ? 1 : 0;
    const header = new Uint8Array(5);
    header[0] = last;
    new DataView(header.buffer).setUint16(1, chunk.length, true);
    new DataView(header.buffer).setUint16(3, ~chunk.length & 0xffff, true);
    parts.push(header, chunk);
  }
  return concat(parts);
}

// ---------------------------------------------------------------------------

describe('crc32', () => {
  // The check value every CRC-32 catalogue quotes for this parameterisation
  // (reflected, poly 0xEDB88320, init/xorout 0xFFFFFFFF). Pinned independently
  // so the archive builder below cannot make a broken implementation agree
  // with itself.
  it('matches the standard check value', () => {
    expect(crc32(encoder.encode('123456789'))).toBe(0xcbf43926);
  });

  it('is zero for no bytes', () => {
    expect(crc32(new Uint8Array())).toBe(0);
  });
});

describe('readZip', () => {
  it('reads stored entries', async () => {
    const zip = buildZip([
      { name: 'SCRIPTS/RF2/rf2.lua', data: encoder.encode('luaVersion = "2.3.0"') },
      { name: 'SCRIPTS/TOOLS/rf2.lua', data: encoder.encode('return 1') },
    ]);
    const entries = await readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['SCRIPTS/RF2/rf2.lua', 'SCRIPTS/TOOLS/rf2.lua']);
    expect(new TextDecoder().decode(entries[0]?.data)).toBe('luaVersion = "2.3.0"');
  });

  it('finds the directory past an archive comment', async () => {
    const zip = buildZip([{ name: 'a.lua', data: encoder.encode('x') }], 'built by bin/build.sh');
    expect((await readZip(zip)).length).toBe(1);
  });

  it('marks directory entries', async () => {
    const entries = await readZip(
      buildZip([
        { name: 'SCRIPTS/RF2/', data: new Uint8Array() },
        { name: 'SCRIPTS/RF2/rf2.lua', data: encoder.encode('x') },
      ]),
    );
    expect(entries.map((e) => e.directory)).toEqual([true, false]);
  });

  it('inflates deflated entries', async () => {
    // Produced by node's zlib (`deflateRawSync(level 9)`) from
    // `'luaVersion = "2.3.0"\n-- Rotorflight Lua suite\n'.repeat(8)` — a real
    // archiver's output, so the Huffman path is exercised and not just the
    // container.
    const compressed = Uint8Array.from(
      (
        'cb294d0c4b2d2acecccf53b0555032d233d63350e2d2d55508ca2fc92f4acbc94ccf2851f0294d54282e' +
        'cd2c49e5ca19554da16a00'
      ).match(/../g)!.map((byte) => parseInt(byte, 16)),
    );
    const expected = encoder.encode('luaVersion = "2.3.0"\n-- Rotorflight Lua suite\n'.repeat(8));
    const entries = await readZip(
      buildZip([
        { name: 'SCRIPTS/RF2/rf2.lua', data: expected, stored: compressed, method: METHOD_DEFLATE },
      ]),
    );
    expect(entries[0]?.data).toEqual(expected);
  });

  // The inflate loop drains the stream while it writes, because a stream
  // applies backpressure and a Lua suite release is over a megabyte. A payload
  // that comes back in several chunks is what would deadlock or truncate if
  // that were done in the obvious order.
  it('reassembles an inflated entry that arrives in several chunks', async () => {
    const big = new Uint8Array(300_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    const entries = await readZip(
      buildZip([
        {
          name: 'SCRIPTS/RF2/SOUNDS/gov.wav',
          data: big,
          stored: deflateStoredBlocks(big),
          method: METHOD_DEFLATE,
        },
      ]),
    );
    expect(entries[0]?.data.length).toBe(big.length);
    expect(entries[0]?.data).toEqual(big);
  });

  it('refuses an entry whose CRC does not match its contents', async () => {
    const zip = buildZip([{ name: 'a.lua', data: encoder.encode('x'), crc: 0xdeadbeef }]);
    await expect(readZip(zip)).rejects.toThrowError(/fails its CRC-32/);
  });

  it('refuses an unsupported compression method', async () => {
    const zip = buildZip([{ name: 'a.lua', data: encoder.encode('x'), method: 12 }]);
    await expect(readZip(zip)).rejects.toThrowError(/compression method 12/);
  });

  it('refuses an encrypted entry', async () => {
    const zip = buildZip([{ name: 'a.lua', data: encoder.encode('x'), flags: 0x0001 }]);
    await expect(readZip(zip)).rejects.toThrowError(/is encrypted/);
  });

  // A name whose bytes are not ASCII and that is not flagged UTF-8 is CP437,
  // which heliup has no table for. It produces a PATH, and this code writes to
  // a pilot's card.
  it('refuses a name it cannot decode', async () => {
    const zip = buildZip([{ name: 'aé.lua', data: encoder.encode('x') }]);
    await expect(readZip(zip)).rejects.toThrowError(/refusing to guess it/);
  });

  it('accepts a non-ASCII name when it is flagged UTF-8', async () => {
    const zip = buildZip([
      { name: 'SCRIPTS/RF2/é.lua', data: encoder.encode('x'), flags: 0x0800 },
    ]);
    expect((await readZip(zip))[0]?.name).toBe('SCRIPTS/RF2/é.lua');
  });

  it('refuses something that is not an archive', async () => {
    await expect(readZip(encoder.encode('PK not really'))).rejects.toThrowError(ZipError);
  });
});

describe('luaSuiteArtifactFromZip', () => {
  const release = () =>
    buildZip([
      { name: 'SCRIPTS/', data: new Uint8Array() },
      { name: 'SCRIPTS/RF2/', data: new Uint8Array() },
      {
        name: 'SCRIPTS/RF2/rf2.lua',
        data: encoder.encode('local rf2 = {\n    luaVersion = "2.3.0",\n}'),
      },
      { name: 'SCRIPTS/TOOLS/rf2.lua', data: encoder.encode('return 1') },
      { name: 'WIDGETS/RfStats/main.lua', data: encoder.encode('return 2') },
    ]);

  it('drops directory markers and keeps every file', async () => {
    const artifact = await luaSuiteArtifactFromZip(release(), { version: '2.3.0' });
    expect(artifact.version).toBe('2.3.0');
    expect(artifact.files.map((f) => f.path)).toEqual([
      'SCRIPTS/RF2/rf2.lua',
      'SCRIPTS/TOOLS/rf2.lua',
      'WIDGETS/RfStats/main.lua',
    ]);
  });

  // The whole point of the adapter: what comes out is what `planLuaSync`
  // takes. An artifact that plans is the only evidence that matters.
  it('produces something planLuaSync installs', async () => {
    const artifact = await luaSuiteArtifactFromZip(release(), { version: '2.3.0' });
    const plan = planLuaSync({ installed: await emptyCard(), target: artifact });
    expect(plan.entries.map((e) => e.action)).toEqual(['add', 'add', 'add']);
    expect(plan.warnings.map((w) => w.code)).not.toContain('artifact-marker-mismatch');
  });

  // The label is the manifest's pin and the marker is the release's own
  // constant; `planLuaSync` compares them. Deriving the label from the bytes
  // here would make that check compare a value with itself, and upstream has
  // shipped a wrong marker (release/2.2.0-RC4 carried "2.2.0-RC3").
  it('labels the artifact with the caller version, not the constant inside it', async () => {
    const artifact = await luaSuiteArtifactFromZip(release(), { version: '2.2.1' });
    expect(artifact.version).toBe('2.2.1');
    const plan = planLuaSync({ installed: await emptyCard(), target: artifact });
    expect(plan.warnings.map((w) => w.code)).toContain('artifact-marker-mismatch');
  });

  // A path outside the footprint is evidence that heliup's model of the suite
  // is stale, and that model drives DELETION. It is passed through so
  // planLuaSync refuses and names it, rather than filtered so heliup installs
  // a silently partial suite.
  it('passes an out-of-footprint path through to planLuaSync, which refuses it', async () => {
    const zip = buildZip([
      { name: 'SCRIPTS/RF2/rf2.lua', data: encoder.encode('luaVersion = "2.3.0"') },
      { name: 'MODELS/heli.bin', data: encoder.encode('nope') },
    ]);
    const artifact = await luaSuiteArtifactFromZip(zip, { version: '2.3.0' });
    expect(artifact.files.map((f) => f.path)).toContain('MODELS/heli.bin');
    const installed = await emptyCard();
    expect(() => planLuaSync({ installed, target: artifact })).toThrowError(
      /outside the Lua suite's footprint/,
    );
  });

  it('refuses a path that climbs out of the card', async () => {
    const zip = buildZip([{ name: '../SCRIPTS/RF2/rf2.lua', data: encoder.encode('x') }]);
    await expect(luaSuiteArtifactFromZip(zip, { version: '2.3.0' })).rejects.toThrowError(
      /'\.\.' is not allowed/,
    );
  });

  it('refuses an archive with no files in it', async () => {
    const zip = buildZip([{ name: 'SCRIPTS/RF2/', data: new Uint8Array() }]);
    await expect(luaSuiteArtifactFromZip(zip, { version: '2.3.0' })).rejects.toThrowError(
      /holds no files/,
    );
  });
});
