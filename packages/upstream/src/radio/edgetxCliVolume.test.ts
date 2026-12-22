// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockSerialTransport, canonicalPath, mapWithConcurrency } from '@heliup/core';
import {
  EDGETX_CLI_FPUT_MAX,
  EdgeTxCliVolumeError,
  EdgeTxSerialSdVolume,
  probeEdgeTxFileAccess,
} from './edgetxCliVolume.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToLowerHex(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i++) {
    out += data[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

interface MockEdgeTxCliOptions {
  readonly fileAccess?: boolean;
  readonly echo?: boolean;
  readonly chunkedPrompt?: boolean;
  readonly files?: Record<string, string | Uint8Array>;
  readonly dirs?: readonly string[];
}

class MockEdgeTxCliFs {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(['']);
  readonly commands: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  private buffer: Uint8Array = new Uint8Array(0);
  private pendingPut: { path: string; offset: number; len: number } | undefined;
  private readonly stop: () => void;
  private readonly fileAccess: boolean;
  private readonly echo: boolean;
  private readonly chunkedPrompt: boolean;

  constructor(
    private readonly device: MockSerialTransport,
    options: MockEdgeTxCliOptions = {},
  ) {
    this.fileAccess = options.fileAccess ?? true;
    this.echo = options.echo ?? true;
    this.chunkedPrompt = options.chunkedPrompt ?? false;

    for (const dir of options.dirs ?? []) {
      this.addDir(dir);
    }
    for (const [path, value] of Object.entries(options.files ?? {})) {
      const canonical = canonicalPath(path);
      const parts = canonical.split('/');
      parts.pop();
      if (parts.length > 0) this.addDir(parts.join('/'));
      this.files.set(canonical, typeof value === 'string' ? encoder.encode(value) : value.slice());
    }

    this.stop = this.device.onData((chunk) => {
      this.buffer = concat(this.buffer, chunk);
      this.drain();
    });
  }

  private addDir(path: string): void {
    const canonical = canonicalPath(path);
    if (canonical === '') return;
    let current = '';
    for (const seg of canonical.split('/')) {
      current = current === '' ? seg : `${current}/${seg}`;
      this.dirs.add(current);
    }
  }

  private findDirKey(path: string): string | undefined {
    const target = canonicalPath(path).toUpperCase();
    for (const dir of this.dirs) {
      if (dir.toUpperCase() === target) return dir;
    }
    return undefined;
  }

  private findFileKey(path: string): string | undefined {
    const target = canonicalPath(path).toUpperCase();
    for (const file of this.files.keys()) {
      if (file.toUpperCase() === target) return file;
    }
    return undefined;
  }

  private reply(text: string): void {
    if (this.chunkedPrompt && text.endsWith('\r\n> ')) {
      const body = text.slice(0, -2);
      void this.device.write(encoder.encode(body));
      setTimeout(() => {
        void this.device.write(encoder.encode('> '));
      }, 2);
      return;
    }
    void this.device.write(encoder.encode(text));
  }

  private drain(): void {
    while (true) {
      if (this.pendingPut !== undefined) {
        const { path, offset, len } = this.pendingPut;
        if (this.buffer.length < len) return;
        const payload = this.buffer.subarray(0, len);
        this.buffer = this.buffer.subarray(len);
        this.pendingPut = undefined;
        this.applyPut(path, offset, payload);
        continue;
      }

      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) return;
      const lineBytes = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      const line = decoder.decode(lineBytes).replace(/\r$/, '');
      this.handleLine(line);
    }
  }

  private applyPut(rawPath: string, offset: number, data: Uint8Array): void {
    const canonical = canonicalPath(rawPath);
    const parentParts = canonical.split('/');
    parentParts.pop();
    const parent = parentParts.join('/');
    if (this.findDirKey(parent) === undefined) {
      this.reply('ERR 5\r\n> ');
      return;
    }
    const existingKey = this.findFileKey(canonical);
    const targetKey = existingKey ?? canonical;
    if (offset === 0) {
      this.files.set(targetKey, data.slice());
    } else {
      const existing = this.files.get(targetKey) ?? new Uint8Array(0);
      const merged = new Uint8Array(Math.max(existing.length, offset + data.length));
      merged.set(existing, 0);
      merged.set(data, offset);
      this.files.set(targetKey, merged);
    }
    this.reply(`OK ${data.length}\r\n> `);
  }

  private handleLine(line: string): void {
    this.inFlight += 1;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    this.commands.push(line);

    const prefix = this.echo ? `${line}\r\n` : '';
    const finish = (body: string): void => {
      this.inFlight -= 1;
      this.reply(`${prefix}${body}\r\n> `);
    };

    if (line === 'help fput') {
      if (this.fileAccess) {
        finish('fput <path> <offset> <len> (then <len> raw bytes)');
      } else {
        finish('Invalid command "fput"');
      }
      return;
    }

    if (line.startsWith('lsl ')) {
      const rawDir = line.slice(4);
      const dirKey = this.findDirKey(rawDir);
      if (dirKey === undefined) {
        finish(`lsl: Invalid directory "${rawDir}"`);
        return;
      }
      const out: string[] = [];
      const prefixSlash = dirKey === '' ? '' : `${dirKey}/`;
      for (const dir of this.dirs) {
        if (dir === '' || !dir.startsWith(prefixSlash)) continue;
        const rest = dir.slice(prefixSlash.length);
        if (rest === '' || rest.includes('/')) continue;
        out.push(`d 0 ${rest}`);
      }
      for (const [file, data] of this.files) {
        if (!file.startsWith(prefixSlash)) continue;
        const rest = file.slice(prefixSlash.length);
        if (rest === '' || rest.includes('/')) continue;
        out.push(`f ${data.length} ${rest}`);
      }
      finish(out.join('\r\n'));
      return;
    }

    if (line.startsWith('fread ')) {
      const parts = line.split(' ');
      const rawPath = parts[1] ?? '';
      const offset = Number(parts[2] ?? '0');
      const len = Number(parts[3] ?? '0');
      const fileKey = this.findFileKey(rawPath);
      if (fileKey === undefined) {
        finish(`fread: File not found "${rawPath}"`);
        return;
      }
      const data = this.files.get(fileKey)!;
      const slice = data.subarray(offset, Math.min(offset + len, data.length));
      finish(slice.length === 0 ? 'OK ' : `OK ${bytesToLowerHex(slice)}`);
      return;
    }

    if (line.startsWith('fput ')) {
      const parts = line.split(' ');
      const rawPath = parts[1] ?? '';
      const offset = Number(parts[2] ?? '0');
      const len = Number(parts[3] ?? '0');
      if (len > EDGETX_CLI_FPUT_MAX) {
        finish('ERR 1');
        return;
      }
      if (len === 0) {
        if (this.echo) {
          void this.device.write(encoder.encode(prefix));
        }
        this.inFlight -= 1;
        this.applyPut(rawPath, offset, new Uint8Array(0));
        return;
      }
      if (this.echo) {
        void this.device.write(encoder.encode(prefix));
      }
      this.inFlight -= 1;
      this.pendingPut = { path: rawPath, offset, len };
      return;
    }

    if (line.startsWith('mkdir ')) {
      const rawDir = line.slice(6);
      if (this.findDirKey(rawDir) !== undefined) {
        finish('ERR 8');
        return;
      }
      this.dirs.add(canonicalPath(rawDir));
      finish('OK');
      return;
    }

    if (line.startsWith('rm ')) {
      const rawPath = line.slice(3);
      const fileKey = this.findFileKey(rawPath);
      if (fileKey !== undefined) {
        this.files.delete(fileKey);
        finish('OK');
        return;
      }
      const dirKey = this.findDirKey(rawPath);
      if (dirKey !== undefined) {
        const prefixSlash = `${dirKey}/`;
        for (const f of this.files.keys()) {
          if (f.startsWith(prefixSlash)) {
            finish('ERR 1');
            return;
          }
        }
        for (const d of this.dirs) {
          if (d.startsWith(prefixSlash)) {
            finish('ERR 1');
            return;
          }
        }
        this.dirs.delete(dirKey);
        finish('OK');
        return;
      }
      finish('ERR 4');
      return;
    }

    finish(`Invalid command "${line}"`);
  }

  dispose(): void {
    this.stop();
  }
}

