// SPDX-License-Identifier: GPL-3.0-only

/**
 * What must be true of an ESC flash when the operator owns exactly one
 * helicopter and there is no spare ESC to rehearse on.
 *
 * These are not "does it work" tests — `passthrough.test.ts` covers that.
 * They assert the things whose failure is expensive: that the bootloader is
 * never in the erase set, that the settings page survives, and that a flash
 * interrupted part-way leaves an ESC that can still be talked to and
 * re-flashed rather than one that needs a solder station.
 */

import { describe, expect, it } from 'vitest';
import { FOURWAY_CMD, FourWayClient, MockSerialTransport } from '@heliup/core';
import { MockFourWayDevice } from './mockDevices.js';
import {
  AM32_LAYOUT_SIZE,
  AM32_MCU_VARIANTS,
  AM32_WRITE_BLOCK,
  flashAm32,
  verifyAm32,
} from './am32.js';
import { Am32PlanError } from './am32Plan.js';

const F051 = AM32_MCU_VARIANTS[0x1f06]!;

const connect = (options: { timeoutMs?: number } = {}) => {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 23 });
  const fc = new MockFourWayDevice(device);
  // Tests that deliberately drop a response pay this timeout per attempt, so
  // they pass a short one.
  const client = new FourWayClient(host, { timeoutMs: options.timeoutMs ?? 500 });
  client.attach();
  return { client, fc };
};

/** Put recognisable settings on the ESC so their loss would be obvious. */
function seedSettings(fc: MockFourWayDevice): Uint8Array {
  const memory = fc.flash.get(0)!;
  const settings = Uint8Array.from({ length: AM32_LAYOUT_SIZE }, (_, i) => (i * 3 + 7) & 0xff);
  for (let i = 0; i < settings.length; i++) memory.set(F051.eepromOffset + i, settings[i]!);
  return settings;
}

const image = (bytes: number): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, index) => (index * 11) & 0xff);

describe('an ESC flash never touches the bootloader', () => {
  it('erases nothing below the application start', async () => {
    const { client, fc } = connect();
    await flashAm32(client, 0, image(4096));
    expect(fc.erasedPages.length).toBeGreaterThan(0);
    expect(Math.min(...fc.erasedPages)).toBeGreaterThanOrEqual(F051.firmwareStart);
  });

  it('leaves bootloader bytes readable after a flash', async () => {
    const { client, fc } = connect();
    const memory = fc.flash.get(0)!;
    // Something recognisable in the bootloader region.
    for (let at = 0; at < F051.firmwareStart; at += 64) memory.set(at, 0x5a);
    await flashAm32(client, 0, image(8192));
    for (let at = 0; at < F051.firmwareStart; at += 64) {
      expect(memory.get(at), `bootloader byte 0x${at.toString(16)}`).toBe(0x5a);
    }
  });
});

