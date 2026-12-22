// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHERE this host keeps firmware, and nothing else.
 *
 * `fetchVerifiedArtifact` takes a required `locate` precisely so each host can
 * answer that question differently while the integrity claim stays in one
 * place. The browser's answer is a workaround: GitHub release assets refuse
 * cross-origin fetches, so the deploy pipeline mirrors every redistributable
 * artifact next to the app and `locate` points at the mirror. A CLI has no CORS
 * problem at all — it fetches the manifest URL itself — so the mirror is not
 * needed and the only reason to keep bytes on disk is the founding principle
 * that heliup must work at a flying field with no connectivity.
 *
 * Hence: a read-through cache at `<home>/artifacts/<sha256><ext>`.
 *
 * ## The cache can only ever hold verified bytes
 *
 * The file NAME is the manifest's pinned hash, and nothing is written under it
 * until the bytes hash to it. So a cache hit re-verifies (because
 * `fetchVerifiedArtifact` always does, on every path) against the same pin that
 * decided the name, and a download that does not match is passed straight
 * through to the caller unwritten — the mismatch is reported by
 * `ArtifactIntegrityError`, in the one place that is allowed to make that
 * accusation, rather than being duplicated here.
 *
 * A poisoned cache would therefore have to be a file whose contents hash to the
 * name heliup gave it, which is the property the pin already rests on.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ArtifactRef, ByteStore } from '@heliup/core';
import type { ArtifactFetch, ArtifactLocator } from '@heliup/flows';
import { artifactCachePath } from './home.js';

/** The URL's extension kept, so a cached file is recognisable in a directory listing. */
export function artifactFileName(ref: ArtifactRef): string {
  const url = ref.url;
  const pathname = url === undefined ? '' : new URL(url).pathname;
  const dot = pathname.lastIndexOf('.');
  const ext = dot === -1 ? '' : pathname.slice(dot);
  return `${ref.sha256.toLowerCase()}${ext}`;
}

export interface ArtifactCacheOptions {
  readonly home: string;
  /** Injected byte store for local library artifacts. */
  readonly byteStore?: ByteStore;
  /** Injected so tests never reach the network. */
  readonly fetchImpl?: (url: string) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
  /** Called when bytes come off the network rather than out of the cache. */
  readonly onDownload?: (ref: ArtifactRef) => void;
}

export interface ArtifactCache {
  readonly locate: ArtifactLocator;
  readonly fetch: ArtifactFetch;
  /** Where a ref would be cached, whether or not it is. */
  cacheFileFor(ref: ArtifactRef): string | undefined;
  /** True when the bytes are already on disk. Read-only: it downloads nothing. */
  isCached(ref: ArtifactRef): Promise<boolean>;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * A locate/fetch pair for {@link fetchVerifiedArtifact}, backed by
 * `<home>/artifacts/` and optionally a {@link ByteStore} for library artifacts.
 *
 * The two are handed out together because they share one map: `locate` is what
 * turns a `ref` into a path string, and `fetch` is handed only that string, so
 * without the map the fetcher would have no way back to the hash that names the
 * cache file. Building them separately is the bug this shape prevents.
 */
export function artifactCache(options: ArtifactCacheOptions): ArtifactCache {
  const directory = artifactCachePath(options.home);
  const byUrl = new Map<string, ArtifactRef>();
  const fetchImpl = options.fetchImpl ?? ((url: string) => fetch(url));

  const cacheFileFor = (ref: ArtifactRef): string | undefined =>
    ref.url === undefined ? undefined : join(directory, artifactFileName(ref));

  const locate: ArtifactLocator = Object.assign(
    (ref: ArtifactRef): string | undefined => {
      if (ref.redistributable === true && ref.url !== undefined) {
        byUrl.set(ref.url, ref);
        return ref.url;
      }
      if (options.byteStore !== undefined) {
        const syntheticPath = `library:${ref.sha256.toLowerCase()}`;
        byUrl.set(syntheticPath, ref);
        return syntheticPath;
      }
      return undefined;
    },
    {
      missingRemedy:
        `heliup fetches releases directly and caches them under ${directory}. ` +
        'Check the network, or the release this baseline pins may have been withdrawn.',
    },
  );

  const fetchOne: ArtifactFetch = async (path) => {
    const ref = byUrl.get(path);
    if (ref === undefined) {
      throw new Error(`heliup did not locate ${path} — this fetcher only serves its own locator`);
    }
    if (path.startsWith('library:')) {
      if (options.byteStore !== undefined) {
        const bytes = await options.byteStore.get(ref.sha256);
        if (bytes !== undefined) {
          return response(bytes);
        }
      }
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    const file = cacheFileFor(ref);
    if (file !== undefined) {
      try {
        const cached = await readFile(file);
        return response(new Uint8Array(cached));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    options.onDownload?.(ref);
    const fetched = await fetchImpl(path);
    if (!fetched.ok) return fetched;
    const bytes = new Uint8Array(await fetched.arrayBuffer());
    if (file !== undefined && sha256(bytes) === ref.sha256.toLowerCase()) {
      await store(directory, file, bytes);
    }
    return response(bytes, fetched.headers.get('content-type'));
  };

  return {
    locate,
    fetch: fetchOne,
    cacheFileFor,
    async isCached(ref) {
      if (options.byteStore !== undefined && (await options.byteStore.has(ref.sha256))) {
        return true;
      }
      const file = cacheFileFor(ref);
      if (file === undefined) return false;
      try {
        await readFile(file);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function response(
  bytes: Uint8Array,
  contentType: string | null = null,
): {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
} {
  const buffer = bytes.slice().buffer;
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    arrayBuffer: async () => buffer,
  };
}

/** Same tmp-then-rename discipline as the registry: a half-written artifact is never visible. */
async function store(directory: string, file: string, bytes: Uint8Array): Promise<void> {
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, file);
  } catch {
    await unlink(temporary).catch(() => undefined);
    // A cache that cannot be written is a slow heliup, not a broken one.
  }
}
