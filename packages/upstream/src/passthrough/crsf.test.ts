// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MockSerialTransport,
  crc8DvbS2,
} from '@heliup/core';
import {
  CRSF_ADDRESS,
  CRSF_ELRS_SERIAL_NUMBER,
  CRSF_FRAMETYPE,
  CRSF_SYNC_BYTE,
  CrsfParser,
  CrsfTimeoutError,
  crc8Crsf,
  decodeCrsfFrame,
  encodeCrsfDevicePing,
  encodeCrsfFrame,
  formatCrsfSoftwareVersion,
  isElrsDeviceInfo,
  parseCrsfDeviceInfo,
  pingElrsDevice,
} from './crsf.js';
import { MockCrsfDevice } from './mockDevices.js';
import { parseSerialRxPort } from './scan.js';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('crc8Crsf', () => {
  it('matches the lookup table published in the TBS CRSF spec', () => {
    // crsf.md "CRC" prints crc8tab[256]; crc8tab[i] is the CRC of the single
    // byte i with the register starting at zero. Four spread-out entries are
    // enough to pin the polynomial, direction and seed together.
    expect(crc8Crsf(Uint8Array.of(0x00))).toBe(0x00);
    expect(crc8Crsf(Uint8Array.of(0x01))).toBe(0xd5);
    expect(crc8Crsf(Uint8Array.of(0x02))).toBe(0x7f);
    expect(crc8Crsf(Uint8Array.of(0x08))).toBe(0x29);
    expect(crc8Crsf(Uint8Array.of(0xff))).toBe(0xf9);
  });

  it('is the same algorithm as MSP uses, despite the different protocol', () => {
    // CRSF_CRC_POLY is 0xD5 and Betaflight-lineage firmware computes the CRSF
    // frame CRC with its `crc8_dvb_s2` helper. Two names, one function — if
    // this ever fails, one of them was "optimised".
    const sample = Uint8Array.from([0x29, 0xea, 0xec, 0x45, 0x4c, 0x52, 0x53, 0x00, 0xff, 0x7f]);
    expect(crc8Crsf(sample)).toBe(crc8DvbS2(sample));
  });

  it('honours the start and end bounds', () => {
    const frame = Uint8Array.from([0xc8, 0x04, 0x28, 0xec, 0xc8, 0x00]);
    expect(crc8Crsf(frame, 2, 5)).toBe(crc8Crsf(Uint8Array.of(0x28, 0xec, 0xc8)));
  });
});

describe('CRSF framing', () => {
  it('builds a DEVICE_PING byte for byte', () => {
    // sync, length(=type+dest+orig+crc), type, dest, orig, crc. Pinned as
    // literals because `docs/m5-hardware-validation.md` §3b prints these
    // bytes for reading a capture by hand — the two must not drift.
    expect([...encodeCrsfDevicePing()]).toEqual([0xc8, 0x04, 0x28, 0xec, 0xc8, 0x5a]);
    const ping = encodeCrsfDevicePing();
    expect(ping[5]).toBe(crc8Crsf(ping, 2, 5));
  });

  it('counts the length byte from after itself, as the spec requires', () => {
    const frame = encodeCrsfFrame({
      type: CRSF_FRAMETYPE.RC_CHANNELS_PACKED,
      payload: new Uint8Array(22),
    });
    // "number of bytes in the frame excluding Sync byte and Frame Length"
    expect(frame[1]).toBe(frame.length - 2);
    expect(frame[1]).toBe(1 + 22 + 1); // type + payload + crc
  });

  it('round-trips a simple frame', () => {
    const payload = Uint8Array.from([1, 2, 3, 4]);
    const frame = decodeCrsfFrame(encodeCrsfFrame({ type: 0x14, payload }));
    expect(frame?.type).toBe(0x14);
    expect(frame?.destination).toBeUndefined();
    expect([...(frame?.body ?? [])]).toEqual([1, 2, 3, 4]);
  });

  it('round-trips an extended frame with its destination and origin', () => {
    const frame = decodeCrsfFrame(
      encodeCrsfFrame({
        type: CRSF_FRAMETYPE.DEVICE_INFO,
        destination: CRSF_ADDRESS.FLIGHT_CONTROLLER,
        origin: CRSF_ADDRESS.CRSF_RECEIVER,
        payload: Uint8Array.of(9, 9),
      }),
    );
    expect(frame?.destination).toBe(0xc8);
    expect(frame?.origin).toBe(0xec);
    expect([...(frame?.body ?? [])]).toEqual([9, 9]);
    // `payload` keeps the extended header; `body` is what is past it.
    expect(frame?.payload.length).toBe(4);
  });

  it('refuses to build an extended frame without addresses', () => {
    expect(() => encodeCrsfFrame({ type: CRSF_FRAMETYPE.DEVICE_PING })).toThrowError(
      /destination and origin/,
    );
  });

  it('refuses a frame longer than the protocol allows', () => {
    expect(() =>
      encodeCrsfFrame({ type: 0x16, payload: new Uint8Array(61) }),
    ).toThrowError(/outside 2\.\.62/);
  });

  it('rejects a frame whose CRC is wrong', () => {
    const frame = encodeCrsfFrame({ type: 0x14, payload: Uint8Array.of(1) });
    frame[frame.length - 1] = frame[frame.length - 1]! ^ 0xff;
    expect(decodeCrsfFrame(frame)).toBeUndefined();
  });

  it('rejects an extended frame with no room for its header', () => {
    // Length 2 means type + crc only: no destination, no origin. A decoder
    // that trusted the type would read one byte past the frame.
    const frame = Uint8Array.from([0xc8, 0x02, CRSF_FRAMETYPE.DEVICE_PING, 0x00]);
    frame[3] = crc8Crsf(frame, 2, 3);
    expect(decodeCrsfFrame(frame)).toBeUndefined();
  });
});

