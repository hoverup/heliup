// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { pemToSpkiBytes, verifyManifestSignatureAsync } from './verify.js';

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64_ALPHABET[(triple >> 18) & 63];
    out += B64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64_ALPHABET[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[triple & 63] : '=';
  }
  return out;
}

interface TestSubtle {
  generateKey(
    algorithm: { name: string },
    extractable: boolean,
    usages: readonly string[],
  ): Promise<{ publicKey: unknown; privateKey: unknown }>;
  exportKey(format: 'spki', key: unknown): Promise<ArrayBuffer>;
  sign(algorithm: { name: string }, key: unknown, data: ArrayBuffer): Promise<ArrayBuffer>;
}

const subtle = (globalThis as unknown as { crypto: { subtle: TestSubtle } }).crypto.subtle;

function spkiToPem(spki: ArrayBuffer): string {
  const b64 = bytesToBase64(new Uint8Array(spki));
  const lines = b64.match(/.{1,64}/g) ?? [];
  return ['-----BEGIN PUBLIC KEY-----', ...lines, '-----END PUBLIC KEY-----'].join('\n');
}

async function generateEd25519Keypair(): Promise<{
  publicKeyPem: string;
  privateKey: unknown;
}> {
  const pair = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const spki = await subtle.exportKey('spki', pair.publicKey);
  return {
    publicKeyPem: spkiToPem(spki),
    privateKey: pair.privateKey,
  };
}

async function signBytes(bytes: Uint8Array, privateKey: unknown): Promise<string> {
  const sig = await subtle.sign({ name: 'Ed25519' }, privateKey, bytes.slice().buffer);
  return bytesToBase64(new Uint8Array(sig));
}

describe('manifest/verify', () => {
  it('decodes valid SPKI PEM keys and rejects malformed PEM', async () => {
    const key = await generateEd25519Keypair();
    const der = pemToSpkiBytes(key.publicKeyPem);
    expect(der.length).toBeGreaterThan(32);

    expect(() => pemToSpkiBytes('not a pem')).toThrow();
    expect(() =>
      pemToSpkiBytes('-----BEGIN PUBLIC KEY-----\n***invalid***\n-----END PUBLIC KEY-----'),
    ).toThrow();
  });

  it('verifies a valid Ed25519 signature', async () => {
    const key = await generateEd25519Keypair();
    const payload = new TextEncoder().encode('{"schemaVersion":1,"sequence":42}');
    const sig = await signBytes(payload, key.privateKey);

    expect(await verifyManifestSignatureAsync(payload, sig, [key.publicKeyPem])).toBe(true);
  });

  it('handles subarray views onto a larger ArrayBuffer', async () => {
    const key = await generateEd25519Keypair();
    const payload = new TextEncoder().encode('{"schemaVersion":1,"sequence":7}');
    const padded = new Uint8Array(payload.length + 10);
    padded.set(payload, 4);
    const view = padded.subarray(4, 4 + payload.length);
    const sig = await signBytes(view, key.privateKey);

    expect(await verifyManifestSignatureAsync(view, sig, [key.publicKeyPem])).toBe(true);
  });

  it('supports multi-key rotation and ignores malformed keys in the list', async () => {
    const oldKey = await generateEd25519Keypair();
    const newKey = await generateEd25519Keypair();
    const payload = new TextEncoder().encode('{"schemaVersion":1,"sequence":99}');
    const sig = await signBytes(payload, newKey.privateKey);

    expect(
      await verifyManifestSignatureAsync(payload, sig, [
        'not-a-pem',
        oldKey.publicKeyPem,
        newKey.publicKeyPem,
      ]),
    ).toBe(true);
  });

  it('rejects tampered bytes and wrong keys', async () => {
    const key1 = await generateEd25519Keypair();
    const key2 = await generateEd25519Keypair();
    const payload = new TextEncoder().encode('{"schemaVersion":1,"sequence":1}');
    const tampered = new TextEncoder().encode('{"schemaVersion":1,"sequence":2}');
    const sig = await signBytes(payload, key1.privateKey);

    expect(await verifyManifestSignatureAsync(tampered, sig, [key1.publicKeyPem])).toBe(false);
    expect(await verifyManifestSignatureAsync(payload, sig, [key2.publicKeyPem])).toBe(false);
  });

  it('returns false without throwing for malformed base64, empty keys, or wrong signature length', async () => {
    const key = await generateEd25519Keypair();
    const payload = new TextEncoder().encode('{"schemaVersion":1}');

    expect(await verifyManifestSignatureAsync(payload, 'not-valid-base64!', [key.publicKeyPem])).toBe(
      false,
    );
    expect(await verifyManifestSignatureAsync(payload, 'AAAA', [key.publicKeyPem])).toBe(false);
    expect(await verifyManifestSignatureAsync(payload, '', [key.publicKeyPem])).toBe(false);
    expect(await verifyManifestSignatureAsync(payload, bytesToBase64(new Uint8Array(64)), [])).toBe(
      false,
    );
    expect(
      await verifyManifestSignatureAsync(payload, bytesToBase64(new Uint8Array(64)), ['bad-pem']),
    ).toBe(false);
  });
});
