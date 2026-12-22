// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  FOURWAY_ACK,
  FOURWAY_CMD,
  FourWayClient,
  FourWayError,
  MSP_SET_PASSTHROUGH,
  MockFcDevice,
  MockSerialTransport,
  MspClient,
  PASSTHROUGH,
  PassthroughError,
  crc16Xmodem,
  encodeFourWayFrame,
  enterEsc4Way,
} from '@heliup/core';
import {
  AM32_LAYOUT_SIZE,
  AM32_MCU_VARIANTS,
  flashAm32,
  formatAm32Setting,
  parseAm32DeviceInfo,
  parseAm32Name,
  parseAm32Settings,
  parseAm32SettingsMap,
  readAm32Firmware,
  readAm32Info,
  resetAm32,
  verifyAm32,
  type Am32EepromSchema,
} from './am32.js';
import { EspLoader, SlipParser, espChecksum, slipEncode } from './esp.js';
import {
  ElrsBootloaderSequenceError,
  elrsBootloaderFrame,
  enterElrsBootloader,
} from './elrs.js';
import { MockCrsfDevice, MockEspDevice, MockFourWayDevice } from './mockDevices.js';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The mock ESC reports STM32F051. */
const F051 = AM32_MCU_VARIANTS[0x1f06]!;
const AM32_APP_ADDRESS = F051.firmwareStart;

describe('4-way framing', () => {
  it('round-trips CRC16-XMODEM over the whole frame', () => {
    const frame = encodeFourWayFrame(FOURWAY_CMD.DeviceInitFlash, 0, Uint8Array.of(0));
    expect(frame[0]).toBe(0x2f);
    expect(frame[1]).toBe(FOURWAY_CMD.DeviceInitFlash);
    const crc = (frame[frame.length - 2]! << 8) | frame[frame.length - 1]!;
    expect(crc16Xmodem(frame.subarray(0, frame.length - 2))).toBe(crc);
  });

  it('encodes a 256-byte payload with a zero length byte', () => {
    const frame = encodeFourWayFrame(FOURWAY_CMD.DeviceWrite, 0x1000, new Uint8Array(256).fill(7));
    expect(frame[4]).toBe(0);
    expect(frame.length).toBe(5 + 256 + 2);
  });
});