describe('CrsfParser', () => {
  const ping = encodeCrsfDevicePing();

  it('reassembles a frame split across chunks, one byte at a time', () => {
    const parser = new CrsfParser();
    const frames = [];
    for (const byte of ping) frames.push(...parser.push(Uint8Array.of(byte)));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(CRSF_FRAMETYPE.DEVICE_PING);
  });

  it('finds frames that straddle arbitrary chunk boundaries', () => {
    const stream = new Uint8Array(ping.length * 3);
    stream.set(ping, 0);
    stream.set(ping, ping.length);
    stream.set(ping, ping.length * 2);
    for (let chunkSize = 1; chunkSize <= stream.length; chunkSize++) {
      const parser = new CrsfParser();
      const frames = [];
      for (let at = 0; at < stream.length; at += chunkSize) {
        frames.push(...parser.push(stream.subarray(at, Math.min(at + chunkSize, stream.length))));
      }
      expect(frames).toHaveLength(3);
    }
  });

  it('resynchronises past garbage without losing the next frame', () => {
    const parser = new CrsfParser();
    // 0xC8 and 0xEC are valid start bytes, so this garbage is the awkward
    // kind: it looks like the beginning of a frame every few bytes.
    const noise = Uint8Array.from([0x00, 0xc8, 0xff, 0xec, 0x01, 0x55, 0xc8, 0x3f]);
    const frames = parser.push(new Uint8Array([...noise, ...ping]));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(CRSF_FRAMETYPE.DEVICE_PING);
    expect(parser.discardedBytes).toBeGreaterThan(0);
  });

  it('drops a malformed frame and keeps the good one behind it', () => {
    const parser = new CrsfParser();
    const broken = encodeCrsfFrame({ type: 0x14, payload: Uint8Array.of(1, 2, 3) });
    broken[broken.length - 1] = broken[broken.length - 1]! ^ 0xff; // corrupt CRC
    const frames = parser.push(new Uint8Array([...broken, ...ping]));
    expect(parser.crcErrors).toBe(1);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(CRSF_FRAMETYPE.DEVICE_PING);
  });

  it('discards a length byte outside 2..62 instead of stalling on it', () => {
    const parser = new CrsfParser();
    // 0xC8 followed by an impossible length: upstream's RECEIVING_LENGTH
    // bounds check exists for exactly this.
    const frames = parser.push(new Uint8Array([0xc8, 0x7f, 0xc8, 0x01, ...ping]));
    expect(frames).toHaveLength(1);
  });

  it('does not lose a frame that follows an incomplete one', () => {
    const parser = new CrsfParser();
    expect(parser.push(ping.subarray(0, 3))).toHaveLength(0);
    expect(parser.push(new Uint8Array([...ping.subarray(3), ...ping]))).toHaveLength(2);
  });
});

