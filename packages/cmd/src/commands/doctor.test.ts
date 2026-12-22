// SPDX-License-Identifier: GPL-3.0-only

import { generateKeyPairSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DfuTransport } from '@heliup/core';
import { SerialPortListError, lockPath, signManifestBytes } from '@heliup/node';
import manifestJson from '@heliup/manifest/data/manifest.json' with { type: 'json' };
import type { CliDeps } from '../context.js';
import { EXIT } from '../exit.js';
import { run } from '../run.js';
import { removeHome, tempHome } from '../testing/harness.js';

interface TestRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly records: readonly Record<string, unknown>[];
}

const FAKE_DFU: DfuTransport = {} as DfuTransport;

async function runDoctor(
  argv: readonly string[],
  home: string,
  overrides: Partial<CliDeps> = {},
): Promise<TestRunResult> {
  let stdout = '';
  let stderr = '';
  const deps: CliDeps = {
    env: {},
    homedir: () => home,
    nodeVersion: 'v22.12.0',
    platform: 'darwin',
    listPorts: async () => [
      {
        path: '/dev/cu.usbmodem14101',
        manufacturer: 'Rotorflight',
        vendorId: '0483',
        productId: '5740',
      },
    ],
    acquireDfu: async () => FAKE_DFU,
    ...overrides,
  };
  const code = await run({
    argv: ['--home', home, 'doctor', ...argv],
    sinks: {
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
    },
    deps,
  });
  const records = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { code, stdout, stderr, records };
}

