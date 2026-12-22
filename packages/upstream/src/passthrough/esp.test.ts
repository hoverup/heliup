// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  ESP_FLASH_SECTOR_SIZE,
  ESP_FLASH_WRITE_SIZE,
  EspLoader,
  SlipParser,
  esp8266EraseSize,
  slipEncode,
} from './esp.js';
import { MockEspDevice } from './mockDevices.js';
import { MockSerialTransport } from '@heliup/core';

describe('esp8266EraseSize', () => {
  // Reference values produced by running ESP8266ROM.get_erase_size() from the
  // esptool ExpressLRS vendors (src/python/external/esptool). These are not
  // heliup's arithmetic — they are the workaround for the ROM's erase bug, and
  // the whole point is to match it exactly.
  it.each([
    [0x0, 0x61a80, 0x52000],
    [0x0, 0x1000, 0x1000],
    [0x0, 0x1, 0x1000],
    [0x0, 0x10000, 0x8000],
    [0x1000, 0x8000, 0x4000],
    [0x10000, 0x61a80, 0x52000],
    [0x0, 0x20000, 0x10000],
  ])('offset %#x size %#x -> %#x', (offset, size, expected) => {
    expect(esp8266EraseSize(offset, size)).toBe(expected);
  });

  it('never asks to erase more than the image size', () => {
    // This is the property that matters on an ExpressLRS receiver: erase past
    // the application partition and you take LittleFS with it, and LittleFS is
    // where the receiver keeps /options.json — its binding.
    for (let size = 1; size < 0x80000; size += 0x777) {
      expect(esp8266EraseSize(0, size)).toBeLessThanOrEqual(
        Math.ceil(size / ESP_FLASH_SECTOR_SIZE) * ESP_FLASH_SECTOR_SIZE,
      );
    }
  });

  it('differs from the raw size, which is what the stub would use', () => {
    // Sending the raw size to the ROM loader was the bug: for a typical ELRS
    // image it asks for 64 KiB more erase than the workaround does.
    const size = 0x61a80;
    expect(esp8266EraseSize(0, size)).toBe(0x52000);
    expect(size - esp8266EraseSize(0, size)).toBe(0xfa80);
  });
});

describe('SLIP framing', () => {
  it('round-trips a payload containing both escape bytes', () => {
    const payload = Uint8Array.from([0x00, 0xc0, 0xdb, 0xdc, 0xdd, 0xff]);
    const parser = new SlipParser();
    const packets = parser.push(slipEncode(payload));
    expect(packets).toHaveLength(1);
    expect([...packets[0]!]).toEqual([...payload]);
  });

  it('reassembles a packet split across chunk boundaries', () => {
    const encoded = slipEncode(Uint8Array.from([1, 0xc0, 2, 0xdb, 3]));
    const parser = new SlipParser();
    const packets: Uint8Array[] = [];
    for (const byte of encoded) packets.push(...parser.push(Uint8Array.of(byte)));
    expect(packets).toHaveLength(1);
    expect([...packets[0]!]).toEqual([1, 0xc0, 2, 0xdb, 3]);
  });

  it('ignores noise before the first delimiter', () => {
    // The FC's own chatter is still draining out of the link when the ESP
    // bootloader starts answering.
    const parser = new SlipParser();
    const encoded = slipEncode(Uint8Array.from([0x01, 0x08]));
    const joined = new Uint8Array(4 + encoded.length);
    joined.set([0x0d, 0x0a, 0x23, 0x20]);
    joined.set(encoded, 4);
    const packets = parser.push(joined);
    expect(packets).toHaveLength(1);
    expect([...packets[0]!]).toEqual([0x01, 0x08]);
  });
});

describe('flash_begin parameters', () => {
  it('sends the ERASE size, not the image size', async () => {
    const [host, device] = MockSerialTransport.pair();
    const esp = new MockEspDevice(device);
    const loader = new EspLoader(host, { timeoutMs: 500, flashTimeoutMs: 1000 });
    loader.attach();
    await loader.sync();
    await loader.flashBegin(0x61a80, 0);
    // Sending 0x61a80 here was the bug: the ROM erases up front, and the
    // surplus runs past the application partition into LittleFS, where an
    // ExpressLRS receiver keeps /options.json.
    expect(esp.flashBeginEraseSize).toBe(0x52000);
    expect(esp.flashBeginBlocks).toBe(Math.ceil(0x61a80 / ESP_FLASH_WRITE_SIZE));
    expect(esp.flashBeginBlockSize).toBe(ESP_FLASH_WRITE_SIZE);
    expect(esp.flashBeginOffset).toBe(0);
    loader.detach();
  });

  it('sends the raw size when told it is talking to a stub', async () => {
    const [host, device] = MockSerialTransport.pair();
    const esp = new MockEspDevice(device);
    const loader = new EspLoader(host, { timeoutMs: 500, rom: false });
    loader.attach();
    await loader.sync();
    await loader.flashBegin(0x61a80, 0);
    expect(esp.flashBeginEraseSize).toBe(0x61a80);
    loader.detach();
  });
});
