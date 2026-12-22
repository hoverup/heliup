// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  DFUSE_CMD,
  DFU_REQUEST,
  DfuError,
  Stm32Dfuse,
  parseDfuseDescriptor,
} from './stm32Dfuse.js';
import { MockStm32Dfuse } from './mockStm32Dfuse.js';

const F405_BASE = 0x08000000;
const F405_PAGE_COUNT = 4 + 1 + 7; // 04*016K, 01*064K, 07*128K

function engineOn(mock: MockStm32Dfuse): Stm32Dfuse {
  return new Stm32Dfuse(mock, { sleep: mock.sleep });
}

/** An image with recognisable, position-dependent bytes. */
function testImage(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff);
}

describe('parseDfuseDescriptor', () => {
  it('parses the F40x internal flash string', () => {
    const memory = parseDfuseDescriptor('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg');
    expect(memory).not.toBeNull();
    expect(memory!.type).toBe('Internal Flash');
    expect(memory!.startAddress).toBe(0x08000000);
    expect(memory!.totalSize).toBe(1024 * 1024);
    expect(memory!.sectors).toEqual([
      { numPages: 4, startAddress: 0x08000000, pageSize: 16 * 1024, totalSize: 64 * 1024 },
      { numPages: 1, startAddress: 0x08010000, pageSize: 64 * 1024, totalSize: 64 * 1024 },
      { numPages: 7, startAddress: 0x08020000, pageSize: 128 * 1024, totalSize: 896 * 1024 },
    ]);
  });

  it('trims the G474 two-bank option-bytes string to three fields, as upstream does', () => {
    const memory = parseDfuseDescriptor('@Option Bytes   /0x1FFF7800/01*048 e/0x1FFFF800/01*048 e');
    expect(memory).not.toBeNull();
    expect(memory!.startAddress).toBe(0x1fff7800);
    expect(memory!.sectors).toHaveLength(1);
  });

  it('remaps the known-wrong early H750 SPRacing string', () => {
    const memory = parseDfuseDescriptor('@External Flash /0x90000000/1001*128Kg,3*128Kg,20*128Ka');
    expect(memory).not.toBeNull();
    expect(memory!.sectors.map((s) => s.numPages)).toEqual([998, 1, 4, 21]);
  });

  it('returns null for text that is not a DfuSe descriptor', () => {
    expect(parseDfuseDescriptor('STM32 BOOTLOADER')).toBeNull();
    expect(parseDfuseDescriptor('@Internal Flash /0x08000000')).toBeNull();
  });
});

