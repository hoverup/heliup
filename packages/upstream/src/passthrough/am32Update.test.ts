// SPDX-License-Identifier: GPL-3.0-only

/**
 * The sequencing that makes an ESC update safe on an operator's only
 * helicopter. The single property behind almost every test here: **every way
 * this can refuse, it refuses before the first page erase.**
 */

import { describe, expect, it, vi } from 'vitest';
import { FOURWAY_CMD, FourWayClient, MockSerialTransport, type BatteryState } from '@heliup/core';
import { MockFourWayDevice } from './mockDevices.js';
import { AM32_LAYOUT_SIZE, AM32_MCU_VARIANTS } from './am32.js';
import { Am32PlanError } from './am32Plan.js';
import {
  Am32BackupError,
  Am32BatteryError,
  Am32ImageAddressError,
  Am32NotConfirmedError,
  Am32SettingsEditError,
  MCU_FLASH_BASE,
  updateEscFirmware,
  type Am32Backup,
} from './am32Update.js';

const F051 = AM32_MCU_VARIANTS[0x1f06]!;

const healthy: BatteryState = { cellCount: 6, capacity: 5000, voltage: 24.6, drawn: 0, amps: 0 };
const flat: BatteryState = { cellCount: 6, capacity: 5000, voltage: 20.4, drawn: 0, amps: 0 };

const connect = () => {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 31 });
  const fc = new MockFourWayDevice(device);
  const client = new FourWayClient(host, { timeoutMs: 500 });
  client.attach();
  // Give the ESC a plausible application region so the backup is not all 0xFF.
  const memory = fc.flash.get(0)!;
  for (let at = F051.firmwareStart; at < F051.eepromOffset; at++) {
    memory.set(at, (at * 7) & 0xff);
  }
  for (let i = 0; i < AM32_LAYOUT_SIZE; i++) memory.set(F051.eepromOffset + i, (i * 3 + 7) & 0xff);
  return { client, fc };
};

const image = (bytes = 8192): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, index) => (index * 11) & 0xff);

const base = () => ({
  battery: healthy,
  saveBackup: vi.fn<(backup: Am32Backup) => Promise<void>>(async () => undefined),
  confirm: vi.fn<(lines: readonly string[]) => Promise<boolean>>(async () => true),
});

describe('updateEscFirmware refuses before touching the ESC', () => {
  it('refuses a flat pack', async () => {
    const { client, fc } = connect();
    const opts = base();
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...opts, battery: flat }),
    ).rejects.toBeInstanceOf(Am32BatteryError);
    expect(fc.erasedPages).toHaveLength(0);
    // Refused before it even read the ESC back, let alone erased it.
    expect(opts.saveBackup).not.toHaveBeenCalled();
  });

  it('refuses when no battery reading reached the gate', async () => {
    const { client, fc } = connect();
    const { battery: _ignored, ...opts } = base();
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...opts }),
    ).rejects.toThrow(/did not answer MSP_BATTERY_STATE/);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('does not tell the operator to rescan, because a rescan cannot help', async () => {
    // The caller reads the pack as it enters passthrough, so reaching the
    // refusal means the FC would not answer right then — a rescan asks the
    // same command of the same FC. The old wording ("connect a flight pack and
    // rescan") sent bench sessions round that loop.
    const { client } = connect();
    const { battery: _ignored, ...opts } = base();
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...opts }),
    ).rejects.toThrow(/^(?!.*rescan)/is);
  });

  it('gives a flat pack no way past, even with the unmeasured override wired up', async () => {
    // The override is for not knowing, never for knowing the answer is no.
    const { client, fc } = connect();
    const confirmUnmeasuredPack = vi.fn<(reason: string) => Promise<boolean>>(async () => true);
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        ...base(),
        battery: flat,
        confirmUnmeasuredPack,
      }),
    ).rejects.toBeInstanceOf(Am32BatteryError);
    expect(confirmUnmeasuredPack).not.toHaveBeenCalled();
    expect(fc.erasedPages).toHaveLength(0);
  });
});

