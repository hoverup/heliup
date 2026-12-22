// SPDX-License-Identifier: GPL-3.0-only

import type { CrsfDeviceInfo } from '@heliup/core';
import { type SerialTransport, type Unsubscribe } from '@heliup/core';

/**
 * CRSF (Crossfire) framing and the DEVICE_PING / DEVICE_INFO exchange — how
 * heliup asks an ExpressLRS receiver what it is WITHOUT writing anything to
 * it.
 *
 * Everything in this file is transcribed from working upstream code, never
 * inferred, because that is the lesson `am32.ts` paid for. Sources, all read
 * directly:
 *
 * - `ExpressLRS/ExpressLRS` @ 5909f77 (2026-07-31)
 *   - `src/include/crsf_protocol.h` — `CRSF_CRC_POLY`, `CRSF_SYNC_BYTE`,
 *     packet-length bounds, `crsf_frame_type_e`, `crsf_addr_e`,
 *     `crsf_header_t` / `crsf_ext_header_t`, `deviceInformationPacket_t`.
 *   - `src/lib/CrsfProtocol/CRSFRouter.cpp` `SetHeaderAndCrc` /
 *     `SetExtendedHeaderAndCrc` — what the CRC covers.
 *   - `src/lib/CrsfProtocol/CRSFParser.cpp` `processByte` — the receiving
 *     state machine, including which start bytes are accepted and the
 *     length bounds check.
 *   - `src/lib/CrsfProtocol/CRSFEndpoint.cpp` `sendDeviceInformationPacket`
 *     — the DEVICE_INFO payload, **name first**, then the packed struct.
 *   - `src/test/test_crsf/test_crsf.cpp` `test_device_info` — a byte-exact
 *     expectation for that payload, reproduced as a fixture in the tests.
 *   - `src/lua/elrs.lua` `parseDeviceInfoMessage` — the handset-side decode,
 *     an independent confirmation of the field order.
 * - `tbs-fpv/tbs-crsf-spec` `crsf.md` — "Frame Construction", "CRC",
 *   "Device Addresses", "0x28 Parameter Ping Devices", "0x29 Parameter
 *   Device Information". Independent, and it agrees.
 * - `rotorflight/rotorflight-firmware` — `src/main/rx/crsf_protocol.h`
 *   (addresses, `CRSF_BAUDRATE`), `src/main/rx/crsf.c` `crsfFrameCRC`,
 *   `src/main/telemetry/crsf.c` `crsfFrameDeviceInfo`. The FC end of the
 *   same wire, and it agrees too.
 *
 * Frame layout (both directions):
 *
 *   sync  length  type  [dest orig]  payload…  crc8
 *
 * `length` counts every byte AFTER itself: type + payload + crc. Frame types
 * 0x28 and above carry an extended header, so their first two payload bytes
 * are the destination and origin addresses. The CRC covers the type byte
 * through the last payload byte — not the sync byte, not the length.
 *
 * NOTE ON THE CRC: this is the SAME algorithm as MSP's, not a different one.
 * CRSF's poly is 0xD5 (`CRSF_CRC_POLY`), init 0, MSB-first, no reflection and
 * no final xor — i.e. CRC-8/DVB-S2. Betaflight-lineage firmware makes that
 * explicit by computing the CRSF frame CRC with its `crc8_dvb_s2` helper
 * (`rotorflight-firmware src/main/rx/crsf.c:331`). {@link crc8Crsf} exists as
 * its own name because the two protocols are unrelated and could diverge; a
 * test asserts the two implementations agree today.
 */

/**
 * Serial sync byte. Per `SerialCRSF::forwardMessage`
 * (ExpressLRS `src/src/rx-serial/SerialCRSF.cpp:21`), "CRSF on a serial port
 * _always_ has 0xC8 as a sync byte rather than the device_id" — the receiver
 * overwrites byte 0 with this before putting a frame on the wire to the FC.
 */
export const CRSF_SYNC_BYTE = 0xc8;

