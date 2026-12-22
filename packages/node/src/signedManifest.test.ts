// SPDX-License-Identifier: GPL-3.0-only

import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadSignedManifest,
  signManifestBytes,
  verifyManifestSignature,
} from './signedManifest.js';

function makeKeypair(): { publicKey: string; privateKey: string } {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function makeManifestBytes(overrides: Record<string, unknown> = {}): Uint8Array {
  const payload = {
    schemaVersion: 1,
    sequence: 1,
    updatedAt: '2026-12-20',
    baselines: [
      {
        id: 'rf-2.2-stable',
        channel: 'stable',
        components: { rotorflight: '4.5.1' },
      },
    ],
    presets: [],
    ...overrides,
  };
  return new TextEncoder().encode(JSON.stringify(payload, null, 2));
}

function mockFetch(responses: Record<string, { body: Uint8Array | string; status?: number }>): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const entry = responses[url];
    if (!entry) {
      return new Response('not found', { status: 404 });
    }
    const status = entry.status ?? 200;
    const body = entry.body;
    return new Response(body, { status });
  }) as unknown as typeof fetch;
}

describe('signedManifest', () => {
  let tempDir: string;
  let cachePath: string;
  let key1: { publicKey: string; privateKey: string };
  let key2: { publicKey: string; privateKey: string };

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'heliup-signed-manifest-'));
    cachePath = join(tempDir, 'manifest', 'manifest.json');
    key1 = makeKeypair();
    key2 = makeKeypair();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('signs and verifies bytes with Ed25519 and supports key rotation', () => {
    const bytes = makeManifestBytes({ sequence: 2 });
    const sig = signManifestBytes(bytes, key2.privateKey);

    expect(verifyManifestSignature(bytes, sig, [key1.publicKey])).toBe(false);
    expect(verifyManifestSignature(bytes, sig, [key1.publicKey, key2.publicKey])).toBe(true);
    expect(verifyManifestSignature(bytes, 'not-a-valid-sig', [key2.publicKey])).toBe(false);
    expect(verifyManifestSignature(bytes, sig, [])).toBe(false);
  });

  it('fetches a valid remote manifest, verifies signature, and caches atomically', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const remoteRaw = makeManifestBytes({ sequence: 2, updatedAt: '2026-12-21' });
    const sig = signManifestBytes(remoteRaw, key1.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: remoteRaw },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('remote');
    expect(result.warning).toBeUndefined();
    expect(result.manifest.sequence).toBe(2);
    expect(result.manifest.updatedAt).toBe('2026-12-21');

    const cachedBytes = new Uint8Array(await readFile(cachePath));
    const cachedSig = (await readFile(`${cachePath}.sig`, 'utf8')).trim();
    expect(cachedBytes).toEqual(remoteRaw);
    expect(cachedSig).toBe(sig);
  });

  it('verifies a remote manifest signed with a rotated second key', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const remoteRaw = makeManifestBytes({ sequence: 3 });
    const sig = signManifestBytes(remoteRaw, key2.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey, key2.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: remoteRaw },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('remote');
    expect(result.manifest.sequence).toBe(3);
  });

  it('rejects tampered bytes and falls back to bundled manifest', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const remoteRaw = makeManifestBytes({ sequence: 2 });
    const sig = signManifestBytes(remoteRaw, key1.privateKey);
    const tampered = makeManifestBytes({ sequence: 2, updatedAt: '2099-01-01' });
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: tampered },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('bundled');
    expect(result.manifest.sequence).toBe(1);
    expect(result.warning).toMatch(/signature verification failed/i);
  });

  it('rejects a manifest signed with an untrusted key and falls back', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const remoteRaw = makeManifestBytes({ sequence: 2 });
    const untrustedKey = makeKeypair();
    const sig = signManifestBytes(remoteRaw, untrustedKey.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: remoteRaw },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('bundled');
    expect(result.manifest.sequence).toBe(1);
    expect(result.warning).toMatch(/signature verification failed/i);
  });

  it('rejects rollback against cached manifest sequence and falls back to cache', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const cachedRaw = makeManifestBytes({ sequence: 5, updatedAt: '2026-12-25' });
    await writeFile(cachePath, cachedRaw).catch(async () => {
      const { mkdir } = await import('node:fs/promises');
      const { dirname } = await import('node:path');
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFile(cachePath, cachedRaw);
    });

    const olderRemote = makeManifestBytes({ sequence: 4 });
    const sig = signManifestBytes(olderRemote, key1.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: olderRemote },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('cache');
    expect(result.manifest.sequence).toBe(5);
    expect(result.warning).toMatch(/rollback/i);
  });

  it('rejects rollback against bundled manifest sequence', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 3 });
    const olderRemote = makeManifestBytes({ sequence: 2 });
    const sig = signManifestBytes(olderRemote, key1.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: olderRemote },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('bundled');
    expect(result.manifest.sequence).toBe(3);
    expect(result.warning).toMatch(/rollback/i);
  });

  it('rejects remote manifest missing sequence when floor > 0', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 2 });
    const remotePayload = {
      schemaVersion: 1,
      baselines: [
        {
          id: 'rf-2.2-stable',
          channel: 'stable',
          components: { rotorflight: '4.5.1' },
        },
      ],
      presets: [],
    };
    const remoteRaw = new TextEncoder().encode(JSON.stringify(remotePayload));
    const sig = signManifestBytes(remoteRaw, key1.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: remoteRaw },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('bundled');
    expect(result.warning).toMatch(/sequence/i);
  });

  it('rejects unknown schemaVersion even when validly signed', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const badSchemaRaw = makeManifestBytes({ schemaVersion: 99, sequence: 2 });
    const sig = signManifestBytes(badSchemaRaw, key1.privateKey);
    const remoteUrl = 'https://example.invalid/manifest.json';

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: mockFetch({
        [remoteUrl]: { body: badSchemaRaw },
        [`${remoteUrl}.sig`]: { body: sig },
      }),
    });

    expect(result.source).toBe('bundled');
    expect(result.warning).toMatch(/invalid/i);
  });

  it('falls back to cache or bundled on network failure', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const remoteUrl = 'https://example.invalid/manifest.json';
    const failingFetch = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const bundledFallback = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: failingFetch,
    });
    expect(bundledFallback.source).toBe('bundled');
    expect(bundledFallback.warning).toMatch(/network down/i);

    const { mkdir } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, makeManifestBytes({ sequence: 4 }));

    const cacheFallback = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl,
      fetchFn: failingFetch,
    });
    expect(cacheFallback.source).toBe('cache');
    expect(cacheFallback.manifest.sequence).toBe(4);
    expect(cacheFallback.warning).toMatch(/network down/i);
  });

  it('skips network fetch completely in offline mode', async () => {
    const bundledRaw = makeManifestBytes({ sequence: 1 });
    const fetchSpy = vi.fn() as unknown as typeof fetch;

    const result = await loadSignedManifest({
      bundledRaw,
      cachePath,
      publicKeys: [key1.publicKey],
      remoteUrl: 'https://example.invalid/manifest.json',
      fetchFn: fetchSpy,
      offline: true,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.source).toBe('bundled');
    expect(result.warning).toBeUndefined();
  });
});