describe('an FC that cannot measure the pack', () => {
  // A zero cell count is rotorflight-firmware saying BATTERY_NOT_PRESENT
  // (sensors/battery.c sets batteryCellCount = 0 alongside it). On a helicopter
  // whose vbat sensing does not work, that answer never changes — so refusing
  // outright would make ESC updates permanently impossible rather than safe.
  const unmeasured: BatteryState = {
    cellCount: 0,
    capacity: 0,
    voltage: 0,
    drawn: 0,
    amps: 0,
  };

  it('refuses when nothing is there to take the decision', async () => {
    const { client, fc } = connect();
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...base(), battery: unmeasured }),
    ).rejects.toBeInstanceOf(Am32BatteryError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses when the operator says no', async () => {
    const { client, fc } = connect();
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        ...base(),
        battery: unmeasured,
        confirmUnmeasuredPack: async () => false,
      }),
    ).rejects.toBeInstanceOf(Am32BatteryError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('proceeds on an explicit yes, and says the pack was never measured', async () => {
    const { client } = connect();
    const notes: string[] = [];
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      ...base(),
      battery: unmeasured,
      confirmUnmeasuredPack: async () => true,
      onLog: (line) => notes.push(line),
    });
    expect(result.verified).toBe(true);
    expect(notes.join('\n')).toMatch(/ATTESTED BY THE OPERATOR/);
  });

  it('tells the operator what the FC actually said, not "unknown"', async () => {
    const { client } = connect();
    let seen = '';
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        ...base(),
        battery: unmeasured,
        confirmUnmeasuredPack: async (reason) => {
          seen = reason;
          return false;
        },
      }),
    ).rejects.toThrow();
    // WHAT THE FC SAID, and the reading it said it with. What went is the
    // diagnosis that followed ("this aircraft's voltage sensing is not working
    // and heliup will never be able to check it") — true, and the doctor
    // screen's to make, not this dialog's: here the operator is deciding
    // whether to vouch for a battery, and a paragraph is what stops that being
    // read.
    expect(seen).toMatch(/no battery present/);
    expect(seen).toMatch(/0\.00V/);
    expect(seen).toMatch(/cannot measure your pack/);
  });
});

describe('updateEscFirmware refuses before touching the ESC (continued)', () => {
  it('refuses an oversized image', async () => {
    const { client, fc } = connect();
    const tooBig = F051.eepromOffset - F051.firmwareStart + 1;
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(tooBig), ...base() }),
    ).rejects.toBeInstanceOf(Am32PlanError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses when the backup cannot be stored', async () => {
    const { client, fc } = connect();
    const opts = base();
    opts.saveBackup = vi.fn<(backup: Am32Backup) => Promise<void>>(async () => {
      throw new Error('quota exceeded');
    });
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...opts }),
    ).rejects.toBeInstanceOf(Am32BackupError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses when the operator does not confirm', async () => {
    const { client, fc } = connect();
    const opts = base();
    opts.confirm = vi.fn<(lines: readonly string[]) => Promise<boolean>>(async () => false);
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...opts }),
    ).rejects.toBeInstanceOf(Am32NotConfirmedError);
    // The backup was taken, the plan was shown, and still nothing was erased.
    expect(opts.saveBackup).toHaveBeenCalledOnce();
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses an ESC whose application region reads back blank', async () => {
    const [host, device] = MockSerialTransport.pair();
    const fc = new MockFourWayDevice(device);
    const client = new FourWayClient(host, { timeoutMs: 500 });
    client.attach();
    // Nothing seeded: the region reads 0xFF. Flashing over an ESC in an
    // unexplained state is not something to do without looking first.
    await expect(
      updateEscFirmware({ client, escIndex: 0, image: image(), ...base() }),
    ).rejects.toThrow(/entirely erased/);
    expect(fc.erasedPages).toHaveLength(0);
  });
});

describe('updateEscFirmware takes a restore point first', () => {
  it('backs up the whole application region, byte for byte', async () => {
    const { client, fc } = connect();
    const opts = base();
    const memory = fc.flash.get(0)!;
    const expected = Uint8Array.from(
      { length: F051.eepromOffset - F051.firmwareStart },
      (_, i) => memory.get(F051.firmwareStart + i) ?? 0xff,
    );
    await updateEscFirmware({ client, escIndex: 0, image: image(), ...opts });
    const backup = opts.saveBackup.mock.calls[0]![0]!;
    expect(backup.startAddress).toBe(F051.firmwareStart);
    expect([...backup.application]).toEqual([...expected]);
    // The WHOLE page, not `AM32_LAYOUT_SIZE`. This asserted the settings block
    // until the settings restore was written, and that is a backup that CANNOT
    // BE RESTORED: a write at the page-aligned `eepromOffset` erases all 1024,
    // so putting back only the settings block would leave the rest of the page
    // 0xFF — and every byte anything parses would still verify.
    expect(backup.settings).toHaveLength(F051.pageSize);
    expect(backup.mcu).toBe('STM32F051');
  });

  it('stores the backup before the first erase, not after', async () => {
    const { client, fc } = connect();
    const opts = base();
    let erasedWhenSaved = -1;
    opts.saveBackup = vi.fn<(backup: Am32Backup) => Promise<void>>(async () => {
      erasedWhenSaved = fc.erasedPages.length;
    });
    await updateEscFirmware({ client, escIndex: 0, image: image(), ...opts });
    expect(erasedWhenSaved).toBe(0);
    expect(fc.erasedPages.length).toBeGreaterThan(0);
  });

  it('shows the plan before the first erase too', async () => {
    const { client, fc } = connect();
    const opts = base();
    let erasedWhenAsked = -1;
    opts.confirm = vi.fn<(lines: readonly string[]) => Promise<boolean>>(async (lines) => {
      erasedWhenAsked = fc.erasedPages.length;
      // What the operator is agreeing to has to name the protected regions.
      expect(lines.join('\n')).toContain('NOT touched');
      return true;
    });
    await updateEscFirmware({ client, escIndex: 0, image: image(), ...opts });
    expect(erasedWhenAsked).toBe(0);
  });
});