describe('an ESC flash never touches the settings page', () => {
  it('reads the settings back unchanged and says so', async () => {
    const { client, fc } = connect();
    const seeded = seedSettings(fc);
    const result = await flashAm32(client, 0, image(8192), { skipReset: true });
    expect(result.settingsIntact).toBe(true);
    expect([...result.settingsBefore]).toEqual([...seeded]);
    expect([...(result.settingsAfter ?? [])]).toEqual([...seeded]);
  });

  it('survives the largest image that fits, which clears the byte below', async () => {
    // The real margin: the official AM32 image fills the application region
    // and its final page erase ends one byte below the settings page.
    const { client, fc } = connect();
    const seeded = seedSettings(fc);
    const full = F051.eepromOffset - F051.firmwareStart;
    const result = await flashAm32(client, 0, image(full), { skipReset: true });
    expect(result.plan.eraseEnd).toBe(F051.eepromOffset - 1);
    expect(result.settingsIntact).toBe(true);
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < seeded.length; i++) {
      expect(memory.get(F051.eepromOffset + i), `settings byte ${i}`).toBe(seeded[i]);
    }
  });

  it('refuses an oversized image without erasing anything at all', async () => {
    const { client, fc } = connect();
    seedSettings(fc);
    const tooBig = F051.eepromOffset - F051.firmwareStart + 1;
    await expect(flashAm32(client, 0, image(tooBig))).rejects.toBeInstanceOf(Am32PlanError);
    // The refusal has to come before the first page erase — an ESC half-erased
    // by a request that was never going to be allowed is the worst outcome.
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('reports a damaged settings page rather than claiming success', async () => {
    const { client, fc } = connect();
    seedSettings(fc);
    const memory = fc.flash.get(0)!;
    let erases = 0;
    const original = fc.onPageErase;
    // Simulate an ESC whose erase overruns into the settings page.
    fc.onPageErase = (address) => {
      original?.(address);
      if (++erases === 1) memory.set(F051.eepromOffset, 0xff);
    };
    const result = await flashAm32(client, 0, image(4096));
    expect(result.settingsIntact).toBe(false);
  });
});

describe('a flaky link does not become a half-written ESC', () => {
  // The link to an ESC is bit-banged over the signal wire and drops frames in
  // normal operation — the bootloader handshake is retried ten times upstream
  // for exactly this reason. A full image is over a hundred writes, so
  // "one dropped frame aborts the sweep" is not a rare case, it is the
  // expected one; and an aborted sweep is the worst thing this code can do.
  it('absorbs a transient write failure and finishes', async () => {
    const { client, fc } = connect();
    seedSettings(fc);
    const payload = image(4096);
    let writes = 0;
    fc.failWrite = () => ++writes === 5;
    const result = await flashAm32(client, 0, payload, { skipReset: true });
    expect(result.settingsIntact).toBe(true);
    expect(await verifyAm32(client, 0, payload)).toBe(true);
  });

  it('absorbs a lost ACK for a write that already landed', async () => {
    // The case that makes retrying a correctness question and not a
    // convenience: the ESC did the work, the answer never arrived, and the
    // host reissues a command whose effect is already in flash. It has to be
    // idempotent, and the proof is that the image still verifies.
    const { client, fc } = connect({ timeoutMs: 60 });
    seedSettings(fc);
    const payload = image(4096);
    let writes = 0;
    fc.dropResponse = (command) => command === FOURWAY_CMD.DeviceWrite && ++writes === 3;
    const result = await flashAm32(client, 0, payload, { skipReset: true });
    expect(result.settingsIntact).toBe(true);
    expect(await verifyAm32(client, 0, payload)).toBe(true);
  });

  it('still gives up when the link is genuinely gone', async () => {
    // Retrying must not turn "the ESC is not answering" into an endless loop.
    const { client, fc } = connect();
    seedSettings(fc);
    const payload = image(4096);
    let writes = 0;
    fc.failWrite = () => ++writes >= 5;
    await expect(flashAm32(client, 0, payload)).rejects.toThrow();

    // The bootloader is intact, so the ESC still answers — which is the whole
    // reason a failed application write is not a solder-station event.
    fc.failWrite = () => false;
    const retry = await flashAm32(client, 0, payload, { skipReset: true });
    expect(retry.settingsIntact).toBe(true);
    expect(await verifyAm32(client, 0, payload)).toBe(true);
  });

  it('does not call a written and verified image a failure because the restart was lost', async () => {
    // By the time the reset is sent, the image is in flash and read back. A
    // throw here would report a good flash as a bad one and send the operator
    // round again for nothing.
    const { client, fc } = connect({ timeoutMs: 60 });
    seedSettings(fc);
    const payload = image(4096);
    fc.dropResponse = (command) => command === FOURWAY_CMD.DeviceReset;
    const notes: string[] = [];
    const result = await flashAm32(client, 0, payload, {
      onLog: (line) => notes.push(line),
    });
    expect(result.reset).toBe(false);
    expect(result.settingsIntact).toBe(true);
    expect(notes.join('\n')).toMatch(/power-cycle/i);
    // The ESC still restarted — it was the ANSWER that was lost, not the
    // command. So nothing can talk to its bootloader now, which is exactly
    // why the verify has to happen before the reset and not after.
    expect(fc.booted).toBe(true);
  });
});

describe('an interrupted flash leaves a recoverable ESC', () => {

  it('still has its settings after a failed attempt', async () => {
    const { client, fc } = connect();
    const seeded = seedSettings(fc);
    fc.failWrite = () => true;
    await expect(flashAm32(client, 0, image(4096))).rejects.toThrow();
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < seeded.length; i++) {
      expect(memory.get(F051.eepromOffset + i)).toBe(seeded[i]);
    }
  });
});

