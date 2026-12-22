// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  HexParseError,
  decodeFirmwareImage,
  flattenSegments,
  isIntelHexBytes,
  parseIntelHex,
  totalSize,
} from './intelHex.js';

const STM32_IMAGE = [
  ':020000040800F2', // upper address 0x0800 << 16
  ':0400000001020304F2',
  ':0400040005060708DE', // contiguous — merges into the first segment
  ':02001000AABB89', // gap — new segment
  ':00000001FF',
].join('\n');

describe('parseIntelHex', () => {
  it('parses STM32-style images into merged absolute segments', () => {
    const segments = parseIntelHex(STM32_IMAGE);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.address).toBe(0x08000000);
    expect([...segments[0]!.data]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(segments[1]!.address).toBe(0x08000010);
    expect([...segments[1]!.data]).toEqual([0xaa, 0xbb]);
    expect(totalSize(segments)).toBe(10);
  });

  it('tolerates CRLF line endings and blank lines', () => {
    const segments = parseIntelHex(STM32_IMAGE.replace(/\n/g, '\r\n') + '\r\n');
    expect(totalSize(segments)).toBe(10);
  });

  it('handles extended segment (type 02) addressing', () => {
    const segments = parseIntelHex([':020000021000EC', ':01000000AA55', ':00000001FF'].join('\n'));
    expect(segments[0]!.address).toBe(0x10000);
    expect([...segments[0]!.data]).toEqual([0xaa]);
  });

  it('rejects checksum mismatches with the line number', () => {
    const bad = [':020000040800F2', ':0400000001020304F3', ':00000001FF'].join('\n');
    expect(() => parseIntelHex(bad)).toThrowError(/line 2: checksum mismatch/);
  });

  it('rejects records after EOF and images without EOF', () => {
    expect(() =>
      parseIntelHex([':00000001FF', ':0400000001020304F2'].join('\n')),
    ).toThrowError(HexParseError);
    expect(() => parseIntelHex(':0400000001020304F2')).toThrowError(/missing EOF/);
  });

  it('rejects garbage', () => {
    expect(() => parseIntelHex('hello')).toThrowError(/missing ":"/);
    expect(() => parseIntelHex(':04000000XYZ20304F2\n:00000001FF')).toThrowError(/invalid hex/);
  });
});

describe('flattenSegments', () => {
  it('fills small gaps with 0xff and keeps the base address', () => {
    const flat = flattenSegments(parseIntelHex(STM32_IMAGE));
    expect(flat.startAddress).toBe(0x08000000);
    expect(flat.image.length).toBe(0x12);
    expect([...flat.image.subarray(0, 8)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(flat.image[8]).toBe(0xff); // gap fill
    expect([...flat.image.subarray(0x10)]).toEqual([0xaa, 0xbb]);
  });

  it('refuses images with huge gaps or no data', () => {
    expect(() =>
      flattenSegments([
        { address: 0x08000000, data: Uint8Array.of(1) },
        { address: 0x08200000, data: Uint8Array.of(2) },
      ]),
    ).toThrowError(/gap/);
    expect(() => flattenSegments([])).toThrowError(/no data/);
  });
});

describe('decodeFirmwareImage', () => {
  it('detects and flattens Intel HEX bytes', () => {
    const bytes = new TextEncoder().encode(STM32_IMAGE);
    expect(isIntelHexBytes(bytes)).toBe(true);
    const decoded = decodeFirmwareImage(bytes);
    expect(decoded.format).toBe('hex');
    expect(decoded.segmentCount).toBe(2);
    expect(decoded.startAddress).toBe(0x08000000);
    expect(decoded.image.length).toBe(0x12);
  });

  it('passes raw binary bytes through with fallbackStartAddress', () => {
    const bytes = Uint8Array.of(0x20, 0x00, 0x01, 0x08);
    expect(isIntelHexBytes(bytes)).toBe(false);
    const decoded = decodeFirmwareImage(bytes, { fallbackStartAddress: 0x08001000 });
    expect(decoded.format).toBe('bin');
    expect(decoded.segmentCount).toBe(1);
    expect(decoded.startAddress).toBe(0x08001000);
    expect(decoded.image).toBe(bytes);
  });
});