describe('updateEscFirmware reports what it proved', () => {
  it('verifies the written image and the surviving settings', async () => {
    const { client } = connect();
    const payload = image();
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: payload,
      ...base(),
    });
    expect(result.verified).toBe(true);
    expect(result.settingsIntact).toBe(true);
    expect(result.plan.erasePages[0]).toBe(F051.firmwareStart);
  });

  it('says the verify failed rather than reporting success', async () => {
    const { client, fc } = connect();
    const payload = image();
    // An ESC that took the writes but holds something else afterwards.
    const memory = fc.flash.get(0)!;
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: payload,
      ...base(),
      // Corrupt one byte after the writes land.
      onProgress: ({ bytesWritten, totalBytes }) => {
        if (bytesWritten === totalBytes) memory.set(F051.firmwareStart + 4, 0x00);
      },
    });
    expect(result.verified).toBe(false);
  });

  it('leaves the backup usable as a restore image after a bad flash', async () => {
    const { client, fc } = connect();
    const opts = base();
    const payload = image();
    await updateEscFirmware({ client, escIndex: 0, image: payload, ...opts });
    const backup = opts.saveBackup.mock.calls[0]![0]!;

    // Put the original back: exactly the recovery an operator with one heli
    // needs, and the reason the backup is taken before anything is erased.
    // The first update restarted the ESC, so this is the operator's
    // power cycle — a second update cannot reach a bootloader that has exited.
    expect(fc.booted).toBe(true);
    fc.powerCycle();
    fc.erasedPages.length = 0;
    const restored = await updateEscFirmware({
      client,
      escIndex: 0,
      image: backup.application,
      ...base(),
    });
    expect(restored.verified).toBe(true);
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < backup.application.length; i += 512) {
      expect(memory.get(F051.firmwareStart + i)).toBe(backup.application[i]);
    }
  });
});

describe('updateEscFirmware checks where the image says it belongs', () => {
  it('accepts an image that starts at the application start', async () => {
    const { client } = connect();
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      imageStartAddress: MCU_FLASH_BASE + F051.firmwareStart,
      ...base(),
    });
    expect(result.verified).toBe(true);
  });

  it('refuses a full-flash image, which no later check would catch', async () => {
    // An AM32 release hex starts at 0x08001000. A full-flash dump starts at
    // 0x08000000 and is otherwise indistinguishable — written at the
    // application start it would put bootloader bytes there, and the flash
    // would verify perfectly against an image that is the wrong thing.
    const { client, fc } = connect();
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        imageStartAddress: MCU_FLASH_BASE,
        ...base(),
      }),
    ).rejects.toBeInstanceOf(Am32ImageAddressError);
    expect(fc.erasedPages).toHaveLength(0);
  });

  it('refuses an image built for a different application start', async () => {
    // The NXP part starts at 0x4000. That hex on an F051 lands 0x3000 out.
    const { client, fc } = connect();
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        imageStartAddress: MCU_FLASH_BASE + 0x4000,
        ...base(),
      }),
    ).rejects.toThrow(/starts at 0x8004000/);
    expect(fc.erasedPages).toHaveLength(0);
  });
});