describe('probeEdgeTxFileAccess', () => {
  it('returns true when help fput describes the raw bytes protocol', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, { fileAccess: true });
    try {
      await expect(probeEdgeTxFileAccess(host, { timeoutMs: 200 })).resolves.toBe(true);
    } finally {
      mock.dispose();
    }
  });

  it('returns false when help fput replies Invalid command', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, { fileAccess: false });
    try {
      await expect(probeEdgeTxFileAccess(host, { timeoutMs: 200 })).resolves.toBe(false);
    } finally {
      mock.dispose();
    }
  });

  it('ignores a stray leading prompt before the reply arrives', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, { fileAccess: true });
    try {
      await device.write(encoder.encode('> '));
      await expect(probeEdgeTxFileAccess(host, { timeoutMs: 200 })).resolves.toBe(true);
    } finally {
      mock.dispose();
    }
  });

  it('returns false on timeout when the device is silent', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(probeEdgeTxFileAccess(host, { timeoutMs: 40 })).resolves.toBe(false);
  });
});

describe('EdgeTxSerialSdVolume', () => {
  it('lists directories, handles missing directories as empty, and caches listings', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, {
      files: {
        'RADIO/radio.yml': 'semver: 3.0.0\r\nboard: tx15\r\n',
        'SCRIPTS/RF2/rf2.lua': 'luaVersion = "2.3.0"\n',
      },
    });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      const root1 = await vol.list('');
      expect(root1.map((e) => `${e.kind}:${e.name}`).sort()).toEqual(['dir:RADIO', 'dir:SCRIPTS']);

      // Second list hits the cache and sends no extra CLI command.
      const before = mock.commands.length;
      const root2 = await vol.list('/');
      expect(root2).toEqual(root1);
      expect(mock.commands.length).toBe(before);

      // Mutating the returned array must not corrupt the cache.
      root2.push({ name: 'FAKE', kind: 'file' });
      expect(await vol.list('')).toHaveLength(2);

      // Missing directory lists as [].
      expect(await vol.list('MISSING')).toEqual([]);
      expect(await vol.exists('RADIO/radio.yml')).toBe(true);
      expect(await vol.exists('radio/RADIO.YML')).toBe(true);
      expect(await vol.exists('RADIO/nope.yml')).toBe(false);
      expect(await vol.exists('')).toBe(true);
    } finally {
      mock.dispose();
    }
  });

  it('writes and reads multi-chunk files (> 4096 bytes) accurately', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 127 });
    const mock = new MockEdgeTxCliFs(device, { chunkedPrompt: true });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      const payload = new Uint8Array(EDGETX_CLI_FPUT_MAX * 2 + 1234);
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (i * 37 + 13) & 0xff;
      }
      await vol.write('SCRIPTS/RF2/big.bin', payload);

      const fputCmds = mock.commands.filter((c) => c.startsWith('fput '));
      expect(fputCmds).toEqual([
        `fput /SCRIPTS/RF2/big.bin 0 ${EDGETX_CLI_FPUT_MAX}`,
        `fput /SCRIPTS/RF2/big.bin ${EDGETX_CLI_FPUT_MAX} ${EDGETX_CLI_FPUT_MAX}`,
        `fput /SCRIPTS/RF2/big.bin ${EDGETX_CLI_FPUT_MAX * 2} 1234`,
      ]);

      const readBack = await vol.read('SCRIPTS/RF2/big.bin');
      expect(readBack).toEqual(payload);

      const freadCmds = mock.commands.filter((c) => c.startsWith('fread '));
      expect(freadCmds).toEqual([
        `fread /SCRIPTS/RF2/big.bin 0 ${EDGETX_CLI_FPUT_MAX}`,
        `fread /SCRIPTS/RF2/big.bin ${EDGETX_CLI_FPUT_MAX} ${EDGETX_CLI_FPUT_MAX}`,
        `fread /SCRIPTS/RF2/big.bin ${EDGETX_CLI_FPUT_MAX * 2} ${EDGETX_CLI_FPUT_MAX}`,
        `fread /SCRIPTS/RF2/big.bin ${EDGETX_CLI_FPUT_MAX * 2 + 1234} ${EDGETX_CLI_FPUT_MAX}`,
      ]);

      // Parent dir listing cache was invalidated by write.
      expect(await vol.list('SCRIPTS/RF2')).toEqual([{ name: 'big.bin', kind: 'file' }]);
    } finally {
      mock.dispose();
    }
  });

  it('writes and reads 0-byte files and tolerates FR_EXIST on mkdirp', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, { dirs: ['HELIUP'] });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      await vol.mkdirp('HELIUP');
      await vol.write('HELIUP/radio-a1b2c3d4', new Uint8Array(0));
      expect(mock.commands).toContain('fput /HELIUP/radio-a1b2c3d4 0 0');
      expect(await vol.read('HELIUP/radio-a1b2c3d4')).toEqual(new Uint8Array(0));
      expect(await vol.list('HELIUP')).toEqual([{ name: 'radio-a1b2c3d4', kind: 'file' }]);
    } finally {
      mock.dispose();
    }
  });

  it('throws EdgeTxCliVolumeError when reading a missing file', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device);
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      await expect(vol.read('RADIO/missing.yml')).rejects.toBeInstanceOf(EdgeTxCliVolumeError);
    } finally {
      mock.dispose();
    }
  });

  it('recursively removes directories and invalidates cached listings', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, {
      files: {
        'SCRIPTS/RF2/rf2.lua': 'luaVersion = "2.3.0"\n',
        'SCRIPTS/RF2/COMPILE/scripts.lua': 'return {}\n',
        'SCRIPTS/TOOLS/rf2.lua': 'return {}\n',
      },
    });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      // Populate caches.
      expect(await vol.list('SCRIPTS')).toHaveLength(2);
      expect(await vol.list('SCRIPTS/RF2')).toHaveLength(2);
      expect(await vol.list('SCRIPTS/RF2/COMPILE')).toHaveLength(1);

      await vol.remove('SCRIPTS/RF2');

      expect(await vol.exists('SCRIPTS/RF2')).toBe(false);
      expect(await vol.list('SCRIPTS')).toEqual([{ name: 'TOOLS', kind: 'dir' }]);
      expect(await vol.list('SCRIPTS/RF2')).toEqual([]);
      expect(await vol.exists('SCRIPTS/TOOLS/rf2.lua')).toBe(true);

      // Removing a missing entry is a no-op.
      await expect(vol.remove('SCRIPTS/NOPE')).resolves.toBeUndefined();
    } finally {
      mock.dispose();
    }
  });

  it('serializes concurrent Promise.all / mapWithConcurrency reads cleanly', async () => {
    const [host, device] = MockSerialTransport.pair();
    const files: Record<string, string> = {};
    for (let i = 0; i < 16; i++) {
      files[`SCRIPTS/RF2/mod${i}.lua`] = `-- module ${i}\n`;
    }
    const mock = new MockEdgeTxCliFs(device, { files, echo: false });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      const names = Object.keys(files);
      const results = await mapWithConcurrency(names, 12, async (path) => ({
        path,
        text: decoder.decode(await vol.read(path)),
      }));
      expect(mock.maxInFlight).toBe(1);
      for (let i = 0; i < names.length; i++) {
        expect(results[i]).toEqual({
          path: names[i],
          text: files[names[i]!]!,
        });
      }

      // Concurrent exists() calls hit a single cached lsl after the first call.
      const before = mock.commands.length;
      const flags = await Promise.all(names.map((name) => vol.exists(name)));
      expect(flags.every(Boolean)).toBe(true);
      expect(mock.commands.length - before).toBe(1);
    } finally {
      mock.dispose();
    }
  });

  it('recovers its queue after a failed command', async () => {
    const [host, device] = MockSerialTransport.pair();
    const mock = new MockEdgeTxCliFs(device, {
      files: { 'RADIO/radio.yml': 'board: tx15\n' },
    });
    const vol = new EdgeTxSerialSdVolume(host);
    try {
      const [bad, good] = await Promise.allSettled([
        vol.read('RADIO/nope.yml'),
        vol.read('RADIO/radio.yml'),
      ]);
      expect(bad.status).toBe('rejected');
      expect(good.status).toBe('fulfilled');
      if (good.status === 'fulfilled') {
        expect(decoder.decode(good.value)).toBe('board: tx15\n');
      }
    } finally {
      mock.dispose();
    }
  });
});