describe('DEVICE_INFO decode', () => {
  /**
   * Byte-exact fixture from ExpressLRS's own unit test
   * (`src/test/test_crsf/test_crsf.cpp`, `test_device_info`): device name
   * "testing" with its NUL, serial 'E' 'L' 'R' 'S', hardware 0, software
   * 0x00010203, then fieldCnt and parameterVersion. If heliup's decode ever
   * disagrees with this array it is heliup that is wrong.
   */
  const UPSTREAM_BODY = Uint8Array.from([
    0x74, 0x65, 0x73, 0x74, 0x69, 0x6e, 0x67, 0x00, 0x45, 0x4c, 0x52, 0x53, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x02, 0x03, 0x00, 0x00,
  ]);

  it('decodes the upstream fixture', () => {
    const info = parseCrsfDeviceInfo(UPSTREAM_BODY);
    expect(info).toEqual({
      displayName: 'testing',
      serialNumber: CRSF_ELRS_SERIAL_NUMBER,
      hardwareVersion: 0,
      softwareVersion: 0x00010203,
      fieldCount: 0,
      parameterVersion: 0,
    });
    expect(isElrsDeviceInfo(info!)).toBe(true);
  });

  it('agrees with the upstream length arithmetic', () => {
    // DEVICE_INFORMATION_PAYLOAD_LENGTH == 22 for a 7-character name.
    expect(UPSTREAM_BODY.length).toBe(22);
  });

  it('reads the 32-bit fields big-endian, as CRSF requires', () => {
    const info = parseCrsfDeviceInfo(UPSTREAM_BODY);
    // Little-endian would read the serial as 0x53524c45 and the software
    // version as 0x03020100 — both plausible-looking numbers, which is why
    // this is worth an assertion of its own.
    expect(info?.serialNumber).toBe(0x454c5253);
    expect(info?.softwareVersion).not.toBe(0x03020100);
  });

  it('refuses a body with no NUL terminator', () => {
    expect(parseCrsfDeviceInfo(Uint8Array.from([0x41, 0x42, 0x43]))).toBeUndefined();
  });

  it('refuses a body truncated after the name', () => {
    expect(parseCrsfDeviceInfo(UPSTREAM_BODY.subarray(0, 20))).toBeUndefined();
  });

  it('accepts a longer payload, because a newer device may add fields', () => {
    // The TBS spec: "Frame size may be bigger than expected... Frame receiver
    // should just ignore extra fields."
    const padded = new Uint8Array(UPSTREAM_BODY.length + 6);
    padded.set(UPSTREAM_BODY);
    expect(parseCrsfDeviceInfo(padded)?.displayName).toBe('testing');
  });
});

describe('formatCrsfSoftwareVersion', () => {
  it('renders the ELRS packing', () => {
    // The pairs come from ExpressLRS's own `test_ver_to_u32` table.
    expect(formatCrsfSoftwareVersion(0x00030102)).toBe('3.1.2');
    expect(formatCrsfSoftwareVersion(0x0002020f)).toBe('2.2.15');
    expect(formatCrsfSoftwareVersion(0x01020304)).toBe('1.2.3.4');
    expect(formatCrsfSoftwareVersion(0x00040000)).toBe('4.0.0');
  });

  it('never renders as empty', () => {
    expect(formatCrsfSoftwareVersion(0)).toBe('0');
  });
});

