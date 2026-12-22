// SPDX-License-Identifier: GPL-3.0-only

/**
 * MD5, because an ExpressLRS bind phrase is turned into a UID with it and
 * `crypto.subtle` deliberately does not offer MD5.
 *
 * This is NOT here as a security primitive and must never be used as one. It
 * exists to reproduce one specific upstream computation byte for byte:
 *
 *   uid = md5('-DMY_BINDING_PHRASE="' + phrase + '"')[0:6]
 *
 * (`src/python/binary_configurator.py: generateUID()`). Get it wrong and the
 * receiver comes up bound to nothing.
 *
 * Implemented from RFC 1321 and checked against that document's own test
 * suite in `md5.test.ts`.
 */

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/** K[i] = floor(2^32 * abs(sin(i + 1))), per RFC 1321. */
const K = new Uint32Array(64);
for (let index = 0; index < 64; index++) {
  K[index] = Math.floor(Math.abs(Math.sin(index + 1)) * 0x100000000) >>> 0;
}

const rotateLeft = (value: number, by: number): number =>
  ((value << by) | (value >>> (32 - by))) >>> 0;

export function md5(input: Uint8Array): Uint8Array {
  // Pad: a 0x80 byte, zeroes, then the length in bits as u64 LE.
  const bitLength = input.length * 8;
  const paddedLength = (((input.length + 8) >>> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  // Lengths beyond 2^32 bits (512 MB) cannot arise here; the high word stays 0.
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let chunk = 0; chunk < paddedLength; chunk += 64) {
    for (let word = 0; word < 16; word++) M[word] = view.getUint32(chunk + word * 4, true);

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const temp = d;
      d = c;
      c = b;
      b = (b + rotateLeft((a + f + K[i]! + M[g]!) >>> 0, S[i]!)) >>> 0;
      a = temp;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  const out = new DataView(digest.buffer);
  out.setUint32(0, a0, true);
  out.setUint32(4, b0, true);
  out.setUint32(8, c0, true);
  out.setUint32(12, d0, true);
  return digest;
}

export function md5Hex(input: Uint8Array): string {
  return [...md5(input)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