describe('FourWayClient against a mock FC + AM32 ESC', () => {
  const connect = (options?: { escCount?: number; version?: string; name?: string }) => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
    const fc = new MockFourWayDevice(device, options);
    const client = new FourWayClient(host, { timeoutMs: 500 });
    client.attach();
    return { client, fc };
  };

  it('handshakes and reports the interface identity', async () => {
    const { client, fc } = connect();
    await client.testAlive();
    expect(await client.interfaceName()).toBe('m4wFCIntf');
    // [200, 6] is 20006 packed HI/LO — 20.0.6, not "200.6".
    expect(await client.interfaceVersion()).toBe('20.0.6');
    expect(fc.commands).toContain(FOURWAY_CMD.InterfaceTestAlive);
  });

  it('reads AM32 identity: signature, then the name block, then the settings', async () => {
    const { client, fc } = connect({ version: '2.20', name: 'AM32_F051_16' });
    const info = await readAm32Info(client, 0);
    expect(info).toMatchObject({
      bootloaderMarker: true,
      bootloaderRevision: 8,
      eepromLayout: 2,
      mcu: 'STM32F051',
      name: 'AM32_F051_16',
      signature: 0x1f06,
      version: '2.20',
    });
    // The whole page comes back too — decoded for display, raw for backup.
    expect(info?.raw).toHaveLength(AM32_LAYOUT_SIZE);
    // Layout revision 2 here, so the revision-3 fields are absent rather than
    // reported as settings that were never written.
    expect(info?.settings?.MOTOR_POLES).toBeDefined();
    expect(info?.settings?.CURRENT_P).toBeUndefined();
    expect(fc.selectedEsc).toBe(0);
    // Two DeviceReads — the name block sits below the settings page — and no
    // DeviceReadEEprom, which is for the 8-bit parts, not AM32's ARM targets.
    expect(fc.commands.filter((c) => c === FOURWAY_CMD.DeviceRead)).toHaveLength(2);
    expect(fc.commands).not.toContain(FOURWAY_CMD.DeviceReadEEprom);
  });

  it('decodes the revision-3 settings when the page says revision 3', () => {
    const bytes = new Uint8Array(AM32_LAYOUT_SIZE);
    bytes.set([0x01, 3, 8, 2, 20], 0);
    bytes[0x09] = 42; // CURRENT_P, revision 3 only
    bytes[0x12] = 1; // BI_DIRECTION, always present
    const settings = parseAm32SettingsMap(bytes, 3);
    expect(settings.CURRENT_P).toBe(42);
    expect(settings.BI_DIRECTION).toBe(1);
    // On an older page those bytes mean something else entirely.
    expect(parseAm32SettingsMap(bytes, 2).CURRENT_P).toBeUndefined();
    expect(parseAm32SettingsMap(bytes, 2).BI_DIRECTION).toBe(1);
  });

  it('names brake-on-zero-throttle from revision 4 and demag compensation only from v2.22', () => {
    // A v2.20 page (revision 3): 0x0d/0x0e are reserved_eeprom_3, zeroed.
    const v220 = new Uint8Array(AM32_LAYOUT_SIZE);
    v220.set([0x01, 3, 1, 2, 20], 0);
    expect(parseAm32SettingsMap(v220, 3).BRAKE_ON_ZERO_THROTTLE).toBeUndefined();
    expect(parseAm32SettingsMap(v220, 3).DEMAG_COMP).toBeUndefined();

    // v2.21 bumped EEPROM_VERSION to 4 for brake_on_zero_throttle; 0x0e is
    // still reserved there, so it must not be reported as "demag off".
    const v221 = new Uint8Array(AM32_LAYOUT_SIZE);
    v221.set([0x01, 4, 1, 2, 21], 0);
    v221[0x0d] = 2;
    expect(parseAm32SettingsMap(v221, 4).BRAKE_ON_ZERO_THROTTLE).toBe(2);
    expect(parseAm32SettingsMap(v221, 4).DEMAG_COMP).toBeUndefined();

    // v2.22 added demag_comp INSIDE revision 4 — only the version tells.
    const v222 = new Uint8Array(AM32_LAYOUT_SIZE);
    v222.set([0x01, 4, 1, 2, 22], 0);
    v222[0x0e] = 3;
    expect(parseAm32SettingsMap(v222, 4).BRAKE_ON_ZERO_THROTTLE).toBe(0);
    expect(parseAm32SettingsMap(v222, 4).DEMAG_COMP).toBe(3);
    // A later major version still has it.
    v222[0x03] = 3;
    v222[0x04] = 0;
    expect(parseAm32SettingsMap(v222, 4).DEMAG_COMP).toBe(3);
  });

  it('does not read the old name string as the new settings (heli 3, factory 2.16 page)', () => {
    // Settings page captured off aircraft-f6bca03e ESC 0 before its 2.20 flash
    // (backup esc0-2026-12-19T06-16-03-193Z): layout revision 1, and the old
    // firmware name "GSK_3S_F421" still occupies 0x05..0x0f — 0x0d is '4',
    // 0x0e is '2'. None of the later fields exist on a page this old.
    const page = Uint8Array.from([
      0x01, 0x01, 0x01, 0x02, 0x10, 0x47, 0x53, 0x4b, 0x5f, 0x33, 0x53, 0x5f, 0x46, 0x34, 0x32, 0x31,
      0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x02, 0x18, 0x32, 0x0c, 0x18, 0x00, 0x01, 0x05, 0x01,
    ]);
    const settings = parseAm32SettingsMap(page, page[1] ?? 0);
    expect(settings.BRAKE_ON_ZERO_THROTTLE).toBeUndefined();
    expect(settings.DEMAG_COMP).toBeUndefined();
    expect(settings.CURRENT_P).toBeUndefined();
    expect(settings.MOTOR_POLES).toBe(24);
    expect(settings.MOTOR_KV).toBe(12); // 12 * 40 + 20 = 500 KV, the main motor
  });

  it('accepts a custom AM32 EEPROM schema for forward-compatible decoding and formatting', () => {
    const customSchema: Am32EepromSchema = {
      schemaVersion: 1,
      fields: [
        {
          name: 'FUTURE_SETTING',
          offset: 0x0f,
          size: 1,
          minLayoutRevision: 5,
          minFirmware: [2, 23],
          label: 'future setting',
          format: { kind: 'linear', scale: 5, offset: 10, unit: 'Hz' },
        },
        {
          name: 'UNKNOWN_FORMAT',
          offset: 0x10,
          size: 1,
        },
      ],
    };
    const page = new Uint8Array(AM32_LAYOUT_SIZE);
    page.set([0x01, 5, 1, 2, 23], 0);
    page[0x0f] = 4;
    page[0x10] = 9;
    expect(parseAm32SettingsMap(page, 4, customSchema).FUTURE_SETTING).toBeUndefined();
    expect(parseAm32SettingsMap(page, 5, customSchema)).toEqual({
      FUTURE_SETTING: 4,
      UNKNOWN_FORMAT: 9,
    });
    expect(formatAm32Setting('FUTURE_SETTING', 4, customSchema)).toEqual({
      label: 'future setting',
      value: '30 Hz',
    });
    expect(formatAm32Setting('UNKNOWN_FORMAT', 9, customSchema)).toEqual({
      label: 'UNKNOWN_FORMAT',
      value: '9',
    });
    expect(formatAm32Setting('NO_SUCH_FIELD', 7, customSchema)).toEqual({
      label: 'NO_SUCH_FIELD',
      value: '7',
    });
  });

  it('matches the historical LOW_CELL_VOLT_CUTOFF formatting across all byte values', () => {
    for (let raw = 0; raw <= 255; raw++) {
      expect(formatAm32Setting('LOW_CELL_VOLT_CUTOFF', raw).value).toBe(
        `${((raw + 250) / 100).toFixed(2)}V/cell`,
      );
    }
  });

  it('reads the application region back without erasing anything', async () => {
    const { client, fc } = connect();
    const { bytes, startAddress } = await readAm32Firmware(client, 0);
    // STM32F051: application 0x1000 up to the settings page at 0x7C00.
    expect(startAddress).toBe(0x1000);
    expect(bytes).toHaveLength(0x7c00 - 0x1000);
    expect(fc.commands).not.toContain(FOURWAY_CMD.DeviceWrite);
    expect(fc.commands).not.toContain(FOURWAY_CMD.DevicePageErase);
  });

  it('retries the bootloader handshake instead of calling one failure absent', async () => {
    const { client, fc } = connect({ escCount: 1 });
    // A real ESC answers the bit-banged handshake intermittently; upstream
    // retries it up to ten times. heliup tried once and reported no ESC.
    let seen = 0;
    const original = fc.failInitFlash;
    fc.failInitFlash = () => (seen++ < 2 ? true : original());
    const info = await readAm32Info(client, 0, { initRetries: 4 });
    expect(seen).toBeGreaterThan(2);
    expect(info?.version).toBe('2.20');
  });

  it('rejects an out-of-range ESC index with the interface ACK', async () => {
    const { client } = connect({ escCount: 1 });
    await expect(client.initFlash(3)).rejects.toBeInstanceOf(FourWayError);
    await expect(client.initFlash(3)).rejects.toThrowError(/I_INVALID_CHANNEL/);
  });

  it('flashes an image page-by-page and verifies it back', async () => {
    const { client, fc } = connect();
    const image = Uint8Array.from({ length: 600 }, (_, index) => index & 0xff);
    const progress: number[] = [];
    await flashAm32(client, 0, image, {
      skipReset: true,
      onProgress: (p) => progress.push(p.bytesWritten),
    });

    // The bootloader region below AM32_APP_ADDRESS is never erased.
    expect(fc.erasedPages.every((page) => page >= AM32_APP_ADDRESS)).toBe(true);
    expect(progress.at(-1)).toBe(600);
    // Written bytes landed at the application offset.
    const memory = fc.flash.get(0)!;
    expect(memory.get(AM32_APP_ADDRESS)).toBe(0);
    expect(memory.get(AM32_APP_ADDRESS + 255)).toBe(255);
    expect(await verifyAm32(client, 0, image)).toBe(true);
    // Only now is it safe to restart it — a reset ends the bootloader session,
    // so nothing above could have run afterwards.
    expect(await resetAm32(client, 0)).toBe(true);
    expect(fc.resets).toBe(1);
  });

  it('reports a verify mismatch instead of claiming success', async () => {
    const { client, fc } = connect();
    const image = Uint8Array.from({ length: 16 }, () => 0xaa);
    await flashAm32(client, 0, image, { skipReset: true });
    fc.flash.get(0)!.set(AM32_APP_ADDRESS + 4, 0x00); // corrupt one byte
    expect(await verifyAm32(client, 0, image)).toBe(false);
  });

  it('leaves the interface on exit', async () => {
    const { client, fc } = connect();
    await client.exit();
    await settle();
    expect(fc.exited).toBe(true);
  });
});

