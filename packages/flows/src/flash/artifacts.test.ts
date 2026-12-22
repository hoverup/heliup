// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  ArtifactIntegrityError,
  ArtifactMissingError,
  fetchVerifiedArtifact,
  sha256Hex,
  type ArtifactFetch,
} from './artifacts.js';

const BYTES = new TextEncoder().encode('heliup test artifact');

const ref = (sha256: string) => ({
  sha256,
  redistributable: true,
  url: 'https://github.com/rotorflight/rotorflight-firmware/releases/download/release%2F4.6.0/fw_GOOSKY_F4MINI.hex',
});

/** The browser's locator, in miniature — see `app/src/flash/artifacts.ts`. */
const vendored = (r: { sha256: string; redistributable: boolean; url?: string }) =>
  r.url === undefined ? undefined : `artifacts/${r.sha256.toLowerCase()}.hex`;

const respondWith = (body: Uint8Array): ArtifactFetch =>
  async () => new Response(body.slice().buffer);

describe('artifact fetch + verify', () => {
  it('hashes to the known SHA-256 vector', async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('returns the bytes when the hash matches', async () => {
    const hash = await sha256Hex(BYTES);
    const bytes = await fetchVerifiedArtifact(ref(hash), vendored, respondWith(BYTES));
    expect([...bytes]).toEqual([...BYTES]);
  });

  function chunkedResponse(
    chunks: readonly Uint8Array[],
    contentLength?: number,
  ): Awaited<ReturnType<ArtifactFetch>> {
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' && contentLength !== undefined
            ? String(contentLength)
            : null,
      },
      body: {
        getReader() {
          let i = 0;
          return {
            async read() {
              if (i >= chunks.length) return { done: true, value: undefined };
              return { done: false, value: chunks[i++] };
            },
          };
        },
      },
      async arrayBuffer() {
        throw new Error('should have streamed');
      },
    };
  }

  it('streams chunks with progress callbacks using Content-Length header', async () => {
    const chunk1 = new TextEncoder().encode('heliup ');
    const chunk2 = new TextEncoder().encode('test ');
    const chunk3 = new TextEncoder().encode('artifact');
    const hash = await sha256Hex(BYTES);
    const progress: Array<[number, number | undefined]> = [];

    const streamingFetch: ArtifactFetch = async () =>
      chunkedResponse([chunk1, chunk2, chunk3], BYTES.byteLength);

    const bytes = await fetchVerifiedArtifact(ref(hash), vendored, streamingFetch, {
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    expect([...bytes]).toEqual([...BYTES]);
    expect(progress).toEqual([
      [chunk1.byteLength, BYTES.byteLength],
      [chunk1.byteLength + chunk2.byteLength, BYTES.byteLength],
      [BYTES.byteLength, BYTES.byteLength],
    ]);
  });

  it('falls back to ref.sizeBytes when Content-Length header is missing', async () => {
    const chunk1 = BYTES.subarray(0, 6);
    const chunk2 = BYTES.subarray(6);
    const hash = await sha256Hex(BYTES);
    const progress: Array<[number, number | undefined]> = [];

    const streamingFetch: ArtifactFetch = async () => chunkedResponse([chunk1, chunk2]);

    const bytes = await fetchVerifiedArtifact(
      { ...ref(hash), sizeBytes: BYTES.byteLength },
      vendored,
      streamingFetch,
      { onProgress: (loaded, total) => progress.push([loaded, total]) },
    );

    expect([...bytes]).toEqual([...BYTES]);
    expect(progress).toEqual([
      [6, BYTES.byteLength],
      [BYTES.byteLength, BYTES.byteLength],
    ]);
  });

  it('falls back to arrayBuffer when response body is null', async () => {
    const hash = await sha256Hex(BYTES);
    const progress: Array<[number, number | undefined]> = [];
    const noBodyFetch: ArtifactFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
      arrayBuffer: async () => BYTES.slice().buffer,
    });

    const bytes = await fetchVerifiedArtifact(ref(hash), vendored, noBodyFetch, {
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    expect([...bytes]).toEqual([...BYTES]);
    expect(progress).toEqual([]);
  });

  it('throws ArtifactIntegrityError on a hash mismatch', async () => {
    await expect(
      fetchVerifiedArtifact(ref('0'.repeat(64)), vendored, respondWith(BYTES)),
    ).rejects.toBeInstanceOf(ArtifactIntegrityError);
  });

  it('throws on HTTP errors', async () => {
    const notFound: ArtifactFetch = async () => new Response(null, { status: 404 });
    await expect(
      fetchVerifiedArtifact(ref('0'.repeat(64)), vendored, notFound),
    ).rejects.toThrowError(/HTTP 404/);
  });

  it('refuses refs the host has no copy of', async () => {
    await expect(
      fetchVerifiedArtifact({ sha256: '0'.repeat(64), redistributable: false }, vendored),
    ).rejects.toThrowError(/not redistributable/);
  });

  describe('the artifact is simply not there', () => {
    /**
     * Reported from the bench: "Could not fetch AM32 2.20: sha256 mismatch".
     *
     * The vendored copy had never been built, and a Vite dev server with no
     * `public/artifacts/` answers EVERY path under it with the application's
     * own index.html and HTTP 200. So heliup hashed its own web page and
     * called the result an integrity failure — an accusation about bytes
     * nobody served, pointing at a supply chain that was fine.
     */
    const html = (body: string, type = 'text/html'): ArtifactFetch =>
      (async () =>
        new Response(body, { status: 200, headers: { 'content-type': type } })) as ArtifactFetch;

    it('says the file is missing, not that the firmware is corrupt', async () => {
      const error = await fetchVerifiedArtifact(
        ref('0'.repeat(64)),
        vendored,
        html('<!doctype html><html>'),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ArtifactMissingError);
      expect(error).not.toBeInstanceOf(ArtifactIntegrityError);
      expect((error as Error).message).toMatch(/Nothing is wrong with the firmware/);
      // ...and it does NOT name a browser build step. This package has two
      // hosts, and `pnpm --filter @heliup/app run vendor` is wrong advice in
      // one of them — a cache miss under `<home>/artifacts` has nothing to do
      // with Vite. The word only appears when a locator supplies it.
      expect((error as Error).message).not.toMatch(/vendor/);
    });

    it('says what THIS host says, when the host has something to say', async () => {
      const withRemedy = Object.assign(vendored, {
        missingRemedy: 'Run the vendor script.',
      });
      const error = await fetchVerifiedArtifact(
        ref('0'.repeat(64)),
        withRemedy,
        html('<!doctype html><html>'),
      ).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/Run the vendor script\./);
    });

    it('checks the CONTENT, not just the header', async () => {
      // A static host can serve an SPA fallback with any content-type it
      // likes, and no artifact heliup pins can begin with an HTML doctype.
      await expect(
        fetchVerifiedArtifact(
          ref('0'.repeat(64)),
          vendored,
          html('<!doctype html><html>', 'text/plain'),
        ),
      ).rejects.toBeInstanceOf(ArtifactMissingError);
    });

    it('still cries foul when it really did get an artifact', async () => {
      // The distinction must not swallow the alarm it was carved out of: a
      // real hex file whose bytes are not the pinned bytes is the supply-chain
      // event this whole path exists to catch.
      const hex: ArtifactFetch = (async () =>
        new Response(':020000040800F2\n', { status: 200 })) as ArtifactFetch;
      await expect(
        fetchVerifiedArtifact(ref('0'.repeat(64)), vendored, hex),
      ).rejects.toBeInstanceOf(ArtifactIntegrityError);
    });
  });
});
