// SPDX-License-Identifier: GPL-3.0-only

/**
 * Writing an ESC's settings page back.
 *
 * This is the only write heliup performs that changes how a MOTOR BEHAVES
 * rather than what code runs, and a silently wrong motor direction or timing
 * on a heli's tail is a crash. So most of what follows is refusals, and the
 * one that matters most is the short page: `AM32_LAYOUT_SIZE` is 192 bytes and
 * the page is 1024 (8192 on the NXP part), and a write landing on the
 * page-aligned `eepromOffset` erases ALL of it. Writing a 192-byte backup back
 * would erase a page and rewrite a fraction of it, and every byte of the
 * settings block would still read correct afterwards — the damage is entirely
 * in the part nobody checks.
 */

import { describe, expect, it } from 'vitest';
import { FourWayClient, MockSerialTransport } from '@heliup/core';
import { MockFourWayDevice } from './mockDevices.js';
import { AM32_LAYOUT_SIZE, AM32_MCU_VARIANTS, type Am32DeviceInfo } from './am32.js';
import {
  Am32SettingsError,
  checkAm32SettingsPage,
  readAm32SettingsPage,
  restoreAm32Settings,
} from './am32Settings.js';

const F051 = AM32_MCU_VARIANTS[0x1f06]!;
const NXP = AM32_MCU_VARIANTS[0x1506]!;

const device = (variant = F051): Am32DeviceInfo => ({
  signature: 0x1f06,
  bootloaderInput: 0,
  interfaceMode: 0,
  variant,
});

/** A page whose settings block looks like settings and whose tail is marked. */
function page(variant = F051): Uint8Array {
  const bytes = new Uint8Array(variant.pageSize).fill(0xff);
  for (let i = 0; i < AM32_LAYOUT_SIZE; i++) bytes[i] = (i * 3 + 7) & 0xff;
  // Something recognisable past the settings block, so a test can prove the
  // whole page round-tripped rather than only the part anything parses.
  bytes[AM32_LAYOUT_SIZE + 4] = 0xa5;
  bytes[variant.pageSize - 1] = 0x5a;
  return bytes;
}

function connect() {
  const [host, port] = MockSerialTransport.pair({ chunkSize: 31 });
  const fc = new MockFourWayDevice(port);
  const client = new FourWayClient(host, { timeoutMs: 500 });
  client.attach();
  return { client, fc };
}

