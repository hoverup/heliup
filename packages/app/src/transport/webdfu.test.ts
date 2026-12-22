// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockStm32Dfuse } from '@heliup/upstream';
import { DfuError, WebUsbDfuTransport, getAuthorizedDfuDevice } from './webdfu.js';

/**
 * The binding is tested over the SAME faithful bootloader the engine's own
 * tests use (`@heliup/upstream` `MockStm32Dfuse`), wrapped in a USBDevice
 * shape. The previous `FakeDfuDevice` here answered GETSTATUS instantly
 * whatever the timing, so the driver that polled a real bootloader mid-erase —
 * and got `The device was disconnected` on the bench, 2026-08-06 — passed
 * every test in this file. The mock and the silicon must fail the same way.
 */
class FakeUsbDevice {
  readonly vendorId = 0x0483;
  readonly productId = 0xdf11;
  readonly serialNumber = 'FFFFFFFEFFFF';
  opened = false;
  configuration: unknown | null = {};
  claimed: number[] = [];
  released: number[] = [];

  constructor(readonly bootloader: MockStm32Dfuse) {}

  async open(): Promise<void> {
    this.opened = true;
  }

  async close(): Promise<void> {
    this.opened = false;
  }

  async selectConfiguration(): Promise<void> {}

  async claimInterface(interfaceNumber: number): Promise<void> {
    this.claimed.push(interfaceNumber);
  }

  async releaseInterface(interfaceNumber: number): Promise<void> {
    this.released.push(interfaceNumber);
  }

  async controlTransferIn(
    setup: USBControlTransferParameters,
    length: number,
  ): Promise<USBInTransferResult> {
    const data = await this.bootloader.controlTransferIn(
      {
        requestType: setup.requestType as 'class' | 'standard',
        recipient: setup.recipient as 'interface' | 'device',
        request: setup.request,
        value: setup.value,
        index: setup.index,
      },
      length,
    );
    return { status: 'ok', data: new DataView(data.slice().buffer) };
  }

  async controlTransferOut(
    setup: USBControlTransferParameters,
    data?: BufferSource,
  ): Promise<USBOutTransferResult> {
    const bytes =
      data === undefined
        ? undefined
        : new Uint8Array(data instanceof ArrayBuffer ? data : (data as ArrayBufferView).buffer);
    await this.bootloader.controlTransferOut(
      {
        requestType: setup.requestType as 'class' | 'standard',
        recipient: setup.recipient as 'interface' | 'device',
        request: setup.request,
        value: setup.value,
        index: setup.index,
      },
      bytes,
    );
    return { bytesWritten: bytes?.length ?? 0, status: 'ok' };
  }
}

const IMAGE = Uint8Array.from({ length: 5000 }, (_, i) => (i * 11 + 5) & 0xff);

function transportOn(bootloader: MockStm32Dfuse): {
  device: FakeUsbDevice;
  dfu: WebUsbDfuTransport;
} {
  const device = new FakeUsbDevice(bootloader);
  const dfu = new WebUsbDfuTransport(device as unknown as USBDevice, {
    sleep: bootloader.sleep,
  });
  return { device, dfu };
}

