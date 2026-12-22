// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  CliSession,
  MockFcDevice,
  MockSerialTransport,
  MspClient,
  TransportClosedError,
  readFcIdentity,
} from '@heliup/core';
import { WebSerialTransport, getAuthorizedPort } from './webserial.js';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal Web Serial port double built on real web streams. */
class FakeSerialPort extends EventTarget {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  opened = false;
  closedCount = 0;
  readonly written: number[] = [];
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  constructor(private readonly onWrite?: (chunk: Uint8Array) => void) {
    super();
  }

  async open(_options: SerialOptions): Promise<void> {
    this.opened = true;
    this.readable = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.controller = undefined;
      },
    });
    this.writable = new WritableStream({
      write: (chunk) => {
        this.written.push(...chunk);
        this.onWrite?.(chunk);
      },
    });
  }

  async close(): Promise<void> {
    this.closedCount++;
    this.opened = false;
    this.controller = undefined;
    this.readable = null;
    this.writable = null;
  }

  async forget(): Promise<void> {}

  getInfo(): SerialPortInfo {
    return {};
  }

  /** Simulate bytes arriving from the device. Bytes after close are dropped, like a real port. */
  push(bytes: Uint8Array): void {
    this.controller?.enqueue(bytes);
  }

  /** Simulate the device disappearing (unplug / reboot). */
  lose(): void {
    this.controller?.error(new Error('device lost'));
    this.controller = undefined;
  }
}