describe('Stm32Dfuse against a bootloader that behaves like the bench silicon', () => {
  it('erases sector by sector, writes numbered blocks, and read-back verifies', async () => {
    const mock = new MockStm32Dfuse();
    const dfuse = engineOn(mock);
    const image = testImage(200_000); // spans the 16K/64K sectors into the 128K ones

    const progress: number[] = [];
    await dfuse.download(image, {
      startAddress: F405_BASE,
      eraseAll: true,
      onProgress: (sent) => progress.push(sent),
    });

    // THE LOAD-BEARING ASSERTION. The DfuSe mass-erase command is what dropped
    // a real Goosky S2 off the bus (bench 2026-08-06); the configurator never
    // sends it and now neither does heliup.
    expect(mock.log).not.toContain('mass-erase(no-address)');
    // Full-chip mode erased every page, each addressed at its own start.
    const erases = mock.log.filter((line) => line.startsWith('erase:'));
    expect(erases).toHaveLength(F405_PAGE_COUNT);
    expect(erases[0]).toBe('erase:0x8000000');
    expect(erases[4]).toBe('erase:0x8010000'); // the 64K sector
    // Every erase happened before the first write.
    expect(mock.log.indexOf('write:2')).toBeGreaterThan(mock.log.lastIndexOf(erases[11]!));
    // The flash holds exactly the image (NOR modelling would corrupt any
    // write that skipped its erase — cells start at 0x27).
    expect(Array.from(mock.flash.subarray(0, image.length))).toEqual(Array.from(image));
    // Read-back verify really read the device.
    expect(mock.log.filter((line) => line.startsWith('upload:'))).toHaveLength(
      Math.ceil(image.length / 2048),
    );
    expect(progress.at(-1)).toBe(image.length);
  });

  it('local erase (eraseAll false) touches only the sectors the image spans', async () => {
    const mock = new MockStm32Dfuse();
    const dfuse = engineOn(mock);
    // 20 KB: first 16K page and part of the second.
    await dfuse.download(testImage(20_000), { startAddress: F405_BASE, verify: false });
    const erases = mock.log.filter((line) => line.startsWith('erase:'));
    expect(erases).toEqual(['erase:0x8000000', 'erase:0x8004000']);
  });

  it('waits the DEVICE’S OWN delay per sector — the virtual clock proves it', async () => {
    const mock = new MockStm32Dfuse();
    const dfuse = engineOn(mock);
    await dfuse.download(testImage(4096), { startAddress: F405_BASE, verify: false });
    // A 16K sector erase reports ~300 ms in the mock. Time only ever advances
    // through the injected sleep, and the mock disconnects on ANY transfer
    // inside a busy window — so completing at all proves every wait was the
    // device's own number. The clock moved, so waits happened.
    expect(mock.now).toBeGreaterThan(0);
  });

  it('leaves DFU with clearStatus → set address → zero-length DNLOAD → GETSTATUS', async () => {
    const mock = new MockStm32Dfuse();
    const dfuse = engineOn(mock);
    await dfuse.download(testImage(4096), { startAddress: F405_BASE, verify: false });
    await dfuse.leave(F405_BASE);
    expect(mock.left).toBe(true);
    const manifestAt = mock.log.indexOf('manifest');
    expect(manifestAt).toBeGreaterThan(-1);
    expect(mock.log.slice(0, manifestAt)).toContain('set-address:0x8000000');
  });

  it('refuses an image that does not fit BEFORE erasing anything', async () => {
    const mock = new MockStm32Dfuse();
    const dfuse = engineOn(mock);
    await expect(
      dfuse.download(new Uint8Array(2 * 1024 * 1024), { startAddress: F405_BASE }),
    ).rejects.toThrowError(/does not fit/);
    expect(mock.log.filter((line) => line.startsWith('erase:'))).toHaveLength(0);
  });

  it('surfaces a device error state with its DFU status name', async () => {
    const mock = new MockStm32Dfuse({ errorOnBlock: 3 });
    const dfuse = engineOn(mock);
    await expect(
      dfuse.download(testImage(8192), { startAddress: F405_BASE, verify: false }),
    ).rejects.toThrowError(/errVERIFY/);
  });

  it('fails the read-back verify when the flash does not hold the image', async () => {
    // A bootloader that silently loses one write: block 3 is acknowledged but
    // never lands. Only the UPLOAD read-back can see that.
    const mock = new MockStm32Dfuse();
    const original = mock.controlTransferOut.bind(mock);
    mock.controlTransferOut = async (setup, data) => {
      if (setup.request === DFU_REQUEST.DNLOAD && setup.value === 3) {
        await original(setup, data === undefined ? data : data.map(() => 0xff));
        return;
      }
      await original(setup, data);
    };
    const dfuse = engineOn(mock);
    await expect(
      dfuse.download(testImage(8192), { startAddress: F405_BASE }),
    ).rejects.toThrowError(/verify.*differs/);
  });

  it('recovers the H743 Rev.V sticky-DNBUSY erase with the CLRSTATUS dance', async () => {
    const mock = new MockStm32Dfuse({ stickyBusyAfterErase: true });
    const dfuse = engineOn(mock);
    await dfuse.download(testImage(1024), { startAddress: F405_BASE, verify: false });
    expect(Array.from(mock.flash.subarray(0, 1024))).toEqual(Array.from(testImage(1024)));
    expect(mock.log).toContain('clrstatus');
  });

  it('reads the chip layout and transfer size off the device’s own descriptors', async () => {
    const mock = new MockStm32Dfuse({ wTransferSize: 1024 });
    const dfuse = engineOn(mock);
    const chip = await dfuse.readChipInfo();
    expect(chip.internalFlash?.totalSize).toBe(1024 * 1024);
    expect(chip.optionBytes).toBeDefined();
    expect(chip.transferSize).toBe(1024);
  });
});

describe('the mock is faithful to the failure the bench produced', () => {
  /** Drive the OLD driver's exact mass-erase sequence by hand. */
  it('drops off the bus when the mass erase is polled on its under-reported delay', async () => {
    const mock = new MockStm32Dfuse();
    const classSetup = (request: number) =>
      ({ requestType: 'class', recipient: 'interface', request, value: 0, index: 0 }) as const;

    // DNLOAD 0x41 with no address — the DfuSe mass erase heliup used to send.
    await mock.controlTransferOut(classSetup(DFU_REQUEST.DNLOAD), Uint8Array.of(DFUSE_CMD.ERASE));
    const first = await mock.controlTransferIn(classSetup(DFU_REQUEST.GETSTATUS), 6);
    const reported = first[1]! | (first[2]! << 8) | (first[3]! << 16);
    // The bootloader UNDER-REPORTS: it claims ~104 ms for an erase that takes
    // ~15 s. "Wait bwPollTimeout, poll again" — the old driver, to the letter —
    // therefore polls 14.9 s early…
    expect(reported).toBeLessThan(1000);
    await mock.sleep(reported);
    // …and the device drops off the bus, exactly as at 14:25:41 on the bench.
    await expect(mock.controlTransferIn(classSetup(DFU_REQUEST.GETSTATUS), 6)).rejects.toThrowError(
      /device was disconnected/i,
    );
  });

  it('kills any driver that polls a sector erase before the reported delay', async () => {
    const mock = new MockStm32Dfuse();
    const out = (data: Uint8Array) =>
      mock.controlTransferOut(
        { requestType: 'class', recipient: 'interface', request: DFU_REQUEST.DNLOAD, value: 0, index: 0 },
        data,
      );
    const getStatus = () =>
      mock.controlTransferIn(
        { requestType: 'class', recipient: 'interface', request: DFU_REQUEST.GETSTATUS, value: 0, index: 0 },
        6,
      );
    await out(Uint8Array.of(DFUSE_CMD.ERASE, 0x00, 0x00, 0x00, 0x08)); // erase 0x08000000
    await getStatus(); // triggers the erase, reports the honest delay
    await mock.sleep(1); // NOT the reported delay
    await expect(getStatus()).rejects.toThrowError(/device was disconnected/i);
  });
});

describe('DfuError', () => {
  it('carries operation context', () => {
    expect(new DfuError('erase', 'nope').message).toBe('DFU erase: nope');
  });
});