/**
 * Start bytes a CRSF parser accepts: 0xC8 (flight controller / serial sync),
 * 0xEA (radio transmitter), 0xEC (CRSF receiver), and 0xEE (CRSF transmitter
 * module, used as the sync byte on the handset <-> TX module serial link).
 * Restricting the set is what keeps the parser from re-synchronising onto a
 * plausible-looking byte inside an RC-channels frame.
 */
export const CRSF_START_BYTES: readonly number[] = [0xc8, 0xea, 0xec, 0xee];

/**
 * Valid range of the length byte, from `CRSFParser::processByte`
 * (`RECEIVING_LENGTH`): `CRSF_MIN_PACKET_LEN - 2` … `CRSF_MAX_PACKET_LEN - 2`,
 * i.e. 2…62. Anything else is line noise and the frame is dropped.
 */
export const CRSF_MIN_FRAME_LENGTH = 2;
export const CRSF_MAX_FRAME_LENGTH = 62;

/** Frame types 0x28 and up carry the extended (dest/orig) header. */
export const CRSF_EXTENDED_TYPE_MIN = 0x28;

/** `crsf_frame_type_e`; only the types heliup names are listed. */
export const CRSF_FRAMETYPE = {
  LINK_STATISTICS: 0x14,
  RC_CHANNELS_PACKED: 0x16,
  DEVICE_PING: 0x28,
  DEVICE_INFO: 0x29,
  PARAMETER_SETTINGS_ENTRY: 0x2b,
  PARAMETER_READ: 0x2c,
  PARAMETER_WRITE: 0x2d,
  ELRS_STATUS: 0x2e,
  COMMAND: 0x32,
} as const;

/** `crsf_addr_e`. Same values in ExpressLRS, the TBS spec and Rotorflight. */
export const CRSF_ADDRESS = {
  BROADCAST: 0x00,
  USB: 0x10,
  FLIGHT_CONTROLLER: 0xc8,
  RADIO_TRANSMITTER: 0xea,
  CRSF_RECEIVER: 0xec,
  CRSF_TRANSMITTER: 0xee,
  ELRS_LUA: 0xef,
} as const;

/**
 * CRSF frame CRC: poly 0xD5, init 0, MSB-first, no reflection, no final xor.
 * From `GENERIC_CRC8` (`ExpressLRS src/lib/CRC/crc.cpp`) with
 * `CRSF_CRC_POLY`; the TBS spec publishes the equivalent lookup table.
 */
export function crc8Crsf(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) & 0xff) ^ 0xd5 : (crc << 1) & 0xff;
    }
  }
  return crc;
}

export interface CrsfFrame {
  /** Byte 0. 0xC8 on a serial link; a device address when routed. */
  readonly syncByte: number;
  readonly type: number;
  /** Everything between the type byte and the CRC, extended header included. */
  readonly payload: Uint8Array;
  /** Extended-header destination address; undefined for types below 0x28. */
  readonly destination?: number;
  readonly origin?: number;
  /** Payload past the extended header. Identical to `payload` below 0x28. */
  readonly body: Uint8Array;
}

export function isExtendedFrameType(type: number): boolean {
  return type >= CRSF_EXTENDED_TYPE_MIN;
}

export interface EncodeCrsfFrameOptions {
  readonly type: number;
  /** Bytes after the type byte; for extended types the caller uses `dest`/`origin`. */
  readonly payload?: Uint8Array;
  readonly syncByte?: number;
  /** Required for extended types (>= 0x28); ignored below. */
  readonly destination?: number;
  readonly origin?: number;
}

/**
 * Build a frame. The length byte counts type + payload + crc, and the CRC
 * covers type + payload, exactly as `SetHeaderAndCrc` does upstream.
 */
