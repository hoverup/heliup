// SPDX-License-Identifier: GPL-3.0-only

/**
 * `SerialTransport` over node-serialport — the host half of the link, for a
 * process with no browser around it.
 *
 * Everything above this interface (MSP, the Rotorflight CLI, 4-way passthrough)
 * is host-agnostic and already tested against `MockSerialTransport`, so the only
 * thing this file owes the rest of heliup is that a chunk written here comes out
 * of `onData` there, and that a closed link throws rather than silently dropping
 * bytes.
 *
 * ## The port is injected, and that is deliberate
 *
 * The class takes a {@link NodeSerialPortLike} rather than constructing a
 * `SerialPort` itself, so its behaviour can be tested against a fake port with
 * no hardware, no root and no `/dev` entry. {@link openSerialPort} is the thin
 * function that builds the real one; it is the only place in heliup that imports
 * `serialport`.
 */

import { TransportClosedError, type SerialTransport, type Unsubscribe } from '@heliup/core';

/**
 * The part of node-serialport's `SerialPort` this transport actually uses.
 *
 * Written out rather than imported so the transport can be driven by a fake in
 * tests, and so a change in serialport's surface shows up here as a compile
 * error in one adapter function rather than as drift spread through the class.
 */
export interface NodeSerialPortLike {
  readonly isOpen: boolean;
  open(callback: (error: Error | null) => void): void;
  close(callback: (error: Error | null) => void): void;
  write(data: Uint8Array, callback: (error: Error | null | undefined) => void): boolean;
  drain(callback: (error: Error | null | undefined) => void): void;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeAllListeners(event?: string): unknown;
  /** Stop the stream's own reads — a pump makes it the wrong consumer. */
  pause?(): unknown;
  unref?(): unknown;
}

/** What a port looks like before anything has been opened on it. */
export interface SerialPortCandidate {
  readonly path: string;
  readonly manufacturer?: string;
  readonly vendorId?: string;
  readonly productId?: string;
  readonly serialNumber?: string;
}

/** Rotorflight's MSP and CLI links both run at 115200 unless told otherwise. */
export const DEFAULT_BAUD_RATE = 115200;

function promisify(call: (cb: (error: Error | null | undefined) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    call((error) => {
      if (error === null || error === undefined) resolve();
      else reject(error);
    });
  });
}

export class NodeSerialTransport implements SerialTransport {
  private readonly listeners = new Set<(chunk: Uint8Array) => void>();
  private open_ = false;
  private abandoned = false;
  private pump: ReadPump | undefined;

  constructor(
    private readonly port: NodeSerialPortLike,
    /** For messages: which device this is, in the operator's terms. */
    readonly path: string,
  ) {}

  get isOpen(): boolean {
    return this.open_;
  }

  async open(): Promise<void> {
    if (this.open_) return;
    if (this.abandoned) {
      throw new TransportClosedError('open (this transport was abandoned)');
    }
    if (!this.port.isOpen) await promisify((cb) => this.port.open(cb));
    this.port.on('data', (chunk: Uint8Array) => {
      // With a read pump adopted this listener has been REMOVED and the
      // stream paused (`adoptPump`); the guard is the backstop for a stream
      // that emits anyway. It drops rather than delivers, deliberately: the
      // pump may already have these bytes, and a clean timeout beats a
      // duplicated frame spliced into the middle of an MSP reply.
      if (this.pump !== undefined) return;
      // A copy of the listener set, so a listener that unsubscribes itself
      // mid-notify (the MSP client does exactly this) cannot shorten the walk.
      for (const listener of [...this.listeners]) listener(chunk);
    });
    // The device going away is not an error — an FC rebooting out of the CLI
    // does it every time — but a write afterwards must throw rather than
    // vanish, so the flag is what a lost link changes.
    this.port.on('close', () => {
      this.open_ = false;
    });
    this.port.on('error', () => {
      this.open_ = false;
    });
    this.open_ = true;
  }

