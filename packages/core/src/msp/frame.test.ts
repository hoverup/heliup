// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MspStreamParser,
  asciiFromBytes,
  bytesFromAscii,
  crc8DvbS2,
  encodeMspFrame,
  readU32LE,
  writeU32LE,
} from './frame.js';

describe('crc8DvbS2', () => {
  it('matches hand-computed vectors', () => {
    expect(crc8DvbS2(Uint8Array.from([]))).toBe(0x00);
    expect(crc8DvbS2(Uint8Array.from([0x00]))).toBe(0x00);
    expect(crc8DvbS2(Uint8Array.from([0x64]))).toBe(0xc7);
    expect(crc8DvbS2(Uint8Array.from([0xff]))).toBe(0xf9);
  });

  it('matches a bitwise reference implementation on random data', () => {
    // Bit-serial MSB-first CRC over polynomial 0x1D5, structured differently
    // from the byte-wise table-style loop in the implementation.
    const reference = (data: Uint8Array): number => {
      let crc = 0;
      for (const byte of data) {
        for (let bit = 7; bit >= 0; bit--) {
          const inputBit = (byte >> bit) & 1;
          const topBit = (crc >> 7) & 1;
          crc = (crc << 1) & 0xff;
          if (inputBit ^ topBit) crc ^= 0xd5;
        }
      }
      return crc;
    };
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256;
    for (let round = 0; round < 20; round++) {
      const data = Uint8Array.from({ length: 1 + (rand() % 40) }, () => rand());
      expect(crc8DvbS2(data)).toBe(reference(data));
    }
  });
});

describe('encode / parse round-trip', () => {
  it('round-trips frames in one chunk', () => {
    const parser = new MspStreamParser();
    const payload = Uint8Array.from([1, 2, 3, 250]);
    const encoded = encodeMspFrame({ direction: 'response', command: 0x1234, payload });
    const frames = parser.push(encoded);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ direction: 'response', command: 0x1234, flag: 0 });
    expect([...frames[0]!.payload]).toEqual([1, 2, 3, 250]);
  });

  it('round-trips empty payloads and all directions', () => {
    const parser = new MspStreamParser();
    for (const direction of ['request', 'response', 'error'] as const) {
      const frames = parser.push(encodeMspFrame({ direction, command: 160 }));
      expect(frames).toHaveLength(1);
      expect(frames[0]!.direction).toBe(direction);
      expect(frames[0]!.payload).toHaveLength(0);
    }
  });

  it('reassembles frames delivered byte-by-byte', () => {
    const parser = new MspStreamParser();
    const encoded = encodeMspFrame({
      direction: 'response',
      command: 2,
      payload: bytesFromAscii('RTFL'),
    });
    const frames = [...encoded].flatMap((byte) => parser.push(Uint8Array.from([byte])));
    expect(frames).toHaveLength(1);
    expect(asciiFromBytes(frames[0]!.payload)).toBe('RTFL');
  });

  it('parses multiple frames from one chunk', () => {
    const parser = new MspStreamParser();
    const chunk = Uint8Array.from([
      ...encodeMspFrame({ direction: 'response', command: 1 }),
      ...encodeMspFrame({ direction: 'response', command: 2 }),
    ]);
    expect(parser.push(chunk).map((f) => f.command)).toEqual([1, 2]);
  });

  it('resynchronizes after garbage', () => {
    const parser = new MspStreamParser();
    const good = encodeMspFrame({ direction: 'response', command: 3, payload: Uint8Array.from([7]) });
    const noisy = Uint8Array.from([0x00, 0x24, 0x99, 0xff, ...good]);
    const frames = parser.push(noisy);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.command).toBe(3);
    expect(parser.discardedBytes).toBeGreaterThan(0);
  });

  it('drops frames with corrupted CRCs', () => {
    const parser = new MspStreamParser();
    const bad = encodeMspFrame({ direction: 'response', command: 4, payload: Uint8Array.from([9]) });
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
    expect(parser.push(bad)).toHaveLength(0);
    expect(parser.crcErrors).toBe(1);
    const good = encodeMspFrame({ direction: 'response', command: 5 });
    expect(parser.push(good)).toHaveLength(1);
  });
});

describe('byte helpers', () => {
  it('round-trips u32 little-endian values', () => {
    const bytes = new Uint8Array(4);
    writeU32LE(bytes, 0, 0xdeadbeef);
    expect([...bytes]).toEqual([0xef, 0xbe, 0xad, 0xde]);
    expect(readU32LE(bytes, 0)).toBe(0xdeadbeef);
  });

  it('rejects non-ASCII text', () => {
    expect(() => bytesFromAscii('héli')).toThrow();
  });
});
