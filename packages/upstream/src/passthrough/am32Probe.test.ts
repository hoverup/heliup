// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FourWayClient, MockSerialTransport } from '@heliup/core';
import { MockFourWayDevice } from './mockDevices.js';
import { AM32_LAYOUT_SIZE, AM32_MCU_VARIANTS } from './am32.js';
import { Am32ProbeError, findBlankEscPages, probeEscWrite } from './am32Probe.js';

const F051 = AM32_MCU_VARIANTS[0x1f06]!;
/** Where the official image's code ends and its 5528-byte gap begins. */
const CODE_END = 0x6648;

const connect = (options: { blankGap?: boolean } = {}) => {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 29 });
  const fc = new MockFourWayDevice(device);
  const client = new FourWayClient(host, { timeoutMs: 500 });
  client.attach();
  const memory = fc.flash.get(0)!;
  // Lay the ESC out like a real one running the official image: code, then a
  // gap that reads 0xFF, then the name block, then the settings page.
  const gapStart = options.blankGap === false ? F051.eepromOffset : CODE_END;
  for (let at = F051.firmwareStart; at < gapStart; at++) memory.set(at, (at * 7) & 0xff);
  for (let at = gapStart; at < F051.eepromOffset - 32; at++) memory.set(at, 0xff);
  for (let i = 0; i < 32; i++) memory.set(F051.eepromOffset - 32 + i, 0x41);
  for (let i = 0; i < AM32_LAYOUT_SIZE; i++) memory.set(F051.eepromOffset + i, (i * 3 + 7) & 0xff);
  return { client, fc, memory };
};

describe('findBlankEscPages', () => {
  it('finds the pages inside the image gap and nothing else', async () => {
    const { client } = connect();
    const { pages } = await findBlankEscPages(client, 0);
    expect(pages.length).toBeGreaterThan(0);
    // Every page it offers must actually be blank and inside the app region.
    for (const page of pages) {
      expect(page % F051.pageSize).toBe(0);
      expect(page).toBeGreaterThanOrEqual(F051.firmwareStart);
      expect(page + F051.pageSize).toBeLessThanOrEqual(F051.eepromOffset);
      expect(page).toBeGreaterThanOrEqual(CODE_END - F051.pageSize);
    }
    // The page holding the name block is NOT blank, so it is not offered.
    expect(pages).not.toContain(F051.eepromOffset - F051.pageSize);
  });

  it('reports none when the region is fully programmed', async () => {
    const { client } = connect({ blankGap: false });
    const { pages } = await findBlankEscPages(client, 0);
    expect(pages).toEqual([]);
  });

  it('writes nothing', async () => {
    const { client, fc } = connect();
    await findBlankEscPages(client, 0);
    expect(fc.erasedPages).toHaveLength(0);
    expect(fc.commands).not.toContain(0x3b); // DeviceWrite
  });
});

describe('probeEscWrite', () => {
  it('writes a page, verifies it, and puts it back blank', async () => {
    const { client, memory } = connect();
    // Compare what a READ would return, not the mock's map entries: an erase
    // deletes keys, and a missing key reads back as 0xFF just like a stored one.
    const read = (at: number): number => memory.get(at) ?? 0xff;
    const before = new Map([...memory.keys()].map((at) => [at, read(at)]));
    const result = await probeEscWrite({ client, escIndex: 0 });
    expect(result.wroteAndVerified).toBe(true);
    expect(result.restoredBlank).toBe(true);
    // The whole flash reads exactly as it was found — that is the point.
    for (const [address, value] of before) {
      expect(read(address), `0x${address.toString(16)}`).toBe(value);
    }
  });

  it('leaves the settings page and the name block alone', async () => {
    const { client, memory } = connect();
    await probeEscWrite({ client, escIndex: 0 });
    for (let i = 0; i < AM32_LAYOUT_SIZE; i++) {
      expect(memory.get(F051.eepromOffset + i)).toBe((i * 3 + 7) & 0xff);
    }
    for (let i = 0; i < 32; i++) expect(memory.get(F051.eepromOffset - 32 + i)).toBe(0x41);
  });

  it('never erases below the application start', async () => {
    const { client, fc } = connect();
    await probeEscWrite({ client, escIndex: 0 });
    for (const page of fc.erasedPages) expect(page).toBeGreaterThanOrEqual(F051.firmwareStart);
  });

  it('refuses a page that has something in it', async () => {
    const { client, fc } = connect();
    await expect(
      probeEscWrite({ client, escIndex: 0, pageAddress: F051.firmwareStart }),
    ).rejects.toBeInstanceOf(Am32ProbeError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses the settings page outright', async () => {
    const { client, fc } = connect();
    await expect(
      probeEscWrite({ client, escIndex: 0, pageAddress: F051.eepromOffset }),
    ).rejects.toThrow(/not a blank page/);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses when the ESC has no blank page at all', async () => {
    const { client, fc } = connect({ blankGap: false });
    await expect(probeEscWrite({ client, escIndex: 0 })).rejects.toThrow(/nothing safe to test/);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('picks the page closest to the settings page', async () => {
    // Deliberate: if the page size were wrong, the overrun shows up here
    // first — on a page that holds nothing.
    const { client } = connect();
    const { pages } = await findBlankEscPages(client, 0);
    const result = await probeEscWrite({ client, escIndex: 0 });
    expect(result.pageAddress).toBe(pages.at(-1));
  });

  it('reports a write that does not read back rather than claiming success', async () => {
    const { client, fc } = connect();
    // An ESC that ACKs every write but does not hold what it was given. The
    // corrupted byte is in an EARLIER block, so nothing overwrites it again
    // and only the read-back can catch it.
    let writes = 0;
    fc.onWriteAddress = (address) => {
      if (++writes === 4) fc.flash.get(0)!.set(address - 700, 0x00);
    };
    const result = await probeEscWrite({ client, escIndex: 0 });
    expect(result.wroteAndVerified).toBe(false);
  });
});
