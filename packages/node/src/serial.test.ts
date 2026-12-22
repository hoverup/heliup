// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { TransportClosedError } from '@heliup/core';
import { NodeSerialTransport, pumpReads, type NodeSerialPortLike } from './serial.js';

/**
 * A serial port with no device behind it.
 *
 * Enough of node-serialport's surface to drive the transport, and no more —
 * the point of the injected port is that this file needs no `/dev` entry, no
 * native binding and no hardware.
 */
class FakePort implements NodeSerialPortLike {
  isOpen = false;
  written: Uint8Array[] = [];
  drains = 0;
  closes = 0;
  removeAll = 0;
  unrefs = 0;
  pauses = 0;
  private readonly handlers = new Map<string, ((value: never) => void)[]>();

  open(callback: (error: Error | null) => void): void {
    this.isOpen = true;
    queueMicrotask(() => callback(null));
  }

  close(callback: (error: Error | null) => void): void {
    this.isOpen = false;
    this.closes += 1;
    queueMicrotask(() => callback(null));
  }

  write(data: Uint8Array, callback: (error: Error | null | undefined) => void): boolean {
    this.written.push(data);
    queueMicrotask(() => callback(null));
    return true;
  }

  drain(callback: (error: Error | null | undefined) => void): void {
    this.drains += 1;
    queueMicrotask(() => callback(null));
  }

  on(event: string, listener: (value: never) => void): unknown {
    const list = this.handlers.get(event) ?? [];
    list.push(listener);
    this.handlers.set(event, list);
    return this;
  }

  removeAllListeners(event?: string): unknown {
    this.removeAll += 1;
    if (event === undefined) this.handlers.clear();
    else this.handlers.delete(event);
    return this;
  }

  pause(): unknown {
    this.pauses += 1;
    return this;
  }

  unref(): unknown {
    this.unrefs += 1;
    return this;
  }

  emit(event: string, value?: unknown): void {
    for (const listener of this.handlers.get(event) ?? []) (listener as (v: unknown) => void)(value);
  }

  listenerCount(event: string): number {
    return (this.handlers.get(event) ?? []).length;
  }
}

describe('NodeSerialTransport', () => {
  it('opens, pumps data to listeners, and unsubscribes cleanly', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    expect(transport.isOpen).toBe(true);

    const chunks: Uint8Array[] = [];
    const stop = transport.onData((chunk) => chunks.push(chunk));
    port.emit('data', Uint8Array.of(1, 2, 3));
    expect(chunks).toEqual([Uint8Array.of(1, 2, 3)]);

    stop();
    port.emit('data', Uint8Array.of(4));
    expect(chunks).toHaveLength(1);
  });

  // The MSP client unsubscribes from inside its own listener when a frame
  // completes. Walking the live set would shorten the walk mid-notify and drop
  // a second listener's chunk.
  it('survives a listener that unsubscribes itself mid-notify', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    const seen: string[] = [];
    const stop = transport.onData(() => {
      seen.push('first');
      stop();
    });
    transport.onData(() => seen.push('second'));
    port.emit('data', Uint8Array.of(9));
    expect(seen).toEqual(['first', 'second']);
  });

  it('drains after every write, so a request cannot sit in the OS buffer', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    await transport.write(Uint8Array.of(0x24, 0x58));
    expect(port.written).toEqual([Uint8Array.of(0x24, 0x58)]);
    expect(port.drains).toBe(1);
  });

  it('throws rather than dropping bytes once the device is gone', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    port.emit('close');
    expect(transport.isOpen).toBe(false);
    await expect(transport.write(Uint8Array.of(1))).rejects.toBeInstanceOf(TransportClosedError);
  });

  it('closes the port on close()', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    await transport.close();
    expect(port.closes).toBe(1);
    expect(transport.isOpen).toBe(false);
  });

  // The whole point of abandon(): it must not touch a device that may be
  // halfway through re-enumerating after an FC reboot.
  it('abandon() performs no device IO — no close, no listeners left', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    expect(port.listenerCount('data')).toBe(1);

    transport.abandon();
    expect(port.closes).toBe(0);
    expect(port.isOpen).toBe(true); // the fd is deliberately still open
    expect(port.listenerCount('data')).toBe(0);
    expect(port.unrefs).toBe(1); // ...but it may not hold the event loop open
    expect(transport.isOpen).toBe(false);
  });

  it('an abandoned transport refuses to be reopened onto the same fd', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    transport.abandon();
    await expect(transport.open()).rejects.toBeInstanceOf(TransportClosedError);
    // ...and closing an abandoned transport still does no device IO.
    await transport.close();
    expect(port.closes).toBe(0);
  });
});