describe('updateEscFirmware sets the settings that go with the image', () => {
  /** A layout-3 page (what AM32 2.20 leaves), brake_on_zero_throttle 0. */
  const layout3 = (fc: MockFourWayDevice): void => {
    const memory = fc.flash.get(0)!;
    for (let i = 0; i < F051.pageSize; i++) memory.set(F051.eepromOffset + i, i < AM32_LAYOUT_SIZE ? 0 : 0xff);
    memory.set(F051.eepromOffset + 0, 0x01);
    memory.set(F051.eepromOffset + 1, 3); // layout revision
    memory.set(F051.eepromOffset + 3, 2);
    memory.set(F051.eepromOffset + 4, 20); // 2.20
    memory.set(F051.eepromOffset + 0x14, 1); // complementary PWM
    memory.set(F051.eepromOffset + 0x1a, 12); // motor KV byte, must survive
  };
  const page = (fc: MockFourWayDevice): number[] =>
    Array.from({ length: F051.pageSize }, (_, i) => fc.flash.get(0)!.get(F051.eepromOffset + i) ?? 0xff);

  it('changes only the named byte, after the image verifies, and proves it', async () => {
    const { client, fc } = connect();
    layout3(fc);
    const before = page(fc);
    const options = base();
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      ...options,
      settingsEdits: [{ field: 'BRAKE_ON_ZERO_THROTTLE', value: 1 }],
      settingsEditsReason: 'main motor coasts at motor-off',
    });
    expect(result.verified).toBe(true);
    expect(result.settingsIntact).toBe(true);
    expect(result.settingsEdits).toEqual({
      changes: [{ field: 'BRAKE_ON_ZERO_THROTTLE', offset: 0x0d, from: 0, to: 1 }],
      verified: true,
    });
    const after = page(fc);
    expect(after[0x0d]).toBe(1);
    // Every other byte of the page is what the backup held.
    expect(after.filter((b, i) => i !== 0x0d && b !== before[i])).toEqual([]);
    // The operator saw it before anything was erased.
    const shown = options.confirm.mock.calls[0]![0].join('\n');
    expect(shown).toContain('BRAKE_ON_ZERO_THROTTLE at 0x0d: 0 -> 1');
    expect(shown).toContain('why: main motor coasts at motor-off');
  });

  it('writes nothing to the page when the byte already holds the value', async () => {
    const { client, fc } = connect();
    layout3(fc);
    fc.flash.get(0)!.set(F051.eepromOffset + 0x0d, 1);
    const before = page(fc);
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      ...base(),
      settingsEdits: [{ field: 'BRAKE_ON_ZERO_THROTTLE', value: 1 }],
    });
    expect(result.settingsEdits).toEqual({ changes: [], verified: true });
    expect(page(fc)).toEqual(before);
  });

  it('does not claim to set a value the first boot would throw away (page older than layout 3)', async () => {
    const { client, fc } = connect();
    layout3(fc);
    fc.flash.get(0)!.set(F051.eepromOffset + 1, 1); // a factory 2.16-era page
    const before = page(fc);
    const options = base();
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      ...options,
      settingsEdits: [{ field: 'BRAKE_ON_ZERO_THROTTLE', value: 1 }],
    });
    expect(result.verified).toBe(true);
    expect(result.settingsEdits?.changes).toEqual([]);
    expect(result.settingsEdits?.skipped).toMatch(/layout 1/);
    expect(page(fc)).toEqual(before);
    expect(options.confirm.mock.calls[0]![0].join('\n')).toContain('NOT SET');
  });

  it('refuses an unknown field before the backup and before any erase', async () => {
    const { client, fc } = connect();
    layout3(fc);
    const options = base();
    await expect(
      updateEscFirmware({
        client,
        escIndex: 0,
        image: image(),
        ...options,
        settingsEdits: [{ field: 'BRAKE_HARDER', value: 1 }],
      }),
    ).rejects.toBeInstanceOf(Am32SettingsEditError);
    expect(options.saveBackup).not.toHaveBeenCalled();
    expect(fc.commands).not.toContain(FOURWAY_CMD.DeviceWrite);
  });

  it('leaves the settings page alone when the image did not verify', async () => {
    const { client, fc } = connect();
    layout3(fc);
    // Corrupt every write to the application region, as a bad link would.
    const original = fc.flash.get(0)!;
    const before = page(fc);
    const realSet = original.set.bind(original);
    original.set = (key: number, value: number) =>
      realSet(key, key >= F051.firmwareStart && key < F051.firmwareStart + 16 ? value ^ 0xff : value);
    const result = await updateEscFirmware({
      client,
      escIndex: 0,
      image: image(),
      ...base(),
      settingsEdits: [{ field: 'BRAKE_ON_ZERO_THROTTLE', value: 1 }],
    });
    expect(result.verified).toBe(false);
    expect(result.settingsEdits?.verified).toBe(false);
    expect(result.settingsEdits?.skipped).toMatch(/did not verify/);
    expect(page(fc)).toEqual(before);
  });
});
