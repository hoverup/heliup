// SPDX-License-Identifier: GPL-3.0-only

/**
 * Intel HEX parser for firmware images (Rotorflight releases ship .hex).
 * Produces absolute-addressed segments ready for DFU download; contiguous
 * records merge into one segment, gaps start a new one.
 */

export interface HexSegment {
  /** Absolute start address of this segment (e.g. 0x08000000 on STM32). */
  readonly address: number;
  readonly data: Uint8Array;
}

export class HexParseError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(`intel hex line ${line}: ${message}`);
    this.name = 'HexParseError';
  }
}

const RECORD_DATA = 0x00;
const RECORD_EOF = 0x01;
const RECORD_EXT_SEGMENT = 0x02;
const RECORD_START_SEGMENT = 0x03;
const RECORD_EXT_LINEAR = 0x04;
const RECORD_START_LINEAR = 0x05;

interface MutableSegment {
  address: number;
  data: Uint8Array;
  length: number;
}

// charCode → nibble value; -1 for non-hex. Sized past 'f' (102).
const HEX_NIBBLE = (() => {
  const table = new Int8Array(103).fill(-1);
  for (let c = 0x30; c <= 0x39; c++) table[c] = c - 0x30;
  for (let c = 0x41; c <= 0x46; c++) table[c] = c - 0x41 + 10;
  for (let c = 0x61; c <= 0x66; c++) table[c] = c - 0x61 + 10;
  return table;
})();

function appendToSegment(segment: MutableSegment, byte: number): void {
  if (segment.length === segment.data.length) {
    const grown = new Uint8Array(Math.max(64, segment.data.length * 2));
    grown.set(segment.data);
    segment.data = grown;
  }
  segment.data[segment.length++] = byte;
}

/**
 * Firmware hex files run to a couple of megabytes and this may execute on a
 * browser main thread, so the hot path avoids regexes, string slicing, and
 * array spreads: nibble lookup table, running checksum, growable typed
 * buffers.
 */
export function parseIntelHex(text: string): HexSegment[] {
  const segments: MutableSegment[] = [];
  let current: MutableSegment | undefined;
  let upperAddress = 0; // from type-04 (<<16) or type-02 (<<4) records
  let sawEof = false;
  const lines = text.split(/\r\n|\r|\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i]!.trim();
    if (line === '') continue;
    if (sawEof) throw new HexParseError(lineNo, 'data after EOF record');
    if (line.charCodeAt(0) !== 0x3a /* ':' */) {
      throw new HexParseError(lineNo, 'missing ":" record mark');
    }
    if (line.length < 11 || (line.length - 1) % 2 !== 0) {
      throw new HexParseError(lineNo, 'truncated record');
    }
    const readByte = (pairIndex: number): number => {
      const at = 1 + pairIndex * 2;
      const hi = HEX_NIBBLE[line.charCodeAt(at)] ?? -1;
      const lo = HEX_NIBBLE[line.charCodeAt(at + 1)] ?? -1;
      if (hi < 0 || lo < 0) {
        throw new HexParseError(lineNo, `invalid hex byte "${line.slice(at, at + 2)}"`);
      }
      return hi * 16 + lo;
    };
    const pairCount = (line.length - 1) / 2;
    const length = readByte(0);
    if (pairCount !== length + 5) {
      throw new HexParseError(lineNo, `record length ${length} does not match line`);
    }
    const offsetHi = readByte(1);
    const offsetLo = readByte(2);
    const type = readByte(3);
    let sum = (length + offsetHi + offsetLo + type) & 0xff;

    switch (type) {
      case RECORD_DATA: {
        const address = upperAddress + ((offsetHi << 8) | offsetLo);
        if (current === undefined || address !== current.address + current.length) {
          current = { address, data: new Uint8Array(0), length: 0 };
          segments.push(current);
        }
        for (let j = 0; j < length; j++) {
          const byte = readByte(4 + j);
          sum = (sum + byte) & 0xff;
          appendToSegment(current, byte);
        }
        break;
      }
      case RECORD_EOF:
        sawEof = true;
        break;
      case RECORD_EXT_LINEAR:
      case RECORD_EXT_SEGMENT: {
        if (length !== 2) {
          throw new HexParseError(
            lineNo,
            `ext ${type === RECORD_EXT_LINEAR ? 'linear' : 'segment'} record needs 2 bytes`,
          );
        }
        const hi = readByte(4);
        const lo = readByte(5);
        sum = (sum + hi + lo) & 0xff;
        upperAddress = ((hi << 8) | lo) << (type === RECORD_EXT_LINEAR ? 16 : 4);
        current = undefined;
        break;
      }
      case RECORD_START_SEGMENT:
      case RECORD_START_LINEAR:
        for (let j = 0; j < length; j++) sum = (sum + readByte(4 + j)) & 0xff;
        break; // entry-point records are irrelevant for flashing
      default:
        throw new HexParseError(lineNo, `unsupported record type ${type}`);
    }

    const checksum = readByte(pairCount - 1);
    if ((sum + checksum) & 0xff) throw new HexParseError(lineNo, 'checksum mismatch');
  }

  if (!sawEof) throw new HexParseError(lines.length, 'missing EOF record');
  return segments.map((s) => ({ address: s.address, data: s.data.subarray(0, s.length) }));
}

