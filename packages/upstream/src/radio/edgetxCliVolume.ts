// SPDX-License-Identifier: GPL-3.0-only

/**
 * EdgeTX USB VCP serial file access (`CLI_FILE_ACCESS`) as an {@link SdVolume}.
 *
 * Wire protocol verified against `EdgeTX/edgetx` `v3.0.0-rc1`
 * `radio/src/cli.cpp:430-586`:
 *
 *   - `help fput\n`
 *       → `fput <path> <offset> <len> (then <len> raw bytes)` when compiled in,
 *         or `Invalid command "fput"` otherwise.
 *   - `lsl <dir>\n`
 *       → lines of `<d|f> <size> <name>`, followed by `> ` prompt.
 *         On missing dir: `lsl: Invalid directory "..."`.
 *   - `fread <path> <offset> <len>\n` (`len <= 4096`)
 *       → `OK <lowercase-hex>\r\n> ` (empty hex = EOF).
 *         On missing file: `fread: File not found "..."`.
 *   - `fput <path> <offset> <len>\n` + `<len>` raw bytes (`len <= 4096`)
 *       → `OK <len>\r\n> ` (or `ERR ...`). `offset === 0` creates/truncates.
 *   - `rm <path>\n`
 *       → `OK\r\n> ` (or `ERR ...`).
 *   - `mkdir <path>\n`
 *       → `OK\r\n> ` (or `ERR 8` / `FR_EXIST` when the directory already exists).
 *
 * Because the EdgeTX CLI is single-threaded and line-oriented over one serial
 * stream, all operations are serialized through an internal promise queue, and
 * directory listings are cached (invalidated on `mkdir`/`write`/`remove`) so
 * callers such as `inspectLuaSuite` stay fast even with high concurrency.
 */

import {
  canonicalPath,
  errorMessage,
  foldPath,
  type SdEntry,
  type SdVolume,
  type SerialTransport,
} from '@heliup/core';
import type { EdgeTxProbeOptions } from '../passthrough/edgetxPassthrough.js';
import {
  EdgeTxCliSession,
  concatBytes,
  hasEdgeTxPrompt,
} from './edgetxCliSession.js';

export const EDGETX_CLI_FPUT_MAX = 4096;

const DEFAULT_TIMEOUT_MS = 5000;
const LSL_LINE_PATTERN = /^([df])\s+(\d+)\s+(.+)$/;
const OK_PATTERN = /^OK(?:\s|$)/;
const FR_EXIST_PATTERN = /^ERR\s+8(?:\s|$)/;
const FR_NOT_FOUND_PATTERN = /^ERR\s+[45](?:\s|$)/;

export class EdgeTxCliVolumeError extends Error {
  constructor(
    readonly pathOrCommand: string,
    detail: string,
  ) {
    super(`EdgeTX CLI SD "${pathOrCommand}": ${detail}`);
    this.name = 'EdgeTxCliVolumeError';
  }
}

export interface EdgeTxCliVolumeOptions {
  /** Idle timeout per CLI command in ms (default `5000`). */
  readonly timeoutMs?: number;
  /** Optional log callback. */
  readonly onLog?: (message: string) => void;
}

function normalizeEdgeTxPath(path: string): string {
  const canonical = canonicalPath(path);
  return canonical === '' ? '/' : `/${canonical}`;
}

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const canonical = canonicalPath(path);
  if (canonical === '') {
    throw new EdgeTxCliVolumeError(path, 'is not a file or entry path');
  }
  const slash = canonical.lastIndexOf('/');
  if (slash === -1) return { dir: '', name: canonical };
  return { dir: canonical.slice(0, slash), name: canonical.slice(slash + 1) };
}

function matchesFileAccessHelp(output: string): boolean {
  if (output.includes('Invalid command')) return false;
  return output.includes('fput <path>') || output.includes('raw bytes');
}

function parseHexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

function parseHexBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean === '') return new Uint8Array(0);
  if (clean.length % 2 !== 0) {
    throw new Error(`odd-length hex payload (${clean.length} chars)`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = parseHexNibble(clean.charCodeAt(i * 2));
    const lo = parseHexNibble(clean.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) {
      throw new Error(`invalid hex character at offset ${i * 2}`);
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/**
 * Probe whether an EdgeTX CLI link supports `CLI_FILE_ACCESS` by sending
 * `help fput\n` and checking for the `fput <path>` / `raw bytes` help output
 * (and not `Invalid command`).
 */
export async function probeEdgeTxFileAccess(
  transport: SerialTransport,
  options: EdgeTxProbeOptions = {},
): Promise<boolean> {
  const log = options.onLog ?? ((): void => undefined);
  const session = new EdgeTxCliSession(transport, { onLog: log });
  return session.runProbe<boolean>('help fput', {
    timeoutMs: options.timeoutMs ?? 500,
    logLabel: 'EdgeTX CLI probe> help fput',
    onOutput: (output) => {
      // Require at least one newline so a stray `> ` prompt from a preceding
      // command cannot terminate the probe prematurely.
      if (!hasEdgeTxPrompt(output)) return { done: false };
      const supported = matchesFileAccessHelp(output);
      if (supported) log('EdgeTX CLI< CLI_FILE_ACCESS supported');
      return { done: true, value: supported };
    },
    onTimeout: (finalOutput) => {
      const supported = matchesFileAccessHelp(finalOutput);
      if (supported) log('EdgeTX CLI< CLI_FILE_ACCESS supported');
      return supported;
    },
    onError: () => false,
  });
}

/**
 * An `SdVolume` implementation speaking EdgeTX's `CLI_FILE_ACCESS` serial
 * protocol (`lsl`, `fread`, `fput`, `rm`, `mkdir`).
 */
export class EdgeTxSerialSdVolume implements SdVolume {
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly session: EdgeTxCliSession;
  private readonly dirCache = new Map<string, readonly SdEntry[]>();
  private readonly knownDirs = new Set<string>(['']);

  constructor(
    transport: SerialTransport,
    options: EdgeTxCliVolumeOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = options.onLog ?? ((): void => undefined);
    this.session = new EdgeTxCliSession(transport, {
      timeoutMs: this.timeoutMs,
      onLog: this.log,
    });
  }

  private invalidateDir(dirKey: string, recursive = false): void {
    this.dirCache.delete(dirKey);
    if (!recursive) return;
    const prefix = dirKey === '' ? '' : `${dirKey}/`;
    for (const key of this.dirCache.keys()) {
      if (key === dirKey || key.startsWith(prefix)) {
        this.dirCache.delete(key);
      }
    }
    for (const key of this.knownDirs) {
      if (key !== '' && (key === dirKey || key.startsWith(prefix))) {
        this.knownDirs.delete(key);
      }
    }
  }

  private runCommandUnlocked(command: string, rawPayload?: Uint8Array): Promise<string> {
    return this.session.runCommandUnlocked(command, {
      ...(rawPayload !== undefined ? { rawPayload } : {}),
      onTimeoutError: (ms) => new EdgeTxCliVolumeError(command, `timed out after ${ms} ms`),
    });
  }

  private async listUnlocked(path: string): Promise<SdEntry[]> {
    const dirKey = foldPath(path);
    const cached = this.dirCache.get(dirKey);
    if (cached !== undefined) {
      return cached.map((entry) => ({ ...entry }));
    }

    const cliPath = normalizeEdgeTxPath(path);
    const response = await this.runCommandUnlocked(`lsl ${cliPath}`);
    if (response.includes('Invalid directory') || FR_NOT_FOUND_PATTERN.test(response)) {
      this.dirCache.set(dirKey, []);
      return [];
    }
    if (response.startsWith('ERR')) {
      throw new EdgeTxCliVolumeError(cliPath, response);
    }

    const entries: SdEntry[] = [];
    if (response !== '') {
      for (const line of response.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        const match = LSL_LINE_PATTERN.exec(trimmed);
        if (match === null) continue;
        const kind = match[1] === 'd' ? 'dir' : 'file';
        const name = match[3]!;
        if (name === '.' || name === '..') continue;
        entries.push({ name, kind });
        if (kind === 'dir') {
          this.knownDirs.add(dirKey === '' ? foldPath(name) : `${dirKey}/${foldPath(name)}`);
        }
      }
    }

    this.knownDirs.add(dirKey);
    this.dirCache.set(dirKey, entries);
    return entries.map((entry) => ({ ...entry }));
  }

  private async mkdirpUnlocked(path: string): Promise<void> {
    const canonical = canonicalPath(path);
    if (canonical === '') return;
    const segments = canonical.split('/');
    let current = '';
    for (const segment of segments) {
      const parentKey = foldPath(current);
      current = current === '' ? segment : `${current}/${segment}`;
      const currentKey = foldPath(current);
      if (this.knownDirs.has(currentKey)) continue;
      const cliPath = `/${current}`;
      const response = await this.runCommandUnlocked(`mkdir ${cliPath}`);
      if (OK_PATTERN.test(response) || FR_EXIST_PATTERN.test(response)) {
        this.knownDirs.add(currentKey);
        this.invalidateDir(parentKey, false);
        continue;
      }
      throw new EdgeTxCliVolumeError(cliPath, response || 'mkdir failed');
    }
  }

  private async removeUnlocked(path: string): Promise<void> {
    const { dir, name } = splitPath(path);
    const parentEntries = await this.listUnlocked(dir);
    const foldedName = foldPath(name);
    const entry = parentEntries.find((candidate) => foldPath(candidate.name) === foldedName);
    if (entry === undefined) return;

    const entryPath = dir === '' ? entry.name : `${dir}/${entry.name}`;
    const cliPath = normalizeEdgeTxPath(entryPath);
    if (entry.kind === 'dir') {
      const children = await this.listUnlocked(entryPath);
      for (const child of children) {
        await this.removeUnlocked(`${entryPath}/${child.name}`);
      }
    }

    const response = await this.runCommandUnlocked(`rm ${cliPath}`);
    if (!OK_PATTERN.test(response) && !FR_NOT_FOUND_PATTERN.test(response)) {
      throw new EdgeTxCliVolumeError(cliPath, response || 'rm failed');
    }

    const parentKey = foldPath(dir);
    this.invalidateDir(parentKey, false);
    if (entry.kind === 'dir') {
      this.invalidateDir(foldPath(entryPath), true);
    }
  }

  async list(path: string): Promise<SdEntry[]> {
    return this.session.enqueue(() => this.listUnlocked(path));
  }

  async read(path: string): Promise<Uint8Array> {
    return this.session.enqueue(async () => {
      const cliPath = normalizeEdgeTxPath(path);
      const chunks: Uint8Array[] = [];
      let offset = 0;

      while (true) {
        const response = await this.runCommandUnlocked(
          `fread ${cliPath} ${offset} ${EDGETX_CLI_FPUT_MAX}`,
        );
        if (response.includes('File not found') || FR_NOT_FOUND_PATTERN.test(response)) {
          throw new EdgeTxCliVolumeError(cliPath, response || 'file not found');
        }
        if (!OK_PATTERN.test(response)) {
          throw new EdgeTxCliVolumeError(cliPath, response || 'fread failed');
        }
        const hex = response.slice(2).trim();
        let data: Uint8Array;
        try {
          data = parseHexBytes(hex);
        } catch (error) {
          throw new EdgeTxCliVolumeError(cliPath, `invalid fread response (${errorMessage(error)})`);
        }
        if (data.length === 0) break;
        chunks.push(data);
        offset += data.length;
      }

      this.log(`EdgeTX CLI< read ${cliPath} (${offset} bytes)`);
      return concatBytes(chunks);
    });
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    return this.session.enqueue(async () => {
      const { dir } = splitPath(path);
      const cliPath = normalizeEdgeTxPath(path);
      if (dir !== '') {
        await this.mkdirpUnlocked(dir);
      }

      if (data.length === 0) {
        const response = await this.runCommandUnlocked(`fput ${cliPath} 0 0`);
        if (!OK_PATTERN.test(response)) {
          throw new EdgeTxCliVolumeError(cliPath, response || 'fput failed');
        }
      } else {
        let offset = 0;
        while (offset < data.length) {
          const end = Math.min(offset + EDGETX_CLI_FPUT_MAX, data.length);
          const chunk = data.subarray(offset, end);
          const response = await this.runCommandUnlocked(
            `fput ${cliPath} ${offset} ${chunk.length}`,
            chunk,
          );
          if (!OK_PATTERN.test(response)) {
            throw new EdgeTxCliVolumeError(cliPath, response || 'fput failed');
          }
          offset = end;
        }
      }

      this.invalidateDir(foldPath(dir), false);
      this.log(`EdgeTX CLI> wrote ${cliPath} (${data.length} bytes)`);
    });
  }

  async mkdirp(path: string): Promise<void> {
    return this.session.enqueue(() => this.mkdirpUnlocked(path));
  }

  async remove(path: string): Promise<void> {
    return this.session.enqueue(() => this.removeUnlocked(path));
  }

  async exists(path: string): Promise<boolean> {
    const canonical = canonicalPath(path);
    if (canonical === '') return true;
    const { dir, name } = splitPath(path);
    const entries = await this.list(dir);
    const folded = foldPath(name);
    return entries.some((entry) => foldPath(entry.name) === folded);
  }
}