describe('AM32 settings decoding', () => {
  // Field offsets and the two-block read are transcribed from the AM32
  // configurator; heliup's first, spec-derived guess was wrong about every
  // one of them and reported garbage as a firmware version.
  const device = { signature: 0x1f06, bootloaderInput: 0x35, interfaceMode: 1, variant: F051 };

  it('reads the version from MAIN/SUB_REVISION, not the bytes before them', () => {
    const bytes = new Uint8Array(AM32_LAYOUT_SIZE);
    // BOOT_BYTE, LAYOUT_REVISION, BOOT_LOADER_REVISION, MAIN, SUB
    bytes.set([0x01, 0x02, 0x08, 1, 94], 0);
    const info = parseAm32Settings(bytes, device, 'AM32_G071');
    expect(info).toMatchObject({
      version: '1.94',
      name: 'AM32_G071',
      mcu: 'STM32F051',
      eepromLayout: 2,
      bootloaderRevision: 8,
      bootloaderMarker: true,
    });
  });

  it('returns undefined for a read too short to hold the version', () => {
    expect(parseAm32Settings(new Uint8Array(3), device)).toBeUndefined();
  });

  it('decodes the separate name block and rejects unprogrammed flash', () => {
    const named = new Uint8Array(32).fill(0);
    named.set([...'AM32_F051_16'].map((c) => c.charCodeAt(0)), 0);
    expect(parseAm32Name(named)).toBe('AM32_F051_16');
    // An erased page is 0xFF, which must not be reported as a firmware name.
    expect(parseAm32Name(new Uint8Array(32).fill(0xff))).toBeUndefined();
  });

  it('reads the MCU variant from the device signature', () => {
    // Signature is little-endian in the InitFlash response.
    const info = parseAm32DeviceInfo(Uint8Array.of(0x06, 0x1f, 0x35, 0x01));
    expect(info?.signature).toBe(0x1f06);
    expect(info?.variant?.name).toBe('STM32F051');
    expect(info?.variant?.eepromOffset).toBe(0x7c00);
    // An unknown signature yields no variant rather than a guessed offset:
    // reading the wrong address would report arbitrary flash as a version.
    expect(parseAm32DeviceInfo(Uint8Array.of(0xff, 0xff, 0, 0))?.variant).toBeUndefined();
    expect(parseAm32DeviceInfo(Uint8Array.of(1, 2))).toBeUndefined();
  });

  it('puts each variant\u2019s settings page where that MCU keeps it', () => {
    // heliup used to hard-code STM32F051's 0x7C00 for every ESC.
    expect(AM32_MCU_VARIANTS[0x3506]?.eepromOffset).toBe(0xf800);
    expect(AM32_MCU_VARIANTS[0x1506]?.eepromOffset).toBe(0xe000);
    // ...and its application start, so an erase never eats the bootloader.
    expect(AM32_MCU_VARIANTS[0x1506]?.firmwareStart).toBe(0x4000);
  });
});