export function encodeCrsfFrame(options: EncodeCrsfFrameOptions): Uint8Array {
  const extended = isExtendedFrameType(options.type);
  if (extended && (options.destination === undefined || options.origin === undefined)) {
    throw new Error(
      `CRSF frame type 0x${options.type.toString(16)} needs destination and origin addresses`,
    );
  }
  const body = options.payload ?? new Uint8Array(0);
  const header = extended ? 2 : 0;
  const frameLength = 1 + header + body.length + 1; // type + [dest orig] + payload + crc
  if (frameLength < CRSF_MIN_FRAME_LENGTH || frameLength > CRSF_MAX_FRAME_LENGTH) {
    throw new Error(`CRSF frame length ${frameLength} outside 2..62`);
  }
  const frame = new Uint8Array(2 + frameLength);
  frame[0] = options.syncByte ?? CRSF_SYNC_BYTE;
  frame[1] = frameLength;
  frame[2] = options.type;
  if (extended) {
    frame[3] = options.destination!;
    frame[4] = options.origin!;
  }
  frame.set(body, 3 + header);
  frame[frame.length - 1] = crc8Crsf(frame, 2, frame.length - 1);
  return frame;
}

/**
 * Decode one complete frame. Returns undefined when the buffer is too short,
 * the length byte is out of range or the CRC does not match — the parser uses
 * that to resynchronise rather than trusting a guess.
 */
export function decodeCrsfFrame(bytes: Uint8Array): CrsfFrame | undefined {
  if (bytes.length < 4) return undefined;
  const frameLength = bytes[1]!;
  if (frameLength < CRSF_MIN_FRAME_LENGTH || frameLength > CRSF_MAX_FRAME_LENGTH) return undefined;
  const total = frameLength + 2;
  if (bytes.length < total) return undefined;
  if (crc8Crsf(bytes, 2, total - 1) !== bytes[total - 1]!) return undefined;
  const type = bytes[2]!;
  const payload = bytes.subarray(3, total - 1);
  if (!isExtendedFrameType(type)) {
    return { syncByte: bytes[0]!, type, payload, body: payload };
  }
  // An extended frame with no room for dest+orig is malformed, not empty.
  if (payload.length < 2) return undefined;
  return {
    syncByte: bytes[0]!,
    type,
    payload,
    destination: payload[0]!,
    origin: payload[1]!,
    body: payload.subarray(2),
  };
}

export interface CrsfParserOptions {
  /** Start bytes to accept; defaults to {@link CRSF_START_BYTES}. */
  readonly startBytes?: readonly number[];
}

/**
 * Incremental CRSF parser. Feed it arbitrary chunks; it returns every
 * complete frame and resynchronises a byte at a time on garbage.
 *
 * Resynchronising one byte at a time matters here in a way it does not for
 * the 4-way interface: an ELRS receiver in passthrough is still streaming its
 * ordinary RC-channels and link-statistics frames at full rate, so the
 * DEVICE_INFO reply arrives in the middle of unrelated traffic and can — and
 * on a real link will — straddle chunk boundaries.
 */
export class CrsfParser {
  private buffer: number[] = [];
  private readonly startBytes: ReadonlySet<number>;
  private crcErrors_ = 0;
  private discardedBytes_ = 0;

  constructor(options: CrsfParserOptions = {}) {
    this.startBytes = new Set(options.startBytes ?? CRSF_START_BYTES);
  }

  get crcErrors(): number {
    return this.crcErrors_;
  }

  get discardedBytes(): number {
    return this.discardedBytes_;
  }

  push(chunk: Uint8Array): CrsfFrame[] {
    for (const byte of chunk) this.buffer.push(byte);
    const frames: CrsfFrame[] = [];
    while (this.buffer.length > 0) {
      if (!this.startBytes.has(this.buffer[0]!)) {
        this.drop(1);
        continue;
      }
      if (this.buffer.length < 2) break; // need the length byte
      const frameLength = this.buffer[1]!;
      if (frameLength < CRSF_MIN_FRAME_LENGTH || frameLength > CRSF_MAX_FRAME_LENGTH) {
        this.drop(1); // that byte was not a frame start after all
        continue;
      }
      const total = frameLength + 2;
      if (this.buffer.length < total) break; // wait for the rest of the frame
      const bytes = Uint8Array.from(this.buffer.slice(0, total));
      const frame = decodeCrsfFrame(bytes);
      if (frame === undefined) {
        this.crcErrors_++;
        this.drop(1);
        continue;
      }
      this.buffer = this.buffer.slice(total);
      frames.push(frame);
    }
    return frames;
  }

