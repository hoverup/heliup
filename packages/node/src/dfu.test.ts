// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { DfuError } from '@heliup/upstream';
import {
  DfuDeviceMissingError,
  NodeDfuTransport,
  ST_DFU_PRODUCT_ID,
  ST_DFU_VENDOR_ID,
  openDfuDevice,
  waitForDfuDevice,
  type DfuDeviceSource,
  type NodeUsbControlSetup,
  type NodeUsbDeviceLike,
  type NodeUsbInResult,
  type NodeUsbOutResult,
} from './dfu.js';

/**
 * The F405's own DfuSe string, as the real bootloader publishes it. The engine
 * parses it into the sector map the erase loop runs on, so the fake answering
 * with the real string is what makes these tests exercise the real walk.
 */
const F405_FLASH_STRING = '@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg';

const DFU_STATE = {
  dfuIDLE: 2,
  dfuDNBUSY: 4,
  dfuDNLOAD_IDLE: 5,
  dfuMANIFEST: 7,
} as const;

function utf16StringDescriptor(value: string): Uint8Array {
  const out = new Uint8Array(2 + value.length * 2);
  out[0] = out.length;
  out[1] = 3;
  for (let i = 0; i < value.length; i++) {
    out[2 + i * 2] = value.charCodeAt(i) & 0xff;
    out[3 + i * 2] = value.charCodeAt(i) >> 8;
  }
  return out;
}

/** One interface descriptor (alt 0, iInterface 4) + the DFU functional one. */
function configDescriptor(transferSize: number): Uint8Array {
  const iface = [0x09, 0x04, 0x00, 0x00, 0x00, 0xfe, 0x01, 0x02, 0x04];
  const functional = [
    0x09,
    0x21,
    0x0b,
    0xff,
    0x00,
    transferSize & 0xff,
    transferSize >> 8,
    0x1a,
    0x01,
  ];
  const total = 9 + iface.length + functional.length;
  const header = [0x09, 0x02, total & 0xff, total >> 8, 0x01, 0x01, 0x00, 0x80, 0x32];
  return Uint8Array.from([...header, ...iface, ...functional]);
}

interface RecordedOut {
  readonly setup: NodeUsbControlSetup;
  readonly data: Uint8Array | undefined;
}

class FakeDfuDevice implements NodeUsbDeviceLike {
  readonly vendorId = ST_DFU_VENDOR_ID;
  readonly productId = ST_DFU_PRODUCT_ID;
  readonly serialNumber = '356B33843334';
  configuration: unknown = null;
  readonly calls: string[] = [];
  readonly outs: RecordedOut[] = [];
  /** GETSTATUS answers, consumed in order; the last one repeats. */
  statuses: number[] = [DFU_STATE.dfuIDLE];
  /** Set to make every class-IN transfer answer with this status string. */
  stallClassIn = false;
  failRelease = false;
  failClose = false;

  async open(): Promise<void> {
    this.calls.push('open');
  }

  async close(): Promise<void> {
    this.calls.push('close');
    if (this.failClose) throw new Error('device vanished');
  }

  async selectConfiguration(value: number): Promise<void> {
    this.calls.push(`selectConfiguration:${value}`);
    this.configuration = {};
  }

  async claimInterface(value: number): Promise<void> {
    this.calls.push(`claimInterface:${value}`);
  }

  async releaseInterface(value: number): Promise<void> {
    this.calls.push(`releaseInterface:${value}`);
    if (this.failRelease) throw new Error('device vanished');
  }

  /** Per-call timeouts seen, in order — the ONLY timeout node-usb honours. */
  readonly timeouts: (number | undefined)[] = [];

  async controlTransferIn(
    setup: NodeUsbControlSetup,
    length: number,
    timeoutMs?: number,
  ): Promise<NodeUsbInResult> {
    this.timeouts.push(timeoutMs);
    if (setup.requestType === 'standard' && setup.request === 6) {
      const kind = setup.value >> 8;
      if (kind === 2) {
        const config = configDescriptor(2048);
        return ok(config.subarray(0, Math.min(length, config.length)));
      }
      if (kind === 3) return ok(utf16StringDescriptor(F405_FLASH_STRING));
    }
    if (setup.requestType === 'class' && setup.request === 3) {
      if (this.stallClassIn) return { status: 'stall' };
      const state = this.statuses.length > 1 ? this.statuses.shift()! : this.statuses[0]!;
      return ok(Uint8Array.of(0, 0, 0, 0, state, 0));
    }
    return { status: 'stall' };
  }

  async controlTransferOut(
    setup: NodeUsbControlSetup,
    data?: ArrayBufferView,
  ): Promise<NodeUsbOutResult> {
    this.outs.push({
      setup,
      data:
        data === undefined
          ? undefined
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
    });
    return { status: 'ok' };
  }
}