describe('MSP passthrough entry', () => {
  it('asks the FC for the ESC 4-way interface and returns the motor count', async () => {
    const [host, device] = MockSerialTransport.pair();
    const fc = new MockFcDevice(device, { escCount: 4 });
    const client = new MspClient(host, { timeoutMs: 200 });
    await client.open();
    const response = await client.request(
      MSP_SET_PASSTHROUGH,
      Uint8Array.of(PASSTHROUGH.ESC_4WAY, 0),
    );
    expect(fc.receivedCommands).toContain(MSP_SET_PASSTHROUGH);
    expect([...response]).toEqual([4]);
    // That reply was the last MSP frame on this link — the FC is now a 4-way
    // interface, so the client must stop listening.
    expect(fc.inPassthrough).toBe(true);
    client.detach();
  });

  it('refuses when the FC reports zero ESC outputs', async () => {
    const stub = {
      request: async () => Uint8Array.of(0),
    } as unknown as MspClient;
    await expect(enterEsc4Way(stub)).rejects.toBeInstanceOf(PassthroughError);
  });

  it('returns the ESC count the FC reports', async () => {
    const stub = { request: async () => Uint8Array.of(4) } as unknown as MspClient;
    expect(await enterEsc4Way(stub)).toBe(4);
  });
});