  private drop(count: number): void {
    this.discardedBytes_ += count;
    this.buffer = this.buffer.slice(count);
  }
}

/**
 * The decoded DEVICE_INFO reading.
 *
 * DECLARED IN `@heliup/core` and re-exported here — see `view/readings.ts`.
 * It is a data shape rather than transcribed protocol, and core's view models
 * judge a receiver against a baseline from it; core may not import
 * this package, so the shape lives there and the parser stays here.
 */
export type { CrsfDeviceInfo } from '@heliup/core';

/** ExpressLRS reports 'E' 'L' 'R' 'S' as its serial number. */
export const CRSF_ELRS_SERIAL_NUMBER = 0x454c5253;

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  );
}

/** Decode a DEVICE_INFO body (the bytes after destination/origin). */
export function parseCrsfDeviceInfo(body: Uint8Array): CrsfDeviceInfo | undefined {
  const terminator = body.indexOf(0);
  if (terminator === -1) return undefined; // name must be NUL-terminated
  const fields = terminator + 1;
  // name + serial + hardware + software + fieldCnt + parameterVersion
  if (body.length < fields + 14) return undefined;
  let name = '';
  for (let i = 0; i < terminator; i++) name += String.fromCharCode(body[i]!);
  return {
    displayName: name,
    serialNumber: readU32BE(body, fields),
    hardwareVersion: readU32BE(body, fields + 4),
    softwareVersion: readU32BE(body, fields + 8),
    fieldCount: body[fields + 12]!,
    parameterVersion: body[fields + 13]!,
  };
}

export function isElrsDeviceInfo(info: CrsfDeviceInfo): boolean {
  return info.serialNumber === CRSF_ELRS_SERIAL_NUMBER;
}

/**
 * Render `softwareVersion` the way ExpressLRS packed it.
 *
 * `VersionStrToU32` (`CRSFEndpoint.cpp:375`) folds a dotted version string
 * into one byte per field, most significant first, so "3.5.6" becomes
 * 0x00030506. Leading zero bytes are padding and are dropped again here.
 *
 * CAVEAT, from the same function: when the firmware's version string cannot
 * be parsed at all it substitutes `OTA_VERSION_ID << 16`, which renders as a
 * plausible-looking "N.0.0". A version ending in `.0.0` may therefore be a
 * parse failure rather than a release — cross-check against the display name
 * before writing it into the registry. Only ExpressLRS is known to use this
 * encoding; another CRSF vendor may pack the field differently.
 */
export function formatCrsfSoftwareVersion(value: number): string {
  const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
  let first = 0;
  while (first < bytes.length - 1 && bytes[first] === 0) first++;
  return bytes.slice(first).join('.');
}

/**
 * A silent receiver, in two lengths — see `core view/fault.ts`.
 *
 * {@link summary} is what may be STORED on the device, because a reading's
 * `error` becomes the row's note and a row may not carry prose. `message` keeps
 * the ping count and the timeout, which is what the activity log wants and what
 * makes the difference between "nothing on the wire" and "it answered late"
 * readable after the fact.
 */
export class CrsfTimeoutError extends Error {
  readonly summary = 'the receiver did not answer';

  constructor(timeoutMs: number, attempts: number) {
    super(
      `no CRSF DEVICE_INFO after ${attempts} ping(s) of ${timeoutMs}ms — ` +
        'the receiver did not answer',
    );
    this.name = 'CrsfTimeoutError';
  }
}

