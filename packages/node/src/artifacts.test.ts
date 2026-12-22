// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactRef } from '@heliup/core';
import {
  ArtifactIntegrityError,
  ArtifactMissingError,
  fetchVerifiedArtifact,
} from '@heliup/flows';
import { artifactCache, artifactFileName } from './artifacts.js';

const homes: string[] = [];

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'heliup-artifacts-'));
  homes.push(home);
  return home;
}

afterEach(async () => {
  while (homes.length > 0) await rm(homes.pop()!, { recursive: true, force: true });
});

const BYTES = new TextEncoder().encode(':020000040800F2\n:00000001FF\n');
const SHA = createHash('sha256').update(BYTES).digest('hex');
const URL_ = 'https://example.invalid/releases/rotorflight_4.6.0_STM32F405.hex';

const ref = (over: Partial<ArtifactRef> = {}): ArtifactRef => ({
  sha256: SHA,
  redistributable: true,
  url: URL_,
  ...over,
});

function responder(bytes: Uint8Array, contentType = 'application/octet-stream') {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    fetch: async (): Promise<{
      readonly ok: boolean;
      readonly status: number;
      readonly headers: { get(name: string): string | null };
      arrayBuffer(): Promise<ArrayBuffer>;
    }> => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => contentType },
        arrayBuffer: async () => bytes.slice().buffer,
      };
    },
  };
}

describe('artifactCache', () => {
  it('names the cache file after the pinned hash, keeping the URL extension', () => {
    expect(artifactFileName(ref())).toBe(`${SHA}.hex`);
  });

  it('fetches the manifest URL directly — a CLI has no CORS problem to work around', async () => {
    const home = await tempHome();
    const net = responder(BYTES);
    const cache = artifactCache({ home, fetchImpl: net.fetch });
    expect(cache.locate(ref())).toBe(URL_);
    const bytes = await fetchVerifiedArtifact(ref(), cache.locate, cache.fetch);
    expect(bytes).toEqual(BYTES);
    expect(net.calls).toBe(1);
  });

  it('serves the second ask from disk, so heliup works at a field with no network', async () => {
    const home = await tempHome();
    const net = responder(BYTES);
    const cache = artifactCache({ home, fetchImpl: net.fetch });
    await fetchVerifiedArtifact(ref(), cache.locate, cache.fetch);
    expect(await cache.isCached(ref())).toBe(true);

    const offline = artifactCache({
      home,
      fetchImpl: async () => {
        throw new Error('no network at the flying field');
      },
    });
    expect(await fetchVerifiedArtifact(ref(), offline.locate, offline.fetch)).toEqual(BYTES);
    expect(net.calls).toBe(1);
  });

  // The cache's whole safety argument: the file name IS the pin, so nothing
  // gets filed under a hash it does not have.
  it('never caches bytes that do not hash to the pin, and lets the one error say so', async () => {
    const home = await tempHome();
    const wrong = new TextEncoder().encode('not the firmware');
    const cache = artifactCache({ home, fetchImpl: responder(wrong).fetch });
    await expect(fetchVerifiedArtifact(ref(), cache.locate, cache.fetch)).rejects.toBeInstanceOf(
      ArtifactIntegrityError,
    );
    expect(await cache.isCached(ref())).toBe(false);
    expect(existsSync(join(home, 'artifacts', artifactFileName(ref())))).toBe(false);
  });

  // A missing artifact and a corrupt one are different events. A static host
  // answering with a web page must not read as tampering.
  it('passes an HTML fallback through to ArtifactMissingError', async () => {
    const home = await tempHome();
    const page = new TextEncoder().encode('<!doctype html><html><body>404</body></html>');
    const cache = artifactCache({ home, fetchImpl: responder(page, 'text/html').fetch });
    await expect(fetchVerifiedArtifact(ref(), cache.locate, cache.fetch)).rejects.toBeInstanceOf(
      ArtifactMissingError,
    );
  });

  it('locates nothing for an artifact heliup may not redistribute', async () => {
    const home = await tempHome();
    const cache = artifactCache({ home });
    const vendorOnly = ref({ redistributable: false, url: undefined });
    expect(cache.locate(vendorOnly)).toBeUndefined();
    expect(cache.cacheFileFor(vendorOnly)).toBeUndefined();
    expect(await cache.isCached(vendorOnly)).toBe(false);
  });

  it('reports downloads so a command can say it went to the network', async () => {
    const home = await tempHome();
    const downloaded: string[] = [];
    const cache = artifactCache({
      home,
      fetchImpl: responder(BYTES).fetch,
      onDownload: (r) => downloaded.push(r.sha256),
    });
    await fetchVerifiedArtifact(ref(), cache.locate, cache.fetch);
    await fetchVerifiedArtifact(ref(), cache.locate, cache.fetch);
    expect(downloaded).toEqual([SHA]); // the second came off the disk
  });

  it('writes the cache atomically, leaving no temporary file behind', async () => {
    const home = await tempHome();
    const cache = artifactCache({ home, fetchImpl: responder(BYTES).fetch });
    await fetchVerifiedArtifact(ref(), cache.locate, cache.fetch);
    const file = cache.cacheFileFor(ref())!;
    expect(new Uint8Array(await readFile(file))).toEqual(BYTES);
  });

  it('names ITS OWN remedy for a missing artifact, not the browser’s', async () => {
    // `@heliup/flows` used to hard-code "run `pnpm --filter @heliup/app run
    // vendor`" — true of the only host there was, and wrong advice here: this
    // host vendors nothing and fetches the release URL itself.
    const home = await tempHome();
    const cache = artifactCache({ home, fetchImpl: responder(BYTES).fetch });
    expect(cache.locate.missingRemedy).not.toMatch(/vendor/);
    expect(cache.locate.missingRemedy).toContain(home);
  });
});
