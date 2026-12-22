// SPDX-License-Identifier: GPL-3.0-only

/**
 * MSPv2 framing as used by Rotorflight (and Betaflight/INAV):
 *
 *   '$' 'X' dir flag cmd_lo cmd_hi len_lo len_hi payload... crc8
 *
 * where dir is '<' (request), '>' (response) or '!' (error), and crc8 is
 * CRC8/DVB-S2 (poly 0xD5) over flag..payload. Byte-level behaviour is
 * validated against real hardware in milestone M1; today it round-trips
 * against itself and the mock FC.
 */

export type MspDirection = 'request' | 'response' | 'error';

export interface MspFrame {
  readonly direction: MspDirection;
  readonly command: number;
  readonly flag: number;
  readonly payload: Uint8Array;
}

const CHAR_DOLLAR = 0x24; // '$'
const CHAR_X = 0x58; // 'X'
const DIR_BYTES: Record<MspDirection, number> = {
  request: 0x3c, // '<'
  response: 0x3e, // '>'
  error: 0x21, // '!'
};

/** Frames longer than this are treated as line noise and dropped. */
const MAX_PAYLOAD = 8192;

export function crc8DvbS2(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) & 0xff) ^ 0xd5 : (crc << 1) & 0xff;
    }
  }
  return crc;
}

export interface EncodeMspOptions {
  readonly direction: MspDirection;
  readonly command: number;
  readonly payload?: Uint8Array;
  readonly flag?: number;
}

export function encodeMspFrame(options: EncodeMspOptions): Uint8Array {
  const payload = options.payload ?? new Uint8Array(0);
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(`MSP payload too large: ${payload.length} bytes`);
  }
  const flag = options.flag ?? 0;
  const frame = new Uint8Array(9 + payload.length);
  frame[0] = CHAR_DOLLAR;
  frame[1] = CHAR_X;
  frame[2] = DIR_BYTES[options.direction];
  frame[3] = flag;
  frame[4] = options.command & 0xff;
  frame[5] = (options.command >> 8) & 0xff;
  frame[6] = payload.length & 0xff;
  frame[7] = (payload.length >> 8) & 0xff;
  frame.set(payload, 8);
  frame[8 + payload.length] = crc8DvbS2(frame, 3, 8 + payload.length);
  return frame;
}

type ParserState =
  | 'idle'
  | 'marker'
  | 'direction'
  | 'flag'
  | 'cmd-lo'
  | 'cmd-hi'
  | 'len-lo'
  | 'len-hi'
  | 'payload'
  | 'crc';

/**
 * Incremental MSPv2 frame parser. Feed it arbitrary chunks; it returns
 * completed frames and re-synchronizes on garbage or CRC failures.
 */
export class MspStreamParser {
  private state: ParserState = 'idle';
  private direction: MspDirection = 'request';
  private flag = 0;
  private command = 0;
  private length = 0;
  private payload = new Uint8Array(0);
  private payloadOffset = 0;
  private crcErrors_ = 0;
  private discardedBytes_ = 0;

  get crcErrors(): number {
    return this.crcErrors_;
  }

  /** True between frames — the next byte would have to be a '$' marker. */
  get isIdle(): boolean {
    return this.state === 'idle';
  }

  get discardedBytes(): number {
    return this.discardedBytes_;
  }

  push(chunk: Uint8Array): MspFrame[] {
    const frames: MspFrame[] = [];
    for (const byte of chunk) {
      const frame = this.pushByte(byte);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  private reset(): void {
    this.state = 'idle';
  }

  private discard(byte: number): void {
    this.discardedBytes_++;
    // A '$' inside garbage may be the start of a real frame.
    this.state = byte === CHAR_DOLLAR ? 'marker' : 'idle';
  }

  private pushByte(byte: number): MspFrame | null {
    switch (this.state) {
      case 'idle':
        if (byte === CHAR_DOLLAR) this.state = 'marker';
        else this.discardedBytes_++;
        return null;
      case 'marker':
        if (byte === CHAR_X) this.state = 'direction';
        else this.discard(byte);
        return null;
      case 'direction': {
        const direction = (Object.entries(DIR_BYTES) as [MspDirection, number][]).find(
          ([, b]) => b === byte,
        );
        if (!direction) {
          this.discard(byte);
          return null;
        }
        this.direction = direction[0];
        this.state = 'flag';
        return null;
      }
      case 'flag':
        this.flag = byte;
        this.state = 'cmd-lo';
        return null;
      case 'cmd-lo':
        this.command = byte;
        this.state = 'cmd-hi';
        return null;
      case 'cmd-hi':
        this.command |= byte << 8;
        this.state = 'len-lo';
        return null;
      case 'len-lo':
        this.length = byte;
        this.state = 'len-hi';
        return null;
      case 'len-hi':
        this.length |= byte << 8;
        if (this.length > MAX_PAYLOAD) {
          this.discardedBytes_ += 8;
          this.reset();
          return null;
        }
        this.payload = new Uint8Array(this.length);
        this.payloadOffset = 0;
        this.state = this.length === 0 ? 'crc' : 'payload';
        return null;
      case 'payload':
        this.payload[this.payloadOffset++] = byte;
        if (this.payloadOffset === this.length) this.state = 'crc';
        return null;
      case 'crc': {
        const header = new Uint8Array(5);
        header[0] = this.flag;
        header[1] = this.command & 0xff;
        header[2] = (this.command >> 8) & 0xff;
        header[3] = this.length & 0xff;
        header[4] = (this.length >> 8) & 0xff;
        let crc = crc8DvbS2(header);
        // Continue the CRC over the payload without re-concatenating buffers.
        for (let i = 0; i < this.payload.length; i++) {
          crc ^= this.payload[i]!;
          for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x80 ? ((crc << 1) & 0xff) ^ 0xd5 : (crc << 1) & 0xff;
          }
        }
        this.reset();
        if (crc !== byte) {
          this.crcErrors_++;
          return null;
        }
        return {
          direction: this.direction,
          command: this.command,
          flag: this.flag,
          payload: this.payload,
        };
      }
    }
  }
}

export function bytesFromAscii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) throw new Error(`non-ASCII character in "${text}"`);
    bytes[i] = code;
  }
  return bytes;
}

export function asciiFromBytes(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

export function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) +
    bytes[offset + 3]! * 0x1000000
  );
}

export function writeU32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}