  async close(): Promise<void> {
    this.pump?.stop();
    this.listeners.clear();
    this.open_ = false;
    if (this.abandoned) return;
    this.port.removeAllListeners();
    if (this.port.isOpen) await promisify((cb) => this.port.close(cb));
  }

  /**
   * Take over delivery from the port's own 'data' events — see
   * {@link pumpReads} for why macOS needs this. Stopped by `close()` and
   * `abandon()` with everything else.
   *
   * The stream is taken OUT OF THE READ PATH entirely, not merely ignored.
   * Its broken poller is broken intermittently — a write syscall wakes it —
   * and two consumers on one descriptor race for the same bytes: whichever
   * frame the stream won was a frame MSP never saw. Found on real hardware
   * within the hour of the pump landing, as a detect that still timed out.
   */
  adoptPump(pump: ReadPump): void {
    this.pump = pump;
    this.port.removeAllListeners('data');
    this.port.pause?.();
  }

  /** Bytes from the adopted pump, fanned out exactly as 'data' would be. */
  deliverPumped(chunk: Uint8Array): void {
    if (!this.open_) return;
    for (const listener of [...this.listeners]) listener(chunk);
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.open_) throw new TransportClosedError('write');
    await promisify((cb) => {
      this.port.write(data, cb);
    });
    // MSP requests are small and the reply is expected immediately; without the
    // drain a request can sit in the OS buffer past the client's own timeout.
    await promisify((cb) => this.port.drain(cb));
  }

  onData(listener: (chunk: Uint8Array) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Walk away from a port whose device is rebooting, WITHOUT closing it.
   *
   * ## Why this exists, and what is actually known about it here
   *
   * In the browser this is not a nicety: `docs/m2-hardware-validation.md`
   * records that calling `cancel()`/`close()` on a Web Serial port whose device
   * is mid-re-enumeration wedges Chrome browser-wide on macOS, which is why
   * `WebSerialTransport.abandon()` performs no serial calls at all. Every heliup
   * flow that reboots an FC — the Rotorflight CLI's `exit`, `save` and `dfu` —
   * reaches for it.
   *
   * **Those semantics are a fact about Chrome's serial service, and NOTHING
   * here has verified that they transfer to node-serialport.** A libuv poller
   * over a tty fd is a different stack with different failure modes; it may be
   * perfectly safe to `close()` a re-enumerating device under node, in which
   * case this method is merely wasteful, or it may hang the same way, in which
   * case it is load-bearing. It has never been run against a real FC. Until it
   * has, this does the conservative thing — the same thing the browser does —
   * because the failure it is avoiding is much worse than the leak it causes.
   *
   * The leak: the fd stays open. That is survivable for a CLI that is about to
   * exit, and `unref()` is called where the port offers one so a dangling
   * handle cannot hold the event loop open past the last command.
   */
  abandon(): void {
    this.pump?.stop();
    this.abandoned = true;
    this.open_ = false;
    this.listeners.clear();
    // Pure bookkeeping in this process: no ioctl, no close, nothing that
    // reaches a device that may be halfway through re-enumerating. The pump
    // stop is bookkeeping too — its next poll simply never runs; nothing
    // touches the fd on the way out.
    this.port.removeAllListeners();
    this.port.unref?.();
  }
}

/**
 * This host cannot enumerate its serial ports at all.
 *
 * A real and unremarkable state rather than a bug: node-serialport shells out
 * to `udevadm` on Linux, so a container, a minimal image or a locked-down
 * sandbox answers with `ENOENT` and no list. That is NOT the same as "there are
 * no ports" — a device may be sitting at a path heliup simply cannot discover —
 * and reporting it as an empty list would tell the operator to plug something
 * in that is already plugged in. Naming the port with `--port` works fine in
 * every one of these environments, so the remedy is always available.
 */