describe('SLIP framing', () => {
  it('escapes the delimiter and the escape byte', () => {
    const encoded = slipEncode(Uint8Array.of(0xc0, 0xdb, 0x01));
    expect([...encoded]).toEqual([0xc0, 0xdb, 0xdc, 0xdb, 0xdd, 0x01, 0xc0]);
  });

  it('round-trips through the parser', () => {
    const payload = Uint8Array.from({ length: 40 }, (_, i) => (i * 7) & 0xff);
    const parser = new SlipParser();
    const packets = parser.push(slipEncode(payload));
    expect(packets).toHaveLength(1);
    expect([...packets[0]!]).toEqual([...payload]);
  });

  it('reassembles packets split across chunks', () => {
    const encoded = slipEncode(Uint8Array.of(1, 2, 3, 0xc0, 4));
    const parser = new SlipParser();
    const first = parser.push(encoded.subarray(0, 3));
    const rest = parser.push(encoded.subarray(3));
    expect(first).toHaveLength(0);
    expect([...rest[0]!]).toEqual([1, 2, 3, 0xc0, 4]);
  });

  it('computes the FLASH_DATA checksum from the documented seed', () => {
    expect(espChecksum(new Uint8Array(0))).toBe(0xef);
    expect(espChecksum(Uint8Array.of(0xef))).toBe(0x00);
  });
});