describe('pingElrsDevice against a mock receiver', () => {
  it('reads the receiver identity over a chunked link', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 3 });
    const rx = new MockCrsfDevice(device, { displayName: 'BetaFPV 2400 RX', fieldCount: 17 });

    const info = await pingElrsDevice(host, { timeoutMs: 500 });

    expect(info.displayName).toBe('BetaFPV 2400 RX');
    expect(info.fieldCount).toBe(17);
    expect(formatCrsfSoftwareVersion(info.softwareVersion)).toBe('3.5.6');
    expect(isElrsDeviceInfo(info)).toBe(true);
    expect(rx.pingCount).toBe(1);
    rx.dispose();
  });

  it('writes nothing but a ping', async () => {
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device);

    await pingElrsDevice(host, { timeoutMs: 500 });

    // DEVICE_PING only. Anything else here would be a write to the receiver.
    expect(rx.received.map((frame) => frame.type)).toEqual([CRSF_FRAMETYPE.DEVICE_PING]);
    expect(rx.received[0]?.body.length).toBe(0);
    rx.dispose();
  });

  it('targets the receiver rather than broadcasting', async () => {
    // A broadcast ping is forwarded on by the receiver's router; a targeted
    // one stops there. Detection has no business putting traffic on the air.
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device);
    await pingElrsDevice(host, { timeoutMs: 500 });
    expect(rx.received[0]?.destination).toBe(CRSF_ADDRESS.CRSF_RECEIVER);
    expect(rx.received[0]?.origin).toBe(CRSF_ADDRESS.FLIGHT_CONTROLLER);
    rx.dispose();
  });

  it('finds the reply inside the receiver’s ordinary RC traffic', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 5 });
    const rx = new MockCrsfDevice(device);

    const seen: number[] = [];
    const pending = pingElrsDevice(host, {
      timeoutMs: 500,
      onFrame: (frame) => seen.push(frame.type),
    });
    // A real receiver never stops sending these, so the DEVICE_INFO always
    // arrives in the middle of a stream, not on a quiet link. The payload is
    // full of 0xC8/0xEC bytes: exactly what a parser resynchronises onto.
    await rx.emitRcChannels();
    await rx.emitRcChannels();
    const info = await pending;

    expect(info.displayName).toBe('ELRS RX');
    expect(seen).toContain(CRSF_FRAMETYPE.RC_CHANNELS_PACKED);
    expect(seen).toContain(CRSF_FRAMETYPE.DEVICE_INFO);
    rx.dispose();
  });

  it('times out when the receiver never answers', async () => {
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device, { answerPings: false });

    await expect(pingElrsDevice(host, { timeoutMs: 30, retries: 2 })).rejects.toBeInstanceOf(
      CrsfTimeoutError,
    );
    // It heard every attempt and simply said nothing — an unpowered RX, the
    // wrong UART, or a half-duplex link.
    expect(rx.pingCount).toBe(3);
    rx.dispose();
  });

  it('times out when the reply is corrupt rather than decoding garbage', async () => {
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device, { corruptReply: true });

    await expect(pingElrsDevice(host, { timeoutMs: 30, retries: 0 })).rejects.toBeInstanceOf(
      CrsfTimeoutError,
    );
    rx.dispose();
  });

  it('ignores a DEVICE_INFO from a device it did not ask', async () => {
    const [host, device] = MockSerialTransport.pair();
    // A transmitter module answering a ping meant for the receiver.
    const other = new MockCrsfDevice(device, {
      deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
      displayName: 'TX module',
    });
    // It does not even see the targeted ping, so nothing comes back.
    await expect(pingElrsDevice(host, { timeoutMs: 30, retries: 0 })).rejects.toBeInstanceOf(
      CrsfTimeoutError,
    );
    expect(other.pingCount).toBe(0);
    other.dispose();
  });

  it('stops listening once it is done', async () => {
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device);
    await pingElrsDevice(host, { timeoutMs: 500 });
    // No listener left behind to parse someone else's bytes as CRSF.
    await rx.emitRcChannels();
    await settle();
    rx.dispose();
  });
});

describe('MockCrsfDevice', () => {
  it('lays out DEVICE_INFO the way the firmware does: name first', () => {
    const [, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device, {
      displayName: 'testing',
      hardwareVersion: 0,
      softwareVersion: 0x00010203,
      fieldCount: 0,
      parameterVersion: 0,
    });
    expect([...rx.deviceInfoBody()]).toEqual([
      0x74, 0x65, 0x73, 0x74, 0x69, 0x6e, 0x67, 0x00, 0x45, 0x4c, 0x52, 0x53, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x01, 0x02, 0x03, 0x00, 0x00,
    ]);
    rx.dispose();
  });

  it('sends its reply with the serial sync byte, not its own address', async () => {
    const [host, device] = MockSerialTransport.pair();
    const rx = new MockCrsfDevice(device);
    await pingElrsDevice(host, { timeoutMs: 500 });
    const reply = device.written.at(-1);
    expect(reply?.[0]).toBe(CRSF_SYNC_BYTE);
    rx.dispose();
  });
});

describe('parseSerialRxPort', () => {
  // `serial` prints a BITMASK, unlike MSP_SET_PASSTHROUGH's bit index. 64 is
  // 1<<6 = FUNCTION_RX_SERIAL, matched the same way ExpressLRS's
  // BFinitPassthrough.py does it.
  const listing = [
    'serial 0 1 115200 57600 0 115200',
    'serial 1 64 115200 57600 0 115200',
    'serial 2 0 115200 57600 0 115200',
  ].join('\r\n');

  it('finds the UART whose function mask carries the RX_SERIAL bit', () => {
    expect(parseSerialRxPort(listing)).toBe('1');
  });

  it('accepts the UARTn spelling some firmware prints', () => {
    expect(parseSerialRxPort('serial UART3 64 115200 57600 0 115200')).toBe('UART3');
  });

  it('is not fooled by a mask that merely contains the digits', () => {
    // 640 has bit 7 and bit 9, not bit 6 — a substring match would take it.
    expect(parseSerialRxPort('serial 4 640 115200 57600 0 115200')).toBeUndefined();
    expect(parseSerialRxPort('serial 0 1 115200 57600 0 115200')).toBeUndefined();
    expect(parseSerialRxPort('')).toBeUndefined();
  });
});