describe('WebUsbDfuTransport', () => {
  it('claims the DFU interface, erases per sector, writes, verifies and reports progress', async () => {
    const bootloader = new MockStm32Dfuse();
    const { device, dfu } = transportOn(bootloader);
    const info = await dfu.connect();
    expect(info).toEqual({ vendorId: 0x0483, productId: 0xdf11, serial: 'FFFFFFFEFFFF' });
    expect(device.claimed).toEqual([0]);

    const progress: number[] = [];
    await dfu.download(IMAGE, {
      startAddress: 0x08000000,
      onProgress: (p) => progress.push(p.bytesTransferred),
    });

    // The whole chip is erased — sector by sector, never with the DfuSe
    // mass-erase command that dropped the real board off the bus.
    expect(bootloader.log).not.toContain('mass-erase(no-address)');
    expect(bootloader.log.filter((line) => line.startsWith('erase:'))).toHaveLength(12);
    // The flash holds the image, byte for byte (NOR modelling in the mock
    // corrupts any write whose erase was skipped).
    expect(Array.from(bootloader.flash.subarray(0, IMAGE.length))).toEqual(Array.from(IMAGE));
    // Read-back verify ran against the device.
    expect(bootloader.log.filter((line) => line.startsWith('upload:')).length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(IMAGE.length);

    await dfu.leaveDfu();
    expect(bootloader.left).toBe(true);
    await expect(dfu.disconnect()).resolves.toBeUndefined();
  });

  it('surfaces bootloader errors with their DFU status name', async () => {
    const bootloader = new MockStm32Dfuse({ errorOnBlock: 3 });
    const { dfu } = transportOn(bootloader);
    await dfu.connect();
    await expect(dfu.download(IMAGE)).rejects.toThrowError(/errVERIFY/);
  });

  it('tolerates the device vanishing during manifestation', async () => {
    const bootloader = new MockStm32Dfuse();
    const { dfu } = transportOn(bootloader);
    await dfu.connect();
    await dfu.download(IMAGE);
    await dfu.leaveDfu();
    // The device is gone now; a second leave and the disconnect must not throw.
    await expect(dfu.leaveDfu()).resolves.toBeUndefined();
    await expect(dfu.disconnect()).resolves.toBeUndefined();
  });

  it('clears a bootloader left mid-download by an interrupted flash — the recovery case', async () => {
    const bootloader = new MockStm32Dfuse();
    // Strand the state machine the way a killed tab does: an erase was
    // triggered and completed, and nobody ever advanced past dfuDNLOAD_IDLE.
    await bootloader.controlTransferOut(
      { requestType: 'class', recipient: 'interface', request: 1, value: 0, index: 0 },
      Uint8Array.of(0x41, 0x00, 0x00, 0x00, 0x08),
    );
    await bootloader.controlTransferIn(
      { requestType: 'class', recipient: 'interface', request: 3, value: 0, index: 0 },
      6,
    );
    await bootloader.sleep(10_000);

    const { dfu } = transportOn(bootloader);
    await dfu.connect(); // clearStatus must walk it back to dfuIDLE
    await dfu.download(IMAGE);
    expect(Array.from(bootloader.flash.subarray(0, IMAGE.length))).toEqual(Array.from(IMAGE));
  });

  it('adds WinUSB / Zadig and udev hints when open or claimInterface fails', async () => {
    const bootloader = new MockStm32Dfuse();
    const { device, dfu } = transportOn(bootloader);
    device.claimInterface = async () => {
      throw new DOMException('Unable to claim interface.', 'NetworkError');
    };
    await expect(dfu.connect()).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof DOMException &&
        error.name === 'NetworkError' &&
        error.message.includes('Zadig') &&
        error.message.includes('0483:df11') &&
        error.message.includes('udev')
      );
    });
  });
});

describe('DfuError', () => {
  it('is thrown with operation context', () => {
    const error = new DfuError('erase', 'timed out');
    expect(error.message).toBe('DFU erase: timed out');
  });
});

describe('getAuthorizedDfuDevice', () => {
  const withUsb = async <T>(devices: unknown[], run: () => Promise<T>): Promise<T> => {
    const navigatorWithUsb = navigator as unknown as { usb?: unknown };
    const original = navigatorWithUsb.usb;
    navigatorWithUsb.usb = { getDevices: async () => devices };
    try {
      return await run();
    } finally {
      if (original === undefined) delete navigatorWithUsb.usb;
      else navigatorWithUsb.usb = original;
    }
  };

  it('returns an already-granted STM32 bootloader so no picker is needed', async () => {
    const bootloader = { vendorId: 0x0483, productId: 0xdf11 };
    const found = await withUsb(
      [{ vendorId: 0x1209, productId: 0x0001 }, bootloader],
      getAuthorizedDfuDevice,
    );
    expect(found).toBe(bootloader);
  });

  it('returns undefined when nothing granted matches, so the caller can ask', async () => {
    // Other authorized USB devices must never be mistaken for a bootloader.
    expect(await withUsb([{ vendorId: 0x0483, productId: 0x5740 }], getAuthorizedDfuDevice)).toBe(
      undefined,
    );
    expect(await withUsb([], getAuthorizedDfuDevice)).toBe(undefined);
  });
});
