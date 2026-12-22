// SPDX-License-Identifier: GPL-3.0-only

import { sha256Hex, type ArtifactRef } from '@heliup/core';

/**
 * The integrity claim, in one place: heliup verifies every artifact's SHA-256
 * against the manifest pin before the bytes get anywhere near a flash
 * operation, so the hash chain is end-to-end.
 *
 * WHERE the bytes come from is the host's business and is passed in. The
 * browser's deploy pipeline mirrors every redistributable artifact into
 * `artifacts/<sha256><ext>` next to the app (same origin, so no CORS involved)
 * and that path is a workaround for a browser constraint, not a property of the
 * artifact — a CLI reads a cache directory or the release URL itself. What must
 * NOT be per-host is the checking, which is why {@link fetchVerifiedArtifact}
 * takes a `locate` and everything below the fetch is fixed.
 */

export class ArtifactIntegrityError extends Error {
  constructor(path: string, expected: string, actual: string) {
    super(`artifact ${path}: sha256 mismatch — manifest pins ${expected}, fetched ${actual}`);
    this.name = 'ArtifactIntegrityError';
  }
}

/**
 * The artifact is not on this server, and the server said 200 anyway.
 *
 * SEPARATE FROM {@link ArtifactIntegrityError} on purpose, because the two are
 * different events with different actions. A hash mismatch is a supply-chain
 * alarm: the bytes are not the bytes anybody pinned, and the right response is
 * to stop and find out why. A missing file is a build step nobody ran.
 *
 * They looked identical from the bench, and that is what this exists to fix. A
 * dev server with no `public/artifacts/` answers ANY path under it with the
 * application's own index.html and HTTP 200 — so heliup hashed its own web
 * page and reported "sha256 mismatch", which reads as tampering. The operator
 * had run `pnpm run dev`, which does not vendor.
 *
 * ## The remedy is the HOST'S to name, and this package does not know it
 *
 * The message used to end "Run `pnpm --filter @heliup/app run vendor`". That
 * was true of the only host there was, and `@heliup/flows` gained a second one
 * the day the `heliup` binary landed — where the sentence is simply wrong
 * advice, naming a browser build step for a cache miss under `<home>/artifacts`.
 * The invariant this class exists for is the SEPARATION (a missing file is not
 * a corrupt one); the fix for it is a fact about where the bytes were meant to
 * come from, which is exactly what `locate` abstracts away. So the REMEDY RIDES
 * WITH THE LOCATOR — see {@link ArtifactLocator} — and this says only what it
 * knows on its own.
 */
export class ArtifactMissingError extends Error {
  constructor(path: string, detail: string, remedy?: string) {
    super(
      `artifact ${path} is not on this server — ${detail}. Nothing is wrong with the firmware: ` +
        'the copy heliup expected to fetch is not there.' +
        (remedy !== undefined ? ` ${remedy}` : ''),
    );
    this.name = 'ArtifactMissingError';
  }
}

/**
 * Does this response body look like the application instead of an artifact?
 *
 * Checked on the CONTENT rather than the content-type alone: a static host can
 * serve an SPA fallback with any header it likes, and every artifact heliup
 * pins is either Intel HEX (starts `:`) or a ZIP (starts `PK`) — neither of
 * which can begin with an HTML doctype.
 */
function looksLikeHtml(bytes: Uint8Array, contentType: string | null): string | undefined {
  const head = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
    return 'the server returned an HTML page (an SPA fallback for a path that does not exist)';
  }
  if (contentType !== null && contentType.includes('text/html')) {
    return `the server returned ${contentType}`;
  }
  return undefined;
}

/**
 * MOVED DOWN TO `@heliup/core`, and re-exported here so every existing import
 * keeps working.
 *
 * This was heliup's only SHA-256 and it lived beside the check it was written
 * for — an artifact against its manifest pin. The device fingerprints
 * (`core/fingerprint/`) need exactly the same function, and `flows` depends on
 * `core` rather than the other way round, so keeping it here would have meant a
 * second implementation of a digest. Two answers to "what is the sha256 of
 * these bytes" is the shape of bug this codebase has paid for more than once.
 */
export { sha256Hex };

/**
 * Where a host keeps its copy of an artifact.
 *
 * Returning `undefined` means there is no copy to be had — which is the honest
 * answer for a ref that is not redistributable, and the reason this is not
 * simply a string.
 */
export interface ArtifactLocator {
  (ref: ArtifactRef): string | undefined;
  /**
   * What to tell an operator when that path holds no artifact.
   *
   * A property on the function rather than a parameter threaded through
   * `PrepareFirmwareOptions`, the board-config options and both halves of the
   * Lua sync, because it is the SAME decision as `locate` itself: whoever chose
   * where the bytes live is the only one who knows why they are not there. The
   * browser says "run the vendor script"; the CLI says the cache is empty and
   * the network was not reachable; `@heliup/flows` says neither, and optional
   * is how it declines to guess.
   */
  readonly missingRemedy?: string;
}

export interface FetchArtifactOptions {
  /** Called as response body chunks arrive when streaming is available. */
  readonly onProgress?: (loadedBytes: number, totalBytes: number | undefined) => void;
}

/**
 * The things the integrity check asks of a response, and no more.
 *
 * Spelled out rather than written `typeof fetch` so the emitted declaration
 * stands on its own: this package has no DOM typings, and a `Response` that
 * meant one thing here and another in the app is exactly the sort of drift a
 * package boundary is supposed to stop. A browser's `fetch` satisfies it.
 */
export type ArtifactFetch = (path: string) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body?: {
    getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
  } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

function parseContentLength(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function concatChunks(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readResponseBytes(
  response: Awaited<ReturnType<ArtifactFetch>>,
  fallbackTotal: number | undefined,
  onProgress?: (loadedBytes: number, totalBytes: number | undefined) => void,
): Promise<Uint8Array> {
  const body = response.body;
  if (onProgress && body && typeof body.getReader === 'function') {
    const total = parseContentLength(response.headers.get('content-length')) ?? fallbackTotal;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress(loaded, total);
      }
    }
    return concatChunks(chunks, loaded);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function fetchVerifiedArtifact(
  ref: ArtifactRef,
  locate: ArtifactLocator,
  fetchImpl: ArtifactFetch = fetch,
  options?: FetchArtifactOptions,
): Promise<Uint8Array> {
  const path = locate(ref);
  if (path === undefined) {
    throw new Error('artifact is not redistributable — no vendored copy exists');
  }
  const response = await fetchImpl(path);
  if (!response.ok) {
    throw new Error(`artifact fetch failed: ${path} (HTTP ${response.status})`);
  }
  const bytes = await readResponseBytes(response, ref.sizeBytes, options?.onProgress);
  // BEFORE the hash, so a missing file is never reported as a corrupt one.
  // heliup may only make the integrity claim about something that is actually
  // an artifact; hashing an HTML error page and calling the result a mismatch
  // is an accusation about bytes nobody served.
  const notAnArtifact = looksLikeHtml(bytes, response.headers.get('content-type'));
  if (notAnArtifact !== undefined) {
    throw new ArtifactMissingError(path, notAnArtifact, locate.missingRemedy);
  }
  const digest = await sha256Hex(bytes);
  if (digest !== ref.sha256.toLowerCase()) {
    throw new ArtifactIntegrityError(path, ref.sha256.toLowerCase(), digest);
  }
  return bytes;
}