function ok(bytes: Uint8Array): NodeUsbInResult {
  return { status: 'ok', data: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

const instant = async (): Promise<void> => undefined;

describe('NodeDfuTransport.connect', () => {
  it('opens, selects configuration 1, claims interface 0 and reads the chip map', async () => {
    const device = new FakeDfuDevice();
    const log: string[] = [];
    const dfu = new NodeDfuTransport(device, { sleep: instant, onLog: (m) => log.push(m) });
    const info = await dfu.connect();
    expect(device.calls.slice(0, 3)).toEqual(['open', 'selectConfiguration:1', 'claimInterface:0']);
    expect(info).toEqual({
      vendorId: ST_DFU_VENDOR_ID,
      productId: ST_DFU_PRODUCT_ID,
      serial: '356B33843334',
    });
    // The transfer size came off the device's functional descriptor, not the
    // fallback — proof the descriptor walk read the same bytes webdfu reads.
    expect(log).toContain('DFU transfer size 2048');
  });

  it('leaves the configuration alone when the device already has one', async () => {
    const device = new FakeDfuDevice();
    device.configuration = {};
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await dfu.connect();
    expect(device.calls).not.toContain('selectConfiguration:1');
  });

  it('surfaces a stalled transfer as DfuError', async () => {
    const device = new FakeDfuDevice();
    device.stallClassIn = true;
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await expect(dfu.connect()).rejects.toThrow(DfuError);
  });

  /**
   * The timeout must ride on EVERY call: node-usb's per-call default is
   * 1000 ms and its WebUSB `deviceTimeout` option never reaches control
   * transfers — measured on the bench as a cancel ~1 s into a 128 KB sector
   * erase's bus stall, which ended two real recovery runs.
   */
  it('passes the long per-call timeout on every transfer', async () => {
    const device = new FakeDfuDevice();
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await dfu.connect();
    expect(device.timeouts.length).toBeGreaterThan(0);
    for (const timeout of device.timeouts) {
      expect(timeout).toBe(60_000);
    }
  });
});

describe('NodeDfuTransport.leaveDfu', () => {
  it('sends SET_ADDRESS with data and the manifestation DNLOAD with none', async () => {
    const device = new FakeDfuDevice();
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await dfu.connect();
    device.outs.length = 0;
    // clearStatus sees dfuIDLE; loadAddress needs dfuDNBUSY then dfuDNLOAD_IDLE;
    // the final GETSTATUS answers whatever manifestation looks like.
    device.statuses = [
      DFU_STATE.dfuIDLE,
      DFU_STATE.dfuDNBUSY,
      DFU_STATE.dfuDNLOAD_IDLE,
      DFU_STATE.dfuMANIFEST,
    ];
    await dfu.leaveDfu();
    const dnloads = device.outs.filter((out) => out.setup.request === 1);
    expect(dnloads).toHaveLength(2);
    // DfuSe SET_ADDRESS: command byte 0x21 then the address, little-endian.
    expect([...(dnloads[0]!.data ?? [])]).toEqual([0x21, 0x00, 0x00, 0x00, 0x08]);
    // The manifestation DNLOAD must arrive ZERO-LENGTH — a one-byte stand-in
    // would be a different DFU request on the wire. It is an EMPTY VIEW rather
    // than an absent argument, because node-usb v3 crashes on `undefined`
    // (found on the real bootloader at the first data-less CLRSTATUS).
    expect(dnloads[1]!.data).toBeDefined();
    expect(dnloads[1]!.data!.byteLength).toBe(0);
  });

  it('treats a device that drops off the bus mid-leave as success', async () => {
    const device = new FakeDfuDevice();
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await dfu.connect();
    device.stallClassIn = true;
    await expect(dfu.leaveDfu()).resolves.toBeUndefined();
  });
});

describe('NodeDfuTransport.disconnect', () => {
  it('swallows a vanished device and still tries both release and close', async () => {
    const device = new FakeDfuDevice();
    device.failRelease = true;
    device.failClose = true;
    const dfu = new NodeDfuTransport(device, { sleep: instant });
    await dfu.connect();
    await expect(dfu.disconnect()).resolves.toBeUndefined();
    expect(device.calls).toContain('releaseInterface:0');
    expect(device.calls).toContain('close');
  });
});

function sourceOf(...lists: (readonly NodeUsbDeviceLike[])[]): DfuDeviceSource {
  let at = 0;
  return {
    list: async () => lists[at < lists.length - 1 ? at++ : at] ?? [],
  };
}

describe('openDfuDevice', () => {
  it('adopts a bootloader that is already on the bus', async () => {
    const device = new FakeDfuDevice();
    const dfu = await openDfuDevice({ source: sourceOf([device]), sleep: instant });
    expect(dfu).toBeInstanceOf(NodeDfuTransport);
  });

  it('refuses with the BOOT0-and-battery remedy when nothing is in DFU', async () => {
    await expect(openDfuDevice({ source: sourceOf([]) })).rejects.toMatchObject({
      name: 'DfuDeviceMissingError',
      message: expect.stringContaining('BOOT0'),
    });
    await expect(openDfuDevice({ source: sourceOf([]) })).rejects.toThrow(/FLIGHT BATTERY/);
  });

  it('ignores devices that are not the STM32 bootloader', async () => {
    const other = new FakeDfuDevice();
    Object.defineProperty(other, 'productId', { value: 0x5740 });
    await expect(openDfuDevice({ source: sourceOf([other]) })).rejects.toThrow(
      DfuDeviceMissingError,
    );
  });
});

describe('waitForDfuDevice', () => {
  it('polls until the bootloader enumerates', async () => {
    const device = new FakeDfuDevice();
    const napped: number[] = [];
    const dfu = await waitForDfuDevice({
      source: sourceOf([], [], [device]),
      sleep: async (ms) => {
        napped.push(ms);
      },
      pollMs: 7,
    });
    expect(dfu).toBeInstanceOf(NodeDfuTransport);
    expect(napped).toEqual([7, 7]);
  });

  it('times out pointing at the recovery door, not at a replug', async () => {
    await expect(
      waitForDfuDevice({ source: sourceOf([]), sleep: instant, timeoutMs: 0 }),
    ).rejects.toThrow(/heliup recover/);
  });
});