describe('WebSerialTransport', () => {
  it('opens the port and pumps incoming chunks to listeners', async () => {
    const port = new FakeSerialPort();
    const transport = new WebSerialTransport(port);
    await transport.open();
    expect(transport.isOpen).toBe(true);

    const received: number[] = [];
    const unsubscribe = transport.onData((chunk) => received.push(...chunk));
    port.push(Uint8Array.from([1, 2, 3]));
    port.push(Uint8Array.from([4]));
    await tick();
    expect(received).toEqual([1, 2, 3, 4]);

    unsubscribe();
    port.push(Uint8Array.from([5]));
    await tick();
    expect(received).toEqual([1, 2, 3, 4]);
    await transport.close();
  });

  it('writes through the port writer', async () => {
    const port = new FakeSerialPort();
    const transport = new WebSerialTransport(port);
    await transport.open();
    await transport.write(Uint8Array.from([0x24, 0x58]));
    expect(port.written).toEqual([0x24, 0x58]);
    await transport.close();
  });

  it('close() releases the streams and closes the port', async () => {
    const port = new FakeSerialPort();
    const transport = new WebSerialTransport(port);
    await transport.open();
    await transport.close();
    expect(transport.isOpen).toBe(false);
    expect(port.closedCount).toBe(1);
    await expect(transport.write(Uint8Array.from([1]))).rejects.toBeInstanceOf(
      TransportClosedError,
    );
  });

  it('close() cannot hang even when cancel and close never settle', async () => {
    // Simulates the post-`dfu` reboot: the device vanished, the pending read
    // never resolves, cancel() hangs, and port.close() hangs.
    const port = new FakeSerialPort();
    await port.open({ baudRate: 115200 });
    const stuckReadable = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => undefined), // never settles
    });
    Object.defineProperty(port, 'readable', { value: stuckReadable, configurable: true });
    port.close = () => new Promise<void>(() => undefined); // never settles
    const transport = new WebSerialTransport(port);
    // Re-open against the stuck streams (port.open() replaces them otherwise).
    port.open = async () => undefined;
    await transport.open();

    const started = Date.now();
    await transport.close();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(transport.isOpen).toBe(false);
  }, 10000);

  it('tears itself down when the device disappears mid-read, without touching the port', async () => {
    const port = new FakeSerialPort();
    const transport = new WebSerialTransport(port);
    await transport.open();
    port.lose();
    await tick();
    expect(transport.isOpen).toBe(false);
    // No close() against a vanished device — that wedges macOS driver stacks.
    expect(port.closedCount).toBe(0);
    await expect(transport.write(Uint8Array.from([1]))).rejects.toBeInstanceOf(
      TransportClosedError,
    );
  });

  it('reclaims a port an abandoned session left marked open', async () => {
    const port = new FakeSerialPort();
    // Simulate Chrome's view after abandon(): the port is still "open", so
    // open() throws InvalidStateError until something closes it.
    let stuckOpen = true;
    const realOpen = port.open.bind(port);
    const realClose = port.close.bind(port);
    port.open = async (options: SerialOptions) => {
      if (stuckOpen) throw new DOMException('The port is already open.', 'InvalidStateError');
      await realOpen(options);
    };
    port.close = async () => {
      stuckOpen = false;
      await realClose();
    };

    const transport = new WebSerialTransport(port);
    await transport.open();
    expect(transport.isOpen).toBe(true);
    expect(port.closedCount).toBe(1); // the reclaim close
    await transport.write(Uint8Array.from([0x24]));
    expect(port.written).toEqual([0x24]);
    await transport.close();
  });

  it('fails fast with a replug hint when open() hangs in a wedged serial service', async () => {
    const port = new FakeSerialPort();
    port.open = () => new Promise<void>(() => undefined); // never settles
    const transport = new WebSerialTransport(port, { openTimeoutMs: 50 });
    const started = Date.now();
    await expect(transport.open()).rejects.toThrowError(/unplug and replug/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(transport.isOpen).toBe(false);
  });

  it('abandon() walks away without any serial calls and silences listeners', async () => {
    const port = new FakeSerialPort();
    const transport = new WebSerialTransport(port);
    await transport.open();
    const received: number[] = [];
    transport.onData((chunk) => received.push(...chunk));

    transport.abandon();
    expect(transport.isOpen).toBe(false);
    expect(port.closedCount).toBe(0); // deliberately untouched
    await expect(transport.write(Uint8Array.from([1]))).rejects.toBeInstanceOf(
      TransportClosedError,
    );

    // Late bytes from the dying device reach no one, and the pump winding
    // down (stream error) stays silent too.
    port.push(Uint8Array.from([9]));
    await tick();
    port.lose();
    await tick();
    expect(received).toEqual([]);
    expect(port.closedCount).toBe(0);
  });

  it('carries real MSP and CLI traffic end to end against the mock FC', async () => {
    // Bridge the fake port to a mock serial pair with a MockFcDevice on the
    // far end, then run the full identity + CLI dump flow through the real
    // WebSerialTransport code path.
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 5 });
    new MockFcDevice(deviceEnd, { uid: 'cafe0123beef4567deadd00d' });
    const port = new FakeSerialPort((chunk) => {
      void hostEnd.write(chunk);
    });
    hostEnd.onData((chunk) => port.push(chunk));

    const transport = new WebSerialTransport(port);
    await transport.open();
    const msp = new MspClient(transport, { timeoutMs: 500 });
    await msp.open();
    const identity = await readFcIdentity(msp);
    expect(identity.variant).toBe('RTFL');
    expect(identity.uid).toBe('cafe0123beef4567deadd00d');
    msp.detach();

    const session = await CliSession.enter(transport, { timeoutMs: 500, settleMs: 10 });
    const dump = await session.diffAll();
    expect(dump).toContain('gov_headspeed');
    await session.exit();
    await transport.close();
  });

  it('translates WebSerial NetworkError on open into a clear port-in-use message', async () => {
    const busyPort = {
      readable: null,
      writable: null,
      open: async () => {
        throw new DOMException(
          "Failed to execute 'open' on 'SerialPort': Failed to open serial port.",
          'NetworkError',
        );
      },
      close: async () => undefined,
      getInfo: () => ({}),
    } as unknown as SerialPort;

    const transport = new WebSerialTransport(busyPort);
    await expect(transport.open()).rejects.toThrow(/already in use/i);
  });
});

describe('getAuthorizedPort', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const stubSerial = (getPorts: () => Promise<SerialPort[]>): void => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { serial: { getPorts } },
    });
  };
  const restore = (): void => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };

  it('returns an already-granted port with no picker', async () => {
    const port = {} as SerialPort;
    stubSerial(async () => [port]);
    expect(await getAuthorizedPort()).toBe(port);
    restore();
  });

  it('returns undefined when nothing has been granted yet', async () => {
    stubSerial(async () => []);
    expect(await getAuthorizedPort()).toBeUndefined();
    restore();
  });
});

describe('abandon() leaves the port reusable', () => {
  it('releases stream locks so the same port can be reopened later', async () => {
    const port = new FakeSerialPort();
    const first = new WebSerialTransport(port);
    await first.open();
    first.abandon();

    // The browser rejects close()/open() while streams are locked, so this
    // only works if abandon() released them (without any device IPC).
    expect(port.readable?.locked ?? false).toBe(false);
    expect(port.writable?.locked ?? false).toBe(false);

    await port.close();
    const second = new WebSerialTransport(port);
    await second.open();
    expect(second.isOpen).toBe(true);
    expect(second.serialPort).toBe(port);
    await second.write(Uint8Array.from([0x24]));
    expect(port.written).toEqual([0x24]);
    await second.close();
  });
});
