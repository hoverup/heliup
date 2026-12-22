// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { buildZip, crc32 } from './zip.js';

interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly data: Uint8Array;
}

function parseZip(zip: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();

  // Locate EOCD at the tail (no archive comment produced by buildZip).
  const eocdOffset = zip.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  expect(centralOffset + centralSize).toBe(eocdOffset);

  const entries: ParsedZipEntry[] = [];
  let cdPos = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(view.getUint32(cdPos, true)).toBe(0x02014b50);
    const method = view.getUint16(cdPos + 10, true);
    const cdCrc = view.getUint32(cdPos + 16, true);
    const cdComp = view.getUint32(cdPos + 20, true);
    const cdUncomp = view.getUint32(cdPos + 24, true);
    const cdNameLen = view.getUint16(cdPos + 28, true);
    const localOffset = view.getUint32(cdPos + 42, true);
    const cdName = decoder.decode(zip.subarray(cdPos + 46, cdPos + 46 + cdNameLen));

    // Cross-check local file header.
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    expect(view.getUint16(localOffset + 8, true)).toBe(method);
    const lfCrc = view.getUint32(localOffset + 14, true);
    const lfComp = view.getUint32(localOffset + 18, true);
    const lfUncomp = view.getUint32(localOffset + 22, true);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);
    const lfName = decoder.decode(zip.subarray(localOffset + 30, localOffset + 30 + lfNameLen));
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const data = zip.subarray(dataStart, dataStart + lfUncomp);

    expect(lfName).toBe(cdName);
    expect(lfCrc).toBe(cdCrc);
    expect(lfComp).toBe(cdComp);
    expect(lfUncomp).toBe(cdUncomp);
    expect(method).toBe(0);
    expect(crc32(data)).toBe(cdCrc);

    entries.push({
      name: cdName,
      method,
      crc: cdCrc,
      compressedSize: cdComp,
      uncompressedSize: cdUncomp,
      data,
    });
    cdPos += 46 + cdNameLen;
  }
  expect(cdPos).toBe(eocdOffset);
  return entries;
}

describe('crc32', () => {
  it('matches standard IEEE 802.3 test vectors', () => {
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('buildZip', () => {
  it('builds a valid empty archive', () => {
    const zip = buildZip([]);
    expect(zip).toHaveLength(22);
    expect(parseZip(zip)).toEqual([]);
  });

  it('stores multiple files with exact binary and UTF-8 payloads', () => {
    const enc = new TextEncoder();
    const fcDiff = enc.encode('# heliup export\nfeature -AIRMODE\nsave\n');
    const escBin = Uint8Array.from({ length: 1024 }, (_, i) => (i * 37 + 13) & 0xff);
    const manifest = enc.encode('{"format":"heliup-backup"}\n');

    const zip = buildZip([
      { name: 'fc-diff.txt', data: fcDiff },
      { name: 'esc-0-settings.bin', data: escBin },
      { name: 'bäckup.json', data: manifest },
    ]);

    const parsed = parseZip(zip);
    expect(parsed.map((e) => e.name)).toEqual([
      'fc-diff.txt',
      'esc-0-settings.bin',
      'bäckup.json',
    ]);
    expect(parsed[0]!.data).toEqual(fcDiff);
    expect(parsed[1]!.data).toEqual(escBin);
    expect(parsed[2]!.data).toEqual(manifest);
  });
});
