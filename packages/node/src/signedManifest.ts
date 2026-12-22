// SPDX-License-Identifier: GPL-3.0-only

import { randomBytes } from 'node:crypto';
import { sign, verify } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseManifest, verifyManifestSignatureAsync, type Manifest } from '@heliup/core';

export type ManifestSource = 'remote' | 'cache' | 'bundled';

export interface LoadSignedManifestOptions {
  /** Raw UTF-8 JSON bytes of the bundled manifest shipped with this build. */
  readonly bundledRaw: Uint8Array;
  /** Filesystem path where the last verified remote manifest is cached (signature sits at `${cachePath}.sig`). */
  readonly cachePath: string;
  /** Trusted Ed25519 public keys in PEM format. Any key matching accepts the signature (supports key rotation). */
  readonly publicKeys: readonly string[];
  /** Optional URL to fetch the remote manifest from; signature is fetched from `${remoteUrl}.sig`. */
  readonly remoteUrl?: string;
  /** Optional fetch implementation for testing or custom transports. */
  readonly fetchFn?: typeof fetch;
  /** When true, skip any network request and use the best local manifest. */
  readonly offline?: boolean;
}

export interface LoadedManifest {
  readonly manifest: Manifest;
  readonly source: ManifestSource;
  readonly raw: Uint8Array;
  readonly warning?: string;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Produce a base64-encoded detached Ed25519 signature over `rawBytes`.
 */
export function signManifestBytes(rawBytes: Uint8Array, privateKeyPem: string): string {
  const signature = sign(null, rawBytes, privateKeyPem);
  return signature.toString('base64');
}

/**
 * Verify a base64-encoded detached Ed25519 signature against any key in `publicKeyPems`.
 * Returns `false` for malformed base64, invalid keys, or signature mismatches.
 */
export function verifyManifestSignature(
  rawBytes: Uint8Array,
  signatureBase64: string,
  publicKeyPems: readonly string[],
): boolean {
  const trimmed = signatureBase64.trim();
  if (trimmed.length === 0 || publicKeyPems.length === 0) return false;

  const sig = Buffer.from(trimmed, 'base64');
  // Ed25519 detached signatures are always 64 bytes.
  if (sig.length !== 64) return false;

  for (const pem of publicKeyPems) {
    try {
      if (verify(null, rawBytes, pem, sig)) return true;
    } catch {
      // Skip malformed key material and try the remaining trusted keys.
    }
  }
  return false;
}

function parseManifestBytes(raw: Uint8Array): Manifest {
  const text = UTF8_DECODER.decode(raw);
  const parsed: unknown = JSON.parse(text);
  return parseManifest(parsed);
}

async function readCachedManifest(
  cachePath: string,
): Promise<{ manifest: Manifest; raw: Uint8Array } | undefined> {
  try {
    const raw = await readFile(cachePath);
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const manifest = parseManifestBytes(bytes);
    return { manifest, raw: bytes };
  } catch {
    return undefined;
  }
}

async function writeFileAtomic(filePath: string, data: Uint8Array | string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, filePath);
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Load the compatibility manifest with Ed25519 signature verification,
 * anti-rollback sequence checking, atomic local caching, and safe fallback.
 */
export async function loadSignedManifest(
  options: LoadSignedManifestOptions,
): Promise<LoadedManifest> {
  const { bundledRaw, cachePath, publicKeys, remoteUrl, offline = false } = options;
  const bundled = parseManifestBytes(bundledRaw);
  const cached = await readCachedManifest(cachePath);

  const bundledSeq = bundled.sequence ?? 0;
  const cachedSeq = cached?.manifest.sequence ?? 0;
  const floorSequence = Math.max(bundledSeq, cachedSeq);

  const bestLocal: { manifest: Manifest; source: 'cache' | 'bundled'; raw: Uint8Array } =
    cached && cachedSeq > bundledSeq
      ? { manifest: cached.manifest, source: 'cache', raw: cached.raw }
      : { manifest: bundled, source: 'bundled', raw: bundledRaw };

  if (!remoteUrl || offline) {
    return bestLocal;
  }

  const doFetch = options.fetchFn ?? fetch;
  const sigUrl = `${remoteUrl}.sig`;

  let remoteRaw: Uint8Array;
  let remoteSig: string;
  try {
    const [manifestRes, sigRes] = await Promise.all([doFetch(remoteUrl), doFetch(sigUrl)]);
    if (!manifestRes.ok) {
      return {
        ...bestLocal,
        warning: `Failed to fetch remote manifest from ${remoteUrl} (HTTP ${manifestRes.status}); using ${bestLocal.source} manifest.`,
      };
    }
    if (!sigRes.ok) {
      return {
        ...bestLocal,
        warning: `Failed to fetch manifest signature from ${sigUrl} (HTTP ${sigRes.status}); using ${bestLocal.source} manifest.`,
      };
    }
    remoteRaw = new Uint8Array(await manifestRes.arrayBuffer());
    remoteSig = (await sigRes.text()).trim();
  } catch (err) {
    return {
      ...bestLocal,
      warning: `Failed to fetch remote manifest (${formatError(err)}); using ${bestLocal.source} manifest.`,
    };
  }

  if (!(await verifyManifestSignatureAsync(remoteRaw, remoteSig, publicKeys))) {
    return {
      ...bestLocal,
      warning: `Remote manifest signature verification failed; using ${bestLocal.source} manifest.`,
    };
  }

  let remoteManifest: Manifest;
  try {
    remoteManifest = parseManifestBytes(remoteRaw);
  } catch (err) {
    return {
      ...bestLocal,
      warning: `Remote manifest is invalid (${formatError(err)}); using ${bestLocal.source} manifest.`,
    };
  }

  const remoteSeq = remoteManifest.sequence ?? 0;
  if (floorSequence > 0 && remoteManifest.sequence === undefined) {
    return {
      ...bestLocal,
      warning: `Remote manifest is missing required sequence number (expected >= ${floorSequence}); using ${bestLocal.source} manifest.`,
    };
  }
  if (remoteSeq < floorSequence) {
    return {
      ...bestLocal,
      warning: `Remote manifest rollback rejected (sequence ${remoteSeq} < floor ${floorSequence}); using ${bestLocal.source} manifest.`,
    };
  }

  try {
    await writeFileAtomic(cachePath, remoteRaw);
    await writeFileAtomic(`${cachePath}.sig`, `${remoteSig}\n`);
  } catch {
    // Cache write failure should not prevent using a verified remote manifest.
  }

  return {
    manifest: remoteManifest,
    source: 'remote',
    raw: remoteRaw,
  };
}