describe('a same-version reflash', () => {
  it('is a no-op in effect but exercises the whole write path', async () => {
    // The rehearsal available to an operator with one aircraft: write back
    // exactly what is already on the ESC. heliup has already proven its
    // read-back matches the official artifact byte for byte, so there is no
    // version change to unwind if it goes wrong — a retry just completes it.
    const { client, fc } = connect();
    seedSettings(fc);
    const payload = image(8192);
    await flashAm32(client, 0, payload, { skipReset: true });
    const before = new Map(fc.flash.get(0)!);

    const result = await flashAm32(client, 0, payload, { skipReset: true });
    expect(result.settingsIntact).toBe(true);
    expect(await verifyAm32(client, 0, payload)).toBe(true);
    const after = fc.flash.get(0)!;
    for (const [address, value] of before) {
      expect(after.get(address), `0x${address.toString(16)}`).toBe(value);
    }
  });
});

describe('the write order is what makes the implicit erase safe', () => {
  // CMD_ERASE_FLASH is a no-op on ARM AM32 parts: the bootloader ACKs and
  // returns. The erase happens inside save_flash_nolib() when a write lands on
  // a page-aligned address. So the safety of a flash rests on writes ascending
  // and the block size dividing the page — otherwise a page erase partway
  // through would wipe bytes already written.
  it('writes strictly ascending, so each implicit erase clears untouched flash', async () => {
    const { client, fc } = connect();
    seedSettings(fc);
    const addresses: number[] = [];
    const original = fc.onWriteAddress;
    fc.onWriteAddress = (address) => {
      addresses.push(address);
      original?.(address);
    };
    await flashAm32(client, 0, image(8192));
    expect(addresses.length).toBeGreaterThan(1);
    for (let i = 1; i < addresses.length; i++) {
      expect(addresses[i]!, `write ${i}`).toBeGreaterThan(addresses[i - 1]!);
    }
  });

  it('sends no erase command at all', async () => {
    // Cost a real flash on 2026-08-04: an S2 Ultra BAD_ACKed the first
    // DevicePageErase and the update aborted. On an ARM AM32 part the command
    // erases nothing, so sending it could only ever fail or do nothing — and
    // every page in this flash still gets erased, by the writes themselves.
    const { client, fc } = connect();
    seedSettings(fc);
    const full = F051.eepromOffset - F051.firmwareStart;
    const result = await flashAm32(client, 0, image(full), { skipReset: true });
    expect(fc.commands).not.toContain(FOURWAY_CMD.DevicePageErase);
    // The predicted footprint and what the ESC actually erased must agree.
    expect(fc.erasedPages).toEqual(result.plan.erasePages);
    expect(await verifyAm32(client, 0, image(full))).toBe(true);
  });

  it('cannot verify after a reset, which is why the reset comes last', async () => {
    // The failure this pins cost a hardware run on 2026-08-04: a flawless
    // 108-block flash reported `4-way command 0x37 failed: D_GENERAL_ERROR`
    // because verifyAm32 opened with DeviceInitFlash on an ESC that flashAm32
    // had just restarted. The image was perfect; the order was not.
    const { client, fc } = connect();
    seedSettings(fc);
    const payload = image(4096);
    await flashAm32(client, 0, payload); // resets, as a standalone flash should
    expect(fc.booted).toBe(true);
    await expect(verifyAm32(client, 0, payload)).rejects.toThrow();
  });

  it('uses a block size that divides every page size heliup knows', () => {
    // If it did not, a page boundary could fall inside a block and the
    // implicit erase would land after bytes of that page were already placed.
    for (const variant of Object.values(AM32_MCU_VARIANTS)) {
      expect(variant.pageSize % AM32_WRITE_BLOCK, variant.name).toBe(0);
    }
  });

  it('starts every flash on a page boundary', () => {
    // save_flash_nolib only erases when (add % page_size) == 0. A start
    // address that is not page-aligned would write into a page that never got
    // erased, and the write would fail its own memcmp check.
    for (const variant of Object.values(AM32_MCU_VARIANTS)) {
      expect(variant.firmwareStart % variant.pageSize, variant.name).toBe(0);
      expect(variant.eepromOffset % variant.pageSize, variant.name).toBe(0);
    }
  });
});