describe('restoring a settings page', () => {
  it('writes the WHOLE page and proves it with an independent read', async () => {
    const { client, fc } = connect();
    await client.initFlash(0);
    const wanted = page();
    const result = await restoreAm32Settings({ client, device: device(), variant: F051, page: wanted });

    expect(result.bytesWritten).toBe(F051.pageSize);
    expect(result.verified).toBe(true);

    // Read it off the mock's own memory, not through the code that wrote it.
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < F051.pageSize; i++) {
      expect(memory.get(F051.eepromOffset + i)).toBe(wanted[i]);
    }
  });

  it('rewrites the bytes the implicit erase cleared past the settings block', async () => {
    // The property the whole page-sized design exists for. The erase is
    // triggered by the first write landing on `eepromOffset`, and everything
    // above `AM32_LAYOUT_SIZE` survives only because later blocks put it back.
    const { client, fc } = connect();
    await client.initFlash(0);
    const wanted = page();
    await restoreAm32Settings({ client, device: device(), variant: F051, page: wanted });
    const memory = fc.flash.get(0)!;
    expect(memory.get(F051.eepromOffset + AM32_LAYOUT_SIZE + 4)).toBe(0xa5);
    expect(memory.get(F051.eepromOffset + F051.pageSize - 1)).toBe(0x5a);
  });

  it('REFUSES a settings-block-sized backup rather than erasing a page for it', async () => {
    // The bug this module is shaped to prevent. heliup's own ESC backup stored
    // exactly this many bytes, so the obvious restore — write what you saved —
    // would have erased 1024 bytes and rewritten 192, and the settings block
    // would have verified perfectly afterwards.
    const { client } = connect();
    await client.initFlash(0);
    const short = page().subarray(0, AM32_LAYOUT_SIZE);
    await expect(
      restoreAm32Settings({ client, device: device(), variant: F051, page: short }),
    ).rejects.toThrow(Am32SettingsError);
  });

  it('refuses a page from a different MCU', async () => {
    // An NXP part's page is 8 KiB where an STM32F051's is 1 KiB, and the
    // settings live at a different address entirely. Writing one to the other
    // is writing motor timing to an address that means something else.
    const { client } = connect();
    await client.initFlash(0);
    await expect(
      restoreAm32Settings({ client, device: device(NXP), variant: F051, page: page() }),
    ).rejects.toThrow(/settings offsets differ per MCU/);
  });

  it('refuses a blank page — that is an ESC with no settings, not settings', async () => {
    const { client } = connect();
    await client.initFlash(0);
    const blank = new Uint8Array(F051.pageSize).fill(0xff);
    await expect(
      restoreAm32Settings({ client, device: device(), variant: F051, page: blank }),
    ).rejects.toThrow(/blank page/);
  });

  it('writes nothing at all when it refuses', async () => {
    // Every refusal must land before the first write, because the first write
    // is the erase. A half-restored settings page is worse than none.
    const { client, fc } = connect();
    await client.initFlash(0);
    const memory = fc.flash.get(0)!;
    memory.set(F051.eepromOffset, 0x42);
    await expect(
      restoreAm32Settings({
        client,
        device: device(),
        variant: F051,
        page: page().subarray(0, AM32_LAYOUT_SIZE),
      }),
    ).rejects.toThrow(Am32SettingsError);
    expect(memory.get(F051.eepromOffset)).toBe(0x42);
  });

  it('does not reset the ESC, so a caller can still talk to it', async () => {
    // heliup shipped reset-before-verify once and reported a correct flash as
    // a failure: the reset is what makes an ESC LEAVE its bootloader, and
    // anything after it that opens with DeviceInitFlash fails.
    const { client, fc } = connect();
    await client.initFlash(0);
    await restoreAm32Settings({ client, device: device(), variant: F051, page: page() });
    // Still in the bootloader: another command succeeds.
    await expect(client.initFlash(0)).resolves.toBeDefined();
    expect(fc.resets).toBe(0);
  });
});

describe('checkAm32SettingsPage', () => {
  it('passes a full, written page', () => {
    expect(checkAm32SettingsPage(page(), F051)).toBeUndefined();
  });

  it('names both sizes so the operator can see the mismatch', () => {
    const said = checkAm32SettingsPage(page().subarray(0, AM32_LAYOUT_SIZE), F051);
    // 192, from AM32's own `Inc/eeprom.h` union `uint8_t buffer[192]` — this
    // said 184 (the AM32 configurator's LAYOUT_SIZE), which stops at the start
    // of `can.reserved[8]`.
    expect(said).toContain('192');
    expect(said).toContain('1024');
  });

  it('is usable without a link, so a backup list can mark what cannot be restored', () => {
    // The reason this is exported separately: the app must be able to disable
    // a Restore button without opening a connection to an ESC to find out.
    expect(checkAm32SettingsPage(new Uint8Array(F051.pageSize).fill(0xff), F051)).toMatch(
      /blank page/,
    );
  });
});

describe('readAm32SettingsPage', () => {
  it('reads a whole page, not a settings block', async () => {
    const { client, fc } = connect();
    await client.initFlash(0);
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < F051.pageSize; i++) memory.set(F051.eepromOffset + i, (i * 11) & 0xff);
    const read = await readAm32SettingsPage(client, F051);
    expect(read).toHaveLength(F051.pageSize);
    expect(read[F051.pageSize - 1]).toBe(((F051.pageSize - 1) * 11) & 0xff);
  });
});
