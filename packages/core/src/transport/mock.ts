// SPDX-License-Identifier: GPL-3.0-only

import { TransportClosedError, type SerialTransport, type Unsubscribe } from './serial.js';
import type { DfuDeviceInfo, DfuDownloadOptions, DfuTransport } from './dfu.js';
import type { SdEntry, SdVolume } from './storage.js';

export interface MockSerialOptions {
  /** Split outgoing deliveries into chunks of this size to exercise reassembly. */
  readonly chunkSize?: number;
}

/**
 * In-memory serial link. `pair()` returns two connected ends (host, device):
 * bytes written to one end arrive at the other end's listeners on a microtask,
 * so tests stay deterministic without timers.
 */
export class MockSerialTransport implements SerialTransport {
  private listeners = new Set<(chunk: Uint8Array) => void>();
  private peer: MockSerialTransport | undefined;
  private open_ = false;
  /** Every write made on this end, for assertions. */
  readonly written: Uint8Array[] = [];

  constructor(private readonly options: MockSerialOptions = {}) {}

  static pair(options: MockSerialOptions = {}): [MockSerialTransport, MockSerialTransport] {
    const a = new MockSerialTransport(options);
    const b = new MockSerialTransport(options);
    a.peer = b;
    b.peer = a;
    a.open_ = true;
    b.open_ = true;
    return [a, b];
  }

  get isOpen(): boolean {
    return this.open_;
  }

  async open(): Promise<void> {
    this.open_ = true;
  }

  async close(): Promise<void> {
    this.open_ = false;
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.open_) throw new TransportClosedError('write');
    this.written.push(data.slice());
    const peer = this.peer;
    if (peer) peer.deliver(data.slice());
  }

  /** Push bytes into this end's listeners, as if the far side had written them. */
  inject(data: Uint8Array): void {
    this.deliver(data.slice());
  }

  /** Fan data out to this end's own listeners, one microtask per chunk. */
  private deliver(data: Uint8Array): void {
    if (data.length === 0) return;
    const chunkSize = this.options.chunkSize ?? data.length;
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.length));
      void Promise.resolve().then(() => this.fanOut(chunk));
    }
  }

  private fanOut(chunk: Uint8Array): void {
    for (const listener of this.listeners) listener(chunk);
  }

  onData(listener: (chunk: Uint8Array) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export class MockDfuTransport implements DfuTransport {
  readonly flashed: Uint8Array[] = [];
  connected = false;
  leftDfu = false;

  constructor(
    private readonly info: DfuDeviceInfo = { vendorId: 0x0483, productId: 0xdf11 },
    private readonly failOnDownload = false,
  ) {}

  async connect(): Promise<DfuDeviceInfo> {
    this.connected = true;
    return this.info;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async download(image: Uint8Array, options?: DfuDownloadOptions): Promise<void> {
    if (this.failOnDownload) throw new Error('mock DFU download failure');
    options?.onProgress?.({ bytesTransferred: image.length, totalBytes: image.length });
    this.flashed.push(image.slice());
  }

  async leaveDfu(): Promise<void> {
    this.leftDfu = true;
  }
}

function normalize(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

function parentOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

/** In-memory SD card volume. */
export class MemorySdVolume implements SdVolume {
  private readonly files = new Map<string, Uint8Array>();
  private readonly dirs = new Set<string>(['']);

  async list(path: string): Promise<SdEntry[]> {
    const dir = normalize(path);
    if (!this.dirs.has(dir)) throw new Error(`no such directory: "${path}"`);
    const prefix = dir === '' ? '' : `${dir}/`;
    const names = new Map<string, SdEntry>();
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (!rest.includes('/')) names.set(rest, { name: rest, kind: 'file' });
    }
    for (const d of this.dirs) {
      if (d === '' || !d.startsWith(prefix)) continue;
      const rest = d.slice(prefix.length);
      if (rest !== '' && !rest.includes('/')) names.set(rest, { name: rest, kind: 'dir' });
    }
    return [...names.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async read(path: string): Promise<Uint8Array> {
    const file = this.files.get(normalize(path));
    if (!file) throw new Error(`no such file: "${path}"`);
    return file.slice();
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const file = normalize(path);
    await this.mkdirp(parentOf(file));
    this.files.set(file, data.slice());
  }

  async mkdirp(path: string): Promise<void> {
    const dir = normalize(path);
    if (dir === '') return;
    const parts = dir.split('/');
    let current = '';
    for (const part of parts) {
      current = current === '' ? part : `${current}/${part}`;
      this.dirs.add(current);
    }
  }

  async remove(path: string): Promise<void> {
    const target = normalize(path);
    if (this.files.delete(target)) return;
    if (this.dirs.has(target)) {
      const prefix = `${target}/`;
      for (const file of [...this.files.keys()]) {
        if (file.startsWith(prefix)) this.files.delete(file);
      }
      for (const dir of [...this.dirs]) {
        if (dir === target || dir.startsWith(prefix)) this.dirs.delete(dir);
      }
      return;
    }
    throw new Error(`no such file or directory: "${path}"`);
  }

  async exists(path: string): Promise<boolean> {
    const target = normalize(path);
    return this.files.has(target) || this.dirs.has(target);
  }
}