describe('heliup doctor', () => {
  let home: string;

  beforeEach(async () => {
    home = await tempHome();
  });

  afterEach(async () => {
    await removeHome(home);
  });

  it('reports all checks passing in human mode and exits 0', async () => {
    const res = await runDoctor([], home);
    expect(res.code).toBe(EXIT.ok);
    expect(res.stdout).toContain('heliup doctor');
    expect(res.stdout).toContain('PASS  Runtime');
    expect(res.stdout).toContain('PASS  Serial transport');
    expect(res.stdout).toContain('PASS  DFU / USB readiness');
    expect(res.stdout).toContain('PASS  Manifest');
    expect(res.stdout).toContain('PASS  Home / Registry');
    expect(res.stdout).toContain('source=bundled');
    expect(res.stdout).toContain('5 passed, 0 warned, 0 failed.');
    expect(res.stderr).toBe('');
  });

  it('emits structured NDJSON records under --json and exits 0', async () => {
    const res = await runDoctor(['--json'], home);
    expect(res.code).toBe(EXIT.ok);
    expect(res.stderr).toContain('heliup doctor');
    expect(res.records).toHaveLength(6);

    const checks = res.records.filter((r) => r['type'] === 'doctor-check');
    expect(checks).toHaveLength(5);
    expect(checks.every((c) => c['status'] === 'pass')).toBe(true);

    const manifestRecord = checks.find((c) => c['id'] === 'manifest');
    expect(manifestRecord).toMatchObject({
      source: 'bundled',
      sequence: manifestJson.sequence,
      updatedAt: manifestJson.updatedAt,
      baselineCount: manifestJson.baselines.length,
      warning: null,
    });

    const summary = res.records.find((r) => r['type'] === 'doctor-summary');
    expect(summary).toEqual({
      type: 'doctor-summary',
      ok: true,
      passed: 5,
      warned: 0,
      failed: 0,
    });
  });

  it('warns when HELIUP_MANIFEST_URL is set without HELIUP_MANIFEST_PUBKEYS and makes no network call', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const res = await runDoctor(['--json'], home, {
      env: { HELIUP_MANIFEST_URL: 'https://example.invalid/manifest.json' },
      fetchImpl: fetchSpy,
    });
    expect(res.code).toBe(EXIT.ok);
    expect(fetchSpy).not.toHaveBeenCalled();

    const manifestRecord = res.records.find((r) => r['id'] === 'manifest');
    expect(manifestRecord?.['status']).toBe('warn');
    expect(manifestRecord?.['source']).toBe('bundled');
    expect(String(manifestRecord?.['warning'])).toContain('HELIUP_MANIFEST_PUBKEYS');
  });

  it('reports signed remote manifest fallback warning when verification fails', async () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const badSig = Buffer.alloc(64, 0).toString('base64');
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('.sig')) {
        return new Response(badSig, { status: 200 });
      }
      return new Response(JSON.stringify(manifestJson), { status: 200 });
    };

    const res = await runDoctor(['--json'], home, {
      env: {
        HELIUP_MANIFEST_URL: 'https://example.invalid/manifest.json',
        HELIUP_MANIFEST_PUBKEYS: pubPem,
      },
      fetchImpl,
    });

    expect(res.code).toBe(EXIT.ok);
    const manifestRecord = res.records.find((r) => r['id'] === 'manifest');
    expect(manifestRecord?.['status']).toBe('warn');
    expect(manifestRecord?.['source']).toBe('bundled');
    expect(String(manifestRecord?.['warning'])).toContain('signature verification failed');
    expect(res.stderr).toContain('signature verification failed');
  });

  it('loads and verifies a signed remote manifest when configured', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const nextSequence = (manifestJson.sequence ?? 0) + 1;
    const remoteBody = JSON.stringify({ ...manifestJson, sequence: nextSequence });
    const sig = signManifestBytes(new TextEncoder().encode(remoteBody), privPem);

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('.sig')) {
        return new Response(sig, { status: 200 });
      }
      return new Response(remoteBody, { status: 200 });
    };

    const res = await runDoctor(['--json'], home, {
      manifestUrl: 'https://example.invalid/manifest.json',
      manifestPublicKeys: [pubPem],
      fetchImpl,
    });

    expect(res.code).toBe(EXIT.ok);
    const manifestRecord = res.records.find((r) => r['id'] === 'manifest');
    expect(manifestRecord).toMatchObject({
      status: 'pass',
      source: 'remote',
      sequence: nextSequence,
      warning: null,
    });
  });

  it('exits 1 when Node runtime is older than 20', async () => {
    const res = await runDoctor(['--json'], home, { nodeVersion: 'v18.20.4' });
    expect(res.code).toBe(EXIT.error);
    const runtime = res.records.find((r) => r['id'] === 'runtime');
    expect(runtime?.['status']).toBe('fail');
    const summary = res.records.find((r) => r['type'] === 'doctor-summary');
    expect(summary).toMatchObject({ ok: false, failed: 1 });
  });

  it('exits 1 when DFU / libusb is unavailable and includes WinUSB/Zadig note on win32', async () => {
    const res = await runDoctor([], home, {
      acquireDfu: 'unavailable',
      platform: 'win32',
    });
    expect(res.code).toBe(EXIT.error);
    expect(res.stdout).toContain('FAIL  DFU / USB readiness');
    expect(res.stdout).toContain('WinUSB');
    expect(res.stdout).toContain('Zadig');
  });

  it('exits 1 when the home directory is locked', async () => {
    await writeFile(lockPath(home), JSON.stringify({ pid: process.pid, command: 'run' }));
    const res = await runDoctor([], home);
    expect(res.code).toBe(EXIT.error);
    expect(res.stdout).toContain('FAIL  Home / Registry');
    expect(res.stdout).toContain('locked');
  });

  it('exits 1 when serial port enumeration fails and prints Linux permission hint', async () => {
    const res = await runDoctor([], home, {
      platform: 'linux',
      listPorts: async () => {
        throw new SerialPortListError('permission denied');
      },
    });
    expect(res.code).toBe(EXIT.error);
    expect(res.stdout).toContain('FAIL  Serial transport');
    expect(res.stdout).toContain('dialout');
    expect(res.stdout).toContain('udev');
  });
});