describe('EspLoader against a mock ESP ROM loader', () => {
  it('syncs, writes an image in blocks, then runs it the esptool way', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 13 });
    const esp = new MockEspDevice(device);
    const loader = new EspLoader(host, { timeoutMs: 500, flashTimeoutMs: 1000 });
    loader.attach();

    await loader.sync();
    expect(esp.synced).toBe(true);

    const image = Uint8Array.from({ length: 300 }, (_, index) => index & 0xff);
    const progress: number[] = [];
    await loader.writeImage(image, {
      blockSize: 128,
      onProgress: (written) => progress.push(written),
    });

    expect(esp.blocks).toEqual([0, 1, 2]);
    expect(progress.at(-1)).toBe(300);
    expect(esp.flash.get(0)).toBe(0);
    expect(esp.flash.get(299)).toBe(299 & 0xff);
    // The short tail block is padded with erased-flash bytes.
    expect(esp.flash.get(300)).toBe(0xff);
    // NO FLASH_END after the data — the real ROM refuses it (bench,
    // 2026-12-19: `device error 0x6` after every block was acknowledged).
    expect(esp.rebooted).toBe(false);
    expect(esp.refusedFlashEnds).toBe(0);
    // Leaving the loader is its own step: FLASH_BEGIN of 0, FLASH_END "run".
    await loader.runUserCode();
    expect(esp.ranUserCode).toBe(true);
    expect(esp.refusedFlashEnds).toBe(0);
    loader.detach();
  });

  it('models the ROM refusing FLASH_END straight after a data write', async () => {
    // The mock agreeing with heliup's old sequence is how the bug reached
    // hardware; it must refuse what the silicon refused.
    const [host, device] = MockSerialTransport.pair();
    const esp = new MockEspDevice(device);
    const loader = new EspLoader(host, { timeoutMs: 500, flashTimeoutMs: 1000 });
    loader.attach();
    await loader.sync();
    await loader.writeImage(Uint8Array.of(1, 2, 3), { blockSize: 128 });
    await expect(loader.flashEnd(true)).rejects.toThrow(/device error 0x6/);
    expect(esp.refusedFlashEnds).toBe(1);
    loader.detach();
  });

  it('retries sync while the device is still booting', async () => {
    const [host, device] = MockSerialTransport.pair();
    const esp = new MockEspDevice(device, { syncFailures: 3 });
    const loader = new EspLoader(host, { timeoutMs: 200 });
    loader.attach();
    await loader.sync();
    expect(esp.synced).toBe(true);
    loader.detach();
  });

  it('gives up with a clear error when nothing answers', async () => {
    const [host] = MockSerialTransport.pair();
    const loader = new EspLoader(host, { timeoutMs: 50 });
    loader.attach();
    await expect(loader.sync(2)).rejects.toThrowError(/no response after 2 attempts/);
    loader.detach();
  });
});

describe('4-way ACK names', () => {
  it('names the failure in the error message', () => {
    const error = new FourWayError(FOURWAY_CMD.DeviceWrite, FOURWAY_ACK.D_COMMAND_FAILED);
    expect(error.message).toContain('D_COMMAND_FAILED');
  });
});

describe('ELRS bootloader entry', () => {
  it('sends the training pattern first, then the verified reboot frame', async () => {
    // Order is load bearing: `reset_to_bootloader()` writes the ROM auto-baud
    // pattern BEFORE the CRSF frame so the ROM does not negotiate onto the
    // frame's own bit pattern.
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    const before = host.written.length;
    await enterElrsBootloader(msp, host, { bootDelayMs: 1 });

    const after = host.written.slice(before);
    const training = after.findIndex((chunk) => chunk[0] === 0x07 && chunk[1] === 0x07);
    const frame = after.findIndex((chunk) => chunk[0] === 0xec);
    expect(training).toBeGreaterThanOrEqual(0);
    expect(frame).toBeGreaterThan(training);
    expect([...after[frame]!]).toEqual([
      0xec, 0x09, 0x32, 0x62, 0x6c, 0x45, 0x53, 0x50, 0x38, 0x32, 0x1a,
    ]);
  });

  it('still lets a caller override the frame for another chip type', async () => {
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, { serialRxDevice: (t) => new MockCrsfDevice(t, {}) });
    const msp = new MspClient(host, { timeoutMs: 200 });
    await msp.open();
    const before = host.written.length;
    await enterElrsBootloader(msp, host, {
      bootloaderSequence: elrsBootloaderFrame(''),
      skipTraining: true,
      bootDelayMs: 1,
    });
    const sent = host.written.slice(before).find((chunk) => chunk[0] === 0xec);
    expect([...sent!]).toEqual([0xec, 0x04, 0x32, 0x62, 0x6c, 0x0a]);
  });

  it('retains ElrsBootloaderSequenceError with a clear message', () => {
    expect(new ElrsBootloaderSequenceError().message).toContain('bootloader');
  });
});