/** Total payload size across segments — what a progress bar should count. */
export function totalSize(segments: readonly HexSegment[]): number {
  return segments.reduce((sum, s) => sum + s.data.length, 0);
}

export interface FlatImage {
  readonly startAddress: number;
  readonly image: Uint8Array;
}

/**
 * Flatten parsed segments into one contiguous image for DFU download, filling
 * gaps with 0xff (erased-flash value). A gap larger than `maxGap` (default
 * 64 KiB) almost certainly means the file is not a single-app firmware image
 * — refuse rather than pad megabytes.
 */
export function flattenSegments(segments: readonly HexSegment[], maxGap = 64 * 1024): FlatImage {
  if (segments.length === 0) throw new Error('no data segments in image');
  const sorted = [...segments].sort((a, b) => a.address - b.address);
  const start = sorted[0]!.address;
  const last = sorted[sorted.length - 1]!;
  const end = last.address + last.data.length;
  let previousEnd = start;
  for (const segment of sorted) {
    const gap = segment.address - previousEnd;
    if (gap < 0) throw new Error('overlapping segments in image');
    if (gap > maxGap) {
      throw new Error(
        `segment gap of ${gap} bytes at 0x${previousEnd.toString(16)} exceeds ${maxGap}`,
      );
    }
    previousEnd = segment.address + segment.data.length;
  }
  const image = new Uint8Array(end - start).fill(0xff);
  for (const segment of sorted) image.set(segment.data, segment.address - start);
  return { startAddress: start, image };
}

/** True when `bytes` begins with the Intel HEX record mark (`:`). */
export function isIntelHexBytes(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes[0] === 0x3a /* ':' */;
}

export interface DecodedFirmwareImage extends FlatImage {
  readonly format: 'hex' | 'bin';
  readonly segmentCount: number;
}

export interface DecodeFirmwareImageOptions {
  /** Base address assumed for raw binary images without address metadata. */
  readonly fallbackStartAddress?: number;
  /** Maximum segment gap allowed when flattening Intel HEX (default 64 KiB). */
  readonly maxGap?: number;
}

/**
 * Sniff raw firmware bytes as Intel HEX (starting with `:`) or raw binary and
 * return a single contiguous {@link FlatImage} plus format metadata.
 */
export function decodeFirmwareImage(
  bytes: Uint8Array,
  options: DecodeFirmwareImageOptions = {},
): DecodedFirmwareImage {
  if (isIntelHexBytes(bytes)) {
    const segments = parseIntelHex(new TextDecoder().decode(bytes));
    const flat = flattenSegments(segments, options.maxGap);
    return { ...flat, format: 'hex', segmentCount: segments.length };
  }
  return {
    format: 'bin',
    segmentCount: 1,
    startAddress: options.fallbackStartAddress ?? 0x08000000,
    image: bytes,
  };
}
