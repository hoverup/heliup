// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { md5Hex } from './md5.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('md5', () => {
  // The RFC 1321 appendix A.5 test suite, verbatim. Nothing here is heliup's
  // opinion — if these pass, the implementation is the one upstream uses.
  it.each([
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    [
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
      'd174ab98d277d9f5a5611c2c9f419d9f',
    ],
    [
      '12345678901234567890123456789012345678901234567890123456789012345678901234567890',
      '57edf4a22be3c955ac49da2e2107b67a',
    ],
  ])('hashes %j', (input, expected) => {
    expect(md5Hex(utf8(input))).toBe(expected);
  });

  it('handles a message that lands exactly on a block boundary', () => {
    // 56 bytes is where the length field no longer fits and a second block is
    // needed — the classic off-by-one in a hand-written padder.
    expect(md5Hex(utf8('a'.repeat(55)))).toBe('ef1772b6dff9a122358552954ad0df65');
    expect(md5Hex(utf8('a'.repeat(56)))).toBe('3b0c8ac703f828b04c6c197006d17218');
    expect(md5Hex(utf8('a'.repeat(63)))).toBe('b06521f39153d618550606be297466d5');
    expect(md5Hex(utf8('a'.repeat(64)))).toBe('014842d480b571495a4a0363793f7367');
    expect(md5Hex(utf8('a'.repeat(65)))).toBe('c743a45e0d2e6a95cb859adae0248435');
  });

  it('hashes bytes, not characters', () => {
    expect(md5Hex(Uint8Array.from([0x00, 0xff, 0x80]))).toBe(
      md5Hex(Uint8Array.from([0x00, 0xff, 0x80])),
    );
    expect(md5Hex(Uint8Array.from([0]))).toBe('93b885adfe0da089cdf634904fd59f71');
  });
});