export interface CrsfPingOptions {
  /**
   * Who to ping. Defaults to the receiver's own address (0xEC), which is
   * deliberately NOT the broadcast address: `CRSFRouter::processMessage`
   * stops routing an extended frame once `dest_addr == device_id`, so a
   * targeted ping stays on the wire instead of being forwarded over the air
   * to the transmitter. (The ELRS Lua script broadcasts —
   * `crossfireTelemetryPush(0x28, { 0x00, 0xEA })` — because it is looking
   * for every device on the link, which heliup is not.)
   */
  readonly destination?: number;
  /**
   * The address heliup answers to. Defaults to 0xC8 (flight controller),
   * which is what upstream's own `test_device_info` uses for this exchange
   * and what the wire heliup is sitting on normally carries. The receiver
   * copies it into the reply's destination field.
   */
  readonly origin?: number;
  readonly syncByte?: number;
  /** Per attempt. A receiver answers a ping within its next loop pass. */
  readonly timeoutMs?: number;
  /** Extra pings after the first. A ping is read-only, so retrying is free. */
  readonly retries?: number;
  /** Every CRSF frame seen while waiting — RC traffic included. */
  readonly onFrame?: (frame: CrsfFrame) => void;
}

/** The exact bytes of a DEVICE_PING, for callers that want to log them. */
export function encodeCrsfDevicePing(options: CrsfPingOptions = {}): Uint8Array {
  return encodeCrsfFrame({
    type: CRSF_FRAMETYPE.DEVICE_PING,
    // TARGETED at the receiver, deliberately. `CRSFRouter.cpp:48` would also
    // accept CRSF_ADDRESS_BROADCAST, and that looks like the safer choice for
    // discovery — but `CRSFRouter.cpp:93-96` forwards a broadcast to every
    // endpoint, which for a receiver means out over the RF link to the
    // handset. A targeted ping stops at the receiver. Detection has no
    // business putting traffic on the air; pass `destination` explicitly if
    // you want broadcast and accept that consequence.
    destination: options.destination ?? CRSF_ADDRESS.CRSF_RECEIVER,
    origin: options.origin ?? CRSF_ADDRESS.FLIGHT_CONTROLLER,
    ...(options.syncByte !== undefined ? { syncByte: options.syncByte } : {}),
  });
}

/**
 * Send DEVICE_PING and resolve the DEVICE_INFO that comes back.
 *
 * READ-ONLY: a ping has no payload and changes nothing on the receiver. It is
 * the CRSF equivalent of `scanEscs` — the cheapest way to find out whether
 * heliup can reach the receiver at all, with nothing at stake if it cannot.
 *
 * The transport must already be raw (the FC bridging its receiver UART); the
 * MSP client must be detached first, exactly as for the 4-way interface.
 */
export async function pingElrsDevice(
  transport: SerialTransport,
  options: CrsfPingOptions = {},
): Promise<CrsfDeviceInfo> {
  const timeoutMs = options.timeoutMs ?? 1000;
  const attempts = (options.retries ?? 2) + 1;
  const destination = options.destination ?? CRSF_ADDRESS.CRSF_RECEIVER;
  const parser = new CrsfParser();
  const ping = encodeCrsfDevicePing(options);

  let deliver: ((info: CrsfDeviceInfo) => void) | undefined;
  const unsubscribe: Unsubscribe = transport.onData((chunk) => {
    for (const frame of parser.push(chunk)) {
      options.onFrame?.(frame);
      if (frame.type !== CRSF_FRAMETYPE.DEVICE_INFO) continue;
      // With a targeted ping only the device we asked may answer for it;
      // a broadcast takes whoever replies first.
      if (destination !== CRSF_ADDRESS.BROADCAST && frame.origin !== destination) continue;
      const info = parseCrsfDeviceInfo(frame.body);
      if (info !== undefined) deliver?.(info);
    }
  });

  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const info = await new Promise<CrsfDeviceInfo | undefined>((resolve, reject) => {
        const timer = setTimeout(() => {
          deliver = undefined;
          resolve(undefined);
        }, timeoutMs);
        deliver = (value) => {
          clearTimeout(timer);
          deliver = undefined;
          resolve(value);
        };
        transport.write(ping).catch((error: unknown) => {
          clearTimeout(timer);
          deliver = undefined;
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      });
      if (info !== undefined) return info;
    }
    throw new CrsfTimeoutError(timeoutMs, attempts);
  } finally {
    unsubscribe();
  }
}