export class SerialPortListError extends Error {
  constructor(cause: unknown) {
    super(
      `this host cannot enumerate serial ports (${cause instanceof Error ? cause.message : String(cause)}). ` +
        'That is a limitation of the environment, not a statement about what is connected — ' +
        'name the device with --port and heliup will talk to it.',
    );
    this.name = 'SerialPortListError';
  }
}

/**
 * Every serial device the host can see.
 *
 * heliup does not filter by USB VID/PID: a Rotorflight FC is whatever board the
 * operator soldered, and a filter that guesses wrong hides the only port that
 * would have worked. The caller picks, or refuses when the pick is ambiguous.
 */
export async function listSerialPorts(): Promise<readonly SerialPortCandidate[]> {
  const { SerialPort } = await import('serialport');
  let ports;
  try {
    ports = await SerialPort.list();
  } catch (error) {
    throw new SerialPortListError(error);
  }
  return ports.map((port) => ({
    path: port.path,
    ...(port.manufacturer !== undefined ? { manufacturer: port.manufacturer } : {}),
    ...(port.vendorId !== undefined ? { vendorId: port.vendorId } : {}),
    ...(port.productId !== undefined ? { productId: port.productId } : {}),
    ...(port.serialNumber !== undefined ? { serialNumber: port.serialNumber } : {}),
  }));
}

export interface OpenSerialOptions {
  readonly path: string;
  readonly baudRate?: number;
}

/** How often the darwin read pump retries an empty port. See {@link pumpReads}. */
const READ_PUMP_POLL_MS = 5;

export interface ReadPump {
  stop(): void;
}

/**
 * Deliver a port's bytes by polling a non-blocking read, instead of trusting
 * the binding's own poller.
 *
 * ## Why this exists — found on the FIRST hardware contact, 2026-08-07
 *
 * On macOS, node-serialport's read path never woke for a Rotorflight FC on
 * USB CDC (`/dev/cu.usbmodem*`): the FC's MSP reply sat in the driver until
 * the NEXT write syscall poked the file descriptor, so every request timed
 * out having already been answered. The kernel event mechanism the binding's
 * poller relies on is unreliable for character devices on macOS — the same
 * reason libuv's own tty handling avoids it — and nothing about heliup's
 * traffic pattern (write one frame, wait for the reply) ever issues the
 * second syscall that would mask the defect. A 5 ms retry loop on `EAGAIN`
 * costs nothing a bench notices and turns the reply latency from "whenever
 * the next command happens to be sent" into one poll interval.
 *
 * The reader is injected so the loop is testable without hardware; the fs
 * half lives in {@link openSerialPort}, beside the rest of the real-port
 * plumbing.
 */