/**
 * The darwin read pump — found necessary on the FIRST real-hardware contact:
 * the binding's poller never fires for a USB CDC device on macOS, so the FC's
 * MSP replies sat unread until the next write syscall woke the descriptor.
 */
describe('pumpReads', () => {
  it('delivers bytes, retries EAGAIN on the poll clock, and stops cleanly', async () => {
    const reads: (Uint8Array | 'EAGAIN')[] = [
      'EAGAIN',
      'EAGAIN',
      Uint8Array.of(1, 2, 3),
      Uint8Array.of(4),
    ];
    const delivered: Uint8Array[] = [];
    const naps: number[] = [];
    let resolveDone: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const pump = pumpReads({
      read: async () => {
        const next = reads.shift();
        if (next === undefined) {
          resolveDone!();
          return 'EAGAIN';
        }
        return next;
      },
      deliver: (chunk) => delivered.push(chunk),
      pollMs: 7,
      sleep: async (ms) => {
        naps.push(ms);
      },
    });
    await done;
    pump.stop();
    expect(delivered.map((c) => [...c])).toEqual([
      [1, 2, 3],
      [4],
    ]);
    expect(naps.slice(0, 2)).toEqual([7, 7]);
  });

  it('ends on a read error without delivering, and reports it', async () => {
    let failed: unknown;
    let calls = 0;
    const pump = pumpReads({
      read: async () => {
        calls++;
        throw new Error('EBADF');
      },
      deliver: () => {
        throw new Error('must not deliver after a failed read');
      },
      onError: (error) => {
        failed = error;
      },
      sleep: async () => undefined,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    expect(failed).toBeInstanceOf(Error);
    pump.stop();
  });

  it('adopting a pump takes the stream out of the read path entirely', async () => {
    const port = new FakePort();
    const transport = new NodeSerialTransport(port, '/dev/ttyFAKE');
    await transport.open();
    const seen: number[][] = [];
    transport.onData((chunk) => seen.push([...chunk]));
    transport.adoptPump({ stop: () => undefined });

    // Not merely ignored: the listener is REMOVED and the stream paused. The
    // broken poller fires intermittently — a write syscall wakes it — and two
    // consumers on one descriptor race for the same bytes; whichever frame
    // the stream won was a frame MSP never saw (found on real hardware).
    expect(port.listenerCount('data')).toBe(0);
    expect(port.pauses).toBe(1);
    port.emit('data', Uint8Array.of(9, 9));
    transport.deliverPumped(Uint8Array.of(1, 2));
    expect(seen).toEqual([[1, 2]]);
    // 'close' must survive the surgical removal — it is what marks the
    // transport dead when the device reboots away.
    expect(port.listenerCount('close')).toBe(1);
  });

  it('close() and abandon() both stop an adopted pump', async () => {
    let stops = 0;
    const closing = new NodeSerialTransport(new FakePort(), '/dev/ttyFAKE');
    await closing.open();
    closing.adoptPump({ stop: () => stops++ });
    await closing.close();
    expect(stops).toBe(1);

    const abandoning = new NodeSerialTransport(new FakePort(), '/dev/ttyFAKE');
    await abandoning.open();
    abandoning.adoptPump({ stop: () => stops++ });
    abandoning.abandon();
    expect(stops).toBe(2);
  });
});
