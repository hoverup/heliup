// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { TransportClosedError } from './serial.js';
import { MemorySdVolume, MockDfuTransport, MockSerialTransport } from './mock.js';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    void Promise.resolve().then(() => resolve());
  });
}

describe('MockSerialTransport', () => {
  it('delivers writes to the paired end', async () => {
    const [a, b] = MockSerialTransport.pair();
    const received: number[] = [];
    b.onData((chunk) => received.push(...chunk));
    await a.write(Uint8Array.from([1, 2, 3]));
    await flushMicrotasks();
    expect(received).toEqual([1, 2, 3]);
    expect(a.written).toHaveLength(1);
  });

  it('fragments deliveries when chunkSize is set', async () => {
    const [a, b] = MockSerialTransport.pair({ chunkSize: 2 });
    const chunks: number[][] = [];
    b.onData((chunk) => chunks.push([...chunk]));
    await a.write(Uint8Array.from([1, 2, 3, 4, 5]));
    await flushMicrotasks();
    expect(chunks).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('throws on write after close and supports unsubscribe', async () => {
    const [a, b] = MockSerialTransport.pair();
    const seen: number[] = [];
    const unsubscribe = b.onData((chunk) => seen.push(...chunk));
    unsubscribe();
    await a.write(Uint8Array.from([9]));
    await flushMicrotasks();
    expect(seen).toEqual([]);
    await a.close();
    await expect(a.write(Uint8Array.from([1]))).rejects.toThrow(TransportClosedError);
  });

  it('injects data into an unpaired transport', async () => {
    const solo = new MockSerialTransport();
    await solo.open();
    const seen: number[] = [];
    solo.onData((chunk) => seen.push(...chunk));
    solo.inject(Uint8Array.from([7, 8]));
    await flushMicrotasks();
    expect(seen).toEqual([7, 8]);
  });
});

describe('MockDfuTransport', () => {
  it('records flashed images and progress', async () => {
    const dfu = new MockDfuTransport();
    await dfu.connect();
    const progress: number[] = [];
    await dfu.download(Uint8Array.from([1, 2, 3]), {
      onProgress: (p) => progress.push(p.bytesTransferred),
    });
    await dfu.leaveDfu();
    expect(dfu.flashed).toHaveLength(1);
    expect(progress).toEqual([3]);
    expect(dfu.leftDfu).toBe(true);
  });
});

describe('MemorySdVolume', () => {
  it('writes, reads, lists and removes files with implicit directories', async () => {
    const sd = new MemorySdVolume();
    await sd.write('/SCRIPTS/RF2/main.lua', Uint8Array.from([1]));
    await sd.write('SCRIPTS/RF2/lib/util.lua', Uint8Array.from([2]));
    expect(await sd.exists('SCRIPTS/RF2')).toBe(true);
    expect(await sd.list('SCRIPTS/RF2')).toEqual([
      { name: 'lib', kind: 'dir' },
      { name: 'main.lua', kind: 'file' },
    ]);
    expect([...(await sd.read('SCRIPTS/RF2/main.lua'))]).toEqual([1]);
    await sd.remove('SCRIPTS/RF2');
    expect(await sd.exists('SCRIPTS/RF2')).toBe(false);
    expect(await sd.exists('SCRIPTS')).toBe(true);
    await expect(sd.read('SCRIPTS/RF2/main.lua')).rejects.toThrow('no such file');
  });

  it('errors on listing a missing directory', async () => {
    const sd = new MemorySdVolume();
    await expect(sd.list('nope')).rejects.toThrow('no such directory');
  });
});