export function pumpReads(options: {
  /** Non-blocking read: bytes, `'EAGAIN'` for an empty port, or a throw. */
  readonly read: () => Promise<Uint8Array | 'EAGAIN'>;
  readonly deliver: (chunk: Uint8Array) => void;
  /** A read error ends the pump; the port's own close/error events carry on. */
  readonly onError?: (error: unknown) => void;
  readonly pollMs?: number;
  /** Injectable clock for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}): ReadPump {
  const pollMs = options.pollMs ?? READ_PUMP_POLL_MS;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        // A dangling pump must not hold the process open past the last
        // command — same rule as `abandon()`'s unref.
        if (typeof timer === 'object' && 'unref' in timer) timer.unref();
      }));
  let stopped = false;
  void (async (): Promise<void> => {
    while (!stopped) {
      let result: Uint8Array | 'EAGAIN';
      try {
        result = await options.read();
      } catch (error) {
        if (!stopped) options.onError?.(error);
        return;
      }
      if (stopped) return;
      if (result === 'EAGAIN') await sleep(pollMs);
      else if (result.length > 0) options.deliver(result);
    }
  })();
  return {
    stop(): void {
      stopped = true;
    },
  };
}

/**
 * Open a real serial port and hand back a transport over it.
 *
 * The ONE place `serialport` is imported, and it is imported dynamically: the
 * package carries a native binding, and a command that never touches a port
 * (`fleet`, `baselines`, `snapshot list`) must not fail to start because the
 * prebuild for this platform is missing.
 *
 * DTR/RTS are asserted explicitly after open. A CDC device is entitled to
 * hold its data until the host raises DTR, Chrome's Web Serial does exactly
 * this on connect, and the resting state heliup wants is asserted anyway —
 * dropping DTR is the CLI passthrough's exit signal, not its idle state.
 */
export async function openSerialPort(options: OpenSerialOptions): Promise<NodeSerialTransport> {
  const { SerialPort } = await import('serialport');
  const port = new SerialPort({
    path: options.path,
    baudRate: options.baudRate ?? DEFAULT_BAUD_RATE,
    autoOpen: false,
  });
  // The casts in this file, both on `SerialPort`: it satisfies the interface
  // above through EventEmitter's `(...args: any[])` overloads (which would
  // make every listener's parameter `any` if let loose), and its binding —
  // which holds the file descriptor the darwin read pump needs — is not part
  // of its public typings.
  const raw = port as unknown as NodeSerialPortLike;
  const pumped = process.platform === 'darwin';
  const transport = new NodeSerialTransport(pumped ? withoutStreamReads(raw) : raw, options.path);
  await transport.open();
  await new Promise<void>((resolve) => {
    port.set({ dtr: true, rts: true }, () => resolve());
  });
  if (pumped) {
    const fd = (port as unknown as { port?: { fd?: number } }).port?.fd;
    if (typeof fd === 'number') {
      const { read } = await import('node:fs');
      const scratch = Buffer.alloc(4096);
      const pump = pumpReads({
        read: () =>
          new Promise((resolve, reject) => {
            read(fd, scratch, 0, scratch.length, null, (error, bytesRead) => {
              if (error !== null && error !== undefined) {
                if ((error as NodeJS.ErrnoException).code === 'EAGAIN') resolve('EAGAIN');
                else reject(error);
              } else {
                // A COPY — the scratch buffer is reused by the very next read.
                resolve(Uint8Array.prototype.slice.call(scratch, 0, bytesRead));
              }
            });
          }),
        deliver: (chunk) => transport.deliverPumped(chunk),
        // The pump ending on a read error is not itself a link failure — the
        // port's own 'close'/'error' events still mark the transport dead.
        onError: () => undefined,
      });
      transport.adoptPump(pump);
    }
  }
  return transport;
}

/**
 * The port with its OWN read path amputated — 'data' registrations are
 * swallowed, so the stream never enters flowing mode and never issues a
 * binding read.
 *
 * This is load-bearing, not tidiness, and it was found the expensive way: a
 * merely-ignored stream still PARKS a read against the descriptor the moment
 * a 'data' listener attaches, and that parked read completes whenever a write
 * syscall happens to wake the broken poller — consuming the FC's reply into
 * a paused stream's internal buffer where nothing will ever look. The pump
 * then polls an empty descriptor forever. On real hardware that presented as
 * MSP timing out with the reply provably sent; pausing after the fact cannot
 * recall a read already in flight, so the listener must never attach at all.
 */
function withoutStreamReads(port: NodeSerialPortLike): NodeSerialPortLike {
  return {
    get isOpen(): boolean {
      return port.isOpen;
    },
    open: (cb) => port.open(cb),
    close: (cb) => port.close(cb),
    write: (data, cb) => port.write(data, cb),
    drain: (cb) => port.drain(cb),
    on(event: 'data' | 'close' | 'error', listener: never): unknown {
      if (event === 'data') return undefined;
      if (event === 'close') return port.on(event, listener as () => void);
      return port.on(event, listener as (error: Error) => void);
    },
    removeAllListeners: (event) => port.removeAllListeners(event),
    pause: () => port.pause?.(),
    unref: () => port.unref?.(),
  };
}
