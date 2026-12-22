// SPDX-License-Identifier: GPL-3.0-only

/**
 * Detached Ed25519 manifest signature verification using Web Crypto.
 *
 * Shared between `@heliup/node` and `@heliup/app` so both hosts verify remote
 * manifests through the exact same code path with zero runtime dependencies.
 */

interface Ed25519SubtleCrypto {
  importKey(
    format: 'spki',
    keyData: ArrayBuffer,
    algorithm: { readonly name: 'Ed25519' },
    extractable: boolean,
    keyUsages: readonly ['verify'],
  ): Promise<unknown>;
  verify(
    algorithm: { readonly name: 'Ed25519' },
    key: unknown,
    signature: ArrayBuffer,
    data: ArrayBuffer,
  ): Promise<boolean>;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

const PEM_HEADER = '-----BEGIN PUBLIC KEY-----';
const PEM_FOOTER = '-----END PUBLIC KEY-----';
const ED25519_SIGNATURE_BYTES = 64;

function decodeBase64Strict(input: string): Uint8Array | undefined {
  const clean = input.replace(/\s+/g, '');
  if (clean.length === 0 || clean.length % 4 !== 0) return undefined;

  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;

  const outLength = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLength);
  let outIdx = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);

    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : -1;
    if (v0 < 0 || v1 < 0) return undefined;

    const isLast = i + 4 === clean.length;
    const v2 = c2 === 61 && isLast && padding === 2 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 && isLast && padding >= 1 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : -1;
    if (v2 < 0 || v3 < 0) return undefined;

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLength) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLength) out[outIdx++] = triple & 0xff;
  }

  return out;
}

function getEd25519Subtle(): Ed25519SubtleCrypto | undefined {
  if (typeof crypto === 'undefined' || !crypto?.subtle) return undefined;
  const subtle = crypto.subtle as unknown as Partial<Ed25519SubtleCrypto>;
  if (typeof subtle.importKey !== 'function' || typeof subtle.verify !== 'function') {
    return undefined;
  }
  return subtle as Ed25519SubtleCrypto;
}

/**
 * Decode an SPKI public key from PEM format (`-----BEGIN PUBLIC KEY-----` /
 * `-----END PUBLIC KEY-----`) into raw DER bytes without relying on `Buffer`.
 */
export function pemToSpkiBytes(pem: string): Uint8Array {
  const start = pem.indexOf(PEM_HEADER);
  const end = pem.indexOf(PEM_FOOTER);
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Invalid SPKI PEM public key');
  }
  const body = pem.slice(start + PEM_HEADER.length, end);
  const bytes = decodeBase64Strict(body);
  if (!bytes || bytes.length === 0) {
    throw new Error('Invalid base64 in SPKI PEM public key');
  }
  return bytes;
}

/**
 * Verify a base64-encoded detached Ed25519 signature against any key in
 * `publicKeyPems` using Web Crypto (`crypto.subtle`).
 *
 * Supports key rotation: returns `true` if any trusted key validates the
 * signature. Never throws on malformed PEM, invalid base64, unsupported host
 * crypto, or signature mismatch — returns `false` instead.
 */
export async function verifyManifestSignatureAsync(
  rawBytes: Uint8Array,
  signatureBase64: string,
  publicKeyPems: readonly string[],
): Promise<boolean> {
  if (publicKeyPems.length === 0) return false;
  const sigBytes = decodeBase64Strict(signatureBase64);
  if (!sigBytes || sigBytes.length !== ED25519_SIGNATURE_BYTES) return false;

  const subtle = getEd25519Subtle();
  if (!subtle) return false;

  const dataBuffer = rawBytes.slice().buffer;
  const sigBuffer = sigBytes.slice().buffer;

  for (const pem of publicKeyPems) {
    try {
      const spki = pemToSpkiBytes(pem);
      const key = await subtle.importKey(
        'spki',
        spki.slice().buffer,
        { name: 'Ed25519' },
        false,
        ['verify'],
      );
      if (await subtle.verify({ name: 'Ed25519' }, key, sigBuffer, dataBuffer)) {
        return true;
      }
    } catch {
      // Skip malformed key material and try the remaining trusted keys.
    }
  }

  return false;
}
