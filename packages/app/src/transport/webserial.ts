// SPDX-License-Identifier: GPL-3.0-only

import { TransportClosedError, type SerialTransport, type Unsubscribe } from '@heliup/core';

export interface WebSerialTransportOptions {
  /** Rotorflight MSP/CLI links run at 115200 by default. */
  readonly baudRate?: number;
  /** Hard deadline on port.open() — a wedged serial service must fail, not hang. */
  readonly openTimeoutMs?: number;
}

export class SerialOpenTimeoutError extends Error {
  constructor() {
    super(
      'serial open timed out — unplug and replug the FC USB cable (and the flight battery, ' +
        'if one is connected: the FC is powered from both), then click Connect again',
    );
    this.name = 'SerialOpenTimeoutError';
  }
}

export class SerialPortBusyError extends Error {
  constructor(cause?: unknown) {
    super(
      'Could not open the serial port — it is likely already in use by another app or browser tab ' +
        '(such as Rotorflight Configurator or EdgeTX Companion). Close it and try again.',
      { cause },
    );
    this.name = 'SerialPortBusyError';
  }
}

function withTimeoutError<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const DEFAULT_BAUD_RATE = 115200;

/**
 * A remembered serial port that opens without a picker. Returns the first
 * port this origin has already been granted (via a prior `requestPort`), or
 * undefined if none is authorized — in which case the caller must show the
 * picker once. After the first grant, reconnects across FC reboots need no
 * dialog and no user gesture.
 */
export async function getAuthorizedPort(): Promise<SerialPort | undefined> {
  if (!('serial' in navigator)) return undefined;
  const ports = await navigator.serial.getPorts();
  return ports[0];
}

/** Await a promise but give up (swallowing its eventual outcome) after ms. */
function withDeadline(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (promise === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/**
 * `SerialTransport` over a Web Serial `SerialPort`. Owns the port's reader
 * and writer while open and pumps incoming chunks to listeners. If the device
 * drops (unplug, reboot after CLI `exit`), the read pump ends and the
 * transport tears itself down: `isOpen` goes false and writes start throwing
 * `TransportClosedError`.
 */
export class WebSerialTransport implements SerialTransport {
  private readonly listeners = new Set<(chunk: Uint8Array) => void>();
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  private open_ = false;
  private closing = false;
  private pumpDone: Promise<void> = Promise.resolve();

  constructor(
    private readonly port: SerialPort,
    private readonly options: WebSerialTransportOptions = {},
  ) {}

  get isOpen(): boolean {
    return this.open_;
  }

  async open(): Promise<void> {
    if (this.open_) return;
    const serialOptions = { baudRate: this.options.baudRate ?? DEFAULT_BAUD_RATE };
    const openTimeoutMs = this.options.openTimeoutMs ?? 4000;
    const timedOpen = (): Promise<void> =>
      withTimeoutError(this.port.open(serialOptions), openTimeoutMs, () => {
        // A wedged macOS serial service hangs open() indefinitely after rapid
        // re-enumerations; failing fast keeps the UI alive and tells the
        // user the actual remedy (replug resets Chrome's device state).
        return new SerialOpenTimeoutError();
      });
    const openOnce = async (): Promise<void> => {
      try {
        await timedOpen();
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NetworkError') {
          throw new SerialPortBusyError(error);
        }
        throw error;
      }
    };
    try {
      await openOnce();
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
      // The same document abandoned this port around an FC reboot, so Chrome
      // still counts it as open. The device is alive and settled NOW (unlike
      // mid-re-enumeration), so a close is safe — reclaim and retry rather
      // than making the user refresh the page.
      await withDeadline(this.port.close(), 2000);
      await openOnce();
    }
    const { readable, writable } = this.port;
    if (!readable || !writable) {
      await this.port.close().catch(() => undefined);
      throw new Error('serial port opened without readable/writable streams');
    }
    this.reader = readable.getReader();
    this.writer = writable.getWriter();
    this.closing = false;
    this.open_ = true;
    this.pumpDone = this.pump(this.reader);
  }

  async close(): Promise<void> {
    if (!this.open_ && !this.reader) return;
    this.closing = true;
    this.open_ = false;
    // Even on a live device, cancel/close can occasionally wedge — closing
    // is best-effort with hard deadlines; the OS reclaims the port.
    await withDeadline(this.reader?.cancel(), 1000);
    await withDeadline(this.pumpDone, 1000); // pump's finally releases the reader lock
    this.reader = undefined;
    this.releaseWriter();
    await withDeadline(this.port.close(), 2000);
  }

  /**
   * Walk away from a port whose device is rebooting or already gone (CLI
   * `exit`/`dfu`/`save`). Deliberately performs NO serial calls: issuing
   * cancel()/close() against a device that is mid-re-enumeration is what
   * wedges some macOS driver stacks (browser-wide beachball). The pending
   * read errors out on its own and the browser reclaims the port.
   */
  abandon(): void {
    this.closing = true;
    this.open_ = false;
    this.listeners.clear();
    // Release the stream locks — pure JS-side bookkeeping, no device IPC, so
    // it cannot wedge a re-enumerating device. Without this the port stays
    // locked and any later open()/close() on it fails until a page reload.
    try {
      this.reader?.releaseLock();
    } catch {
      // Already released, or the stream collapsed with the device.
    }
    this.reader = undefined;
    this.releaseWriter();
  }

  /** The underlying port, so callers can tell whether a link is the same device. */
  get serialPort(): SerialPort {
    return this.port;
  }

  async write(data: Uint8Array): Promise<void> {
    const writer = this.writer;
    if (!this.open_ || !writer) throw new TransportClosedError('write');
    try {
      await writer.write(data);
    } catch (error) {
      // A failed write means the device is gone; converge with the pump path.
      this.teardownAfterLoss();
      throw error instanceof Error ? error : new TransportClosedError('write');
    }
  }

  /**
   * Pulse USB CDC BREAK on the open serial port. EdgeTX's `cliSerialPassthrough`
   * watches `usbSerialBreakCount()` and cleanly exits passthrough (restoring
   * normal RF pulses) when it sees a break, avoiding a handset reboot.
   */
  async sendBreak(durationMs = 50): Promise<void> {
    if (!this.open_ || typeof this.port.setSignals !== 'function') return;
    try {
      await this.port.setSignals({ break: true });
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      await this.port.setSignals({ break: false });
    } catch {
      // Best-effort: older browsers or OS serial drivers may reject setSignals.
    }
  }

  onData(listener: (chunk: Uint8Array) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value !== undefined && value.length > 0) {
          for (const listener of [...this.listeners]) listener(value);
        }
      }
    } catch {
      // Device lost mid-read; fall through to teardown.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Stream already collapsed with the device.
      }
      if (!this.closing) {
        this.reader = undefined;
        this.teardownAfterLoss();
        // Deliberately no port.close() here: the device is gone, and serial
        // IPC against a vanished device can wedge macOS driver stacks.
      }
    }
  }

  private teardownAfterLoss(): void {
    this.open_ = false;
    this.releaseWriter();
  }

  private releaseWriter(): void {
    try {
      this.writer?.releaseLock();
    } catch {
      // Already released or the stream errored — either way the writer is gone.
    }
    this.writer = undefined;
  }
}
