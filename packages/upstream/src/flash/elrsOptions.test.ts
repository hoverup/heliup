// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { md5 } from '@heliup/core';
import {
  ELRS_HARDWARE_OFFSET,
  ELRS_HARDWARE_SIZE,
  ELRS_OPTIONS_OFFSET,
  ELRS_OPTIONS_SIZE,
  EspImageError,
  findEspTargetNames,
  findFirmwareEnd,
} from './espImage.js';
import {
  ElrsOptionsError,
  appendElrsOptions,
  carryElrsOptions,
  deriveElrsUid,
  readElrsNames,
  readElrsOptions,
} from './elrsOptions.js';

/**
 * A minimal but structurally real ESP8285 image: outer header claiming two
 * segments, the actual header a page in, then `segments` segments.
 */
function esp8285Image(segments: readonly number[], trailer = new Uint8Array(0)): Uint8Array {
  const body: number[] = [];
  for (const size of segments) {
    body.push(0, 0, 0, 0x40); // load address
    body.push(size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >> 24) & 0xff);
    for (let i = 0; i < size; i++) body.push(i & 0xff);
  }
  const inner = [0xe9, segments.length, 0, 0, 0, 0, 0, 0, ...body];
  const image = new Uint8Array(0x1000 + inner.length + trailer.length);
  image.set([0xe9, 2, 0, 0, 0, 0, 0, 0]); // outer header: segments === 2 -> "it's an 8285"
  image.set(inner, 0x1000);
  image.set(trailer, 0x1000 + inner.length);
  return image;
}

const bare = (): Uint8Array => esp8285Image([64, 128]);

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');

/**
 * The RECEIVER's own matcher, not heliup's reader — transcribed from
 * `WebUploadDataHandler()` (`ExpressLRS/src/lib/WIFI/devWIFI.cpp`, 4.1.0):
 *
 *     if (data[i] == target_name[target_pos]) {
 *       ++target_pos;
 *       if (target_pos >= target_name_size) target_seen = true;
 *     } else {
 *       target_pos = 0; // Startover
 *     }
 *
 * with `target_name[] = "\xBE\xEF\xCA\xFE" STR(TARGET_NAME)` and
 * `target_name_size = sizeof(target_name)` — which INCLUDES the terminating
 * NUL. Deliberately naive, including the `target_pos = 0` restart with no
 * KMP-style fallback, because that is what the device does: a test that used
 * heliup's own `findEspTargetNames` here would only prove heliup agrees with
 * itself. `target_seen` false is the `{"status": "mismatch"}` answer.
 */
function receiverAcceptsUpload(image: Uint8Array, runningTargetName: string): boolean {
  const pattern = Uint8Array.from([
    0xbe,
    0xef,
    0xca,
    0xfe,
    ...new TextEncoder().encode(runningTargetName),
    0x00, // sizeof() counts the NUL
  ]);
  let position = 0;
  for (const byte of image) {
    if (byte === pattern[position]) {
      position++;
      if (position >= pattern.length) return true;
    } else {
      position = 0;
    }
  }
  return false;
}

describe('findFirmwareEnd', () => {
  it('walks an ESP8285 image to the end of its segments', () => {
    const image = bare();
    const { offset, is8285 } = findFirmwareEnd(image);
    expect(is8285).toBe(true);
    // 0x1000 header + 8, two segments of (8 header + payload), rounded up to 16.
    const raw = 0x1000 + 8 + (8 + 64) + (8 + 128);
    expect(offset).toBe((raw + 16) & ~15);
  });

  it('rejects something that is not an ESP image at all', () => {
    const notAnImage = new Uint8Array(64);
    notAnImage[0] = 0x7f; // ELF, say
    expect(() => findFirmwareEnd(notAnImage)).toThrow(EspImageError);
    expect(() => findFirmwareEnd(notAnImage)).toThrow(/bad magic/);
  });

  it('refuses an image whose segment table runs off the end', () => {
    const image = esp8285Image([64]);
    // Claim a segment far larger than the file.
    const view = new DataView(image.buffer);
    view.setUint32(0x1000 + 8 + 4, 0x10000, true);
    expect(() => findFirmwareEnd(image)).toThrow(/past the end/);
  });

  it('adds the extra 32 bytes only for a non-8285 image', () => {
    // Three outer segments means the 8285 branch is not taken.
    const body: number[] = [0, 0, 0, 0x40, 16, 0, 0, 0, ...new Array<number>(16).fill(0)];
    const image = new Uint8Array(24 + body.length + 4096);
    image.set([0xe9, 1, 0, 0, 0, 0, 0, 0]);
    image.set(body, 24);
    const { offset, is8285 } = findFirmwareEnd(image);
    expect(is8285).toBe(false);
    expect(offset).toBe((((24 + body.length) + 16) & ~15) + 32);
  });
});

describe('deriveElrsUid', () => {
  it('hashes a phrase exactly as generateUID does', () => {
    const phrase = 'heliup test phrase';
    const expected = md5(new TextEncoder().encode(`-DMY_BINDING_PHRASE="${phrase}"`)).subarray(0, 6);
    expect([...deriveElrsUid(phrase)]).toEqual([...expected]);
  });

  it('takes 4 to 6 comma-separated bytes literally, left-padded to six', () => {
    // "as only 4 are needed to bind" — the pad goes on the FRONT.
    expect([...deriveElrsUid('1,2,3,4')]).toEqual([0, 0, 1, 2, 3, 4]);
    expect([...deriveElrsUid('1,2,3,4,5')]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...deriveElrsUid('1,2,3,4,5,6')]).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...deriveElrsUid('255,0,255,0')]).toEqual([0, 0, 255, 0, 255, 0]);
  });

  it('falls back to the hash when the numeric form does not apply', () => {
    const hashed = (phrase: string): number[] => [
      ...md5(new TextEncoder().encode(`-DMY_BINDING_PHRASE="${phrase}"`)).subarray(0, 6),
    ];
    // Too few, too many, out of range, and not numbers at all.
    expect([...deriveElrsUid('1,2,3')]).toEqual(hashed('1,2,3'));
    expect([...deriveElrsUid('1,2,3,4,5,6,7')]).toEqual(hashed('1,2,3,4,5,6,7'));
    expect([...deriveElrsUid('1,2,3,256')]).toEqual(hashed('1,2,3,256'));
    expect([...deriveElrsUid('one,two,three,four')]).toEqual(hashed('one,two,three,four'));
  });

  it('always produces six bytes', () => {
    for (const phrase of ['', 'a', 'a much longer bind phrase than anyone would type', '1,2,3,4']) {
      expect(deriveElrsUid(phrase)).toHaveLength(6);
    }
  });
});

describe('appendElrsOptions', () => {
  it('reads back what it wrote, at the offsets the receiver looks at', () => {
    const image = bare();
    const patched = appendElrsOptions({
      image,
      options: { uid: [1, 2, 3, 4, 5, 6], domain: 0, 'flash-discriminator': 0xdeadbeef },
      productName: 'BetaFPV 2.4GHz Nano RX',
      luaName: 'BFPV Nano 2G4RX',
      layout: '{"serial_rx":3}',
    });
    expect(readElrsOptions(patched)).toEqual({
      uid: [1, 2, 3, 4, 5, 6],
      domain: 0,
      'flash-discriminator': 0xdeadbeef,
    });
    expect(readElrsNames(patched)).toEqual({
      product: 'BetaFPV 2.4GHz Nano RX',
      device: 'BFPV Nano 2G4RX',
    });
  });

  it('puts the block exactly at the firmware end', () => {
    const image = bare();
    const { offset } = findFirmwareEnd(image);
    const patched = appendElrsOptions({ image, options: { uid: [1, 2, 3, 4, 5, 6] } });
    expect(patched.length).toBe(offset + 128 + 16 + 512 + 2048);
    // The firmware itself is byte-identical up to its own end.
    expect([...patched.subarray(0, image.length)]).toEqual([...image]);
  });

  it('zero-fills the gap when the 16-byte rounding lands past the end', () => {
    // A release image that ends on its last segment is a few bytes short of
    // the rounded boundary. Upstream seeks past EOF and writes, which the
    // filesystem fills with zeroes; the block must still start on the
    // boundary the receiver computes, not wherever the file happened to end.
    const image = bare();
    const { offset } = findFirmwareEnd(image);
    expect(offset).toBeGreaterThan(image.length);
    const patched = appendElrsOptions({ image, options: { uid: [1, 2, 3, 4, 5, 6] } });
    expect([...patched.subarray(image.length, offset)].every((byte) => byte === 0)).toBe(true);
    expect(readElrsOptions(patched)?.uid).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('replaces an existing block rather than appending a second one', () => {
    const once = appendElrsOptions({ image: bare(), options: { uid: [1, 1, 1, 1, 1, 1] } });
    const twice = appendElrsOptions({ image: once, options: { uid: [2, 2, 2, 2, 2, 2] } });
    expect(twice.length).toBe(once.length);
    expect(readElrsOptions(twice)?.uid).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it('refuses a field that does not fit rather than truncating it', () => {
    // A silently truncated options JSON is unparseable on the device, which is
    // the failure mode that leaves a receiver with no options at all.
    expect(() =>
      appendElrsOptions({
        image: bare(),
        options: { 'wifi-ssid': 'x'.repeat(600) },
      }),
    ).toThrow(ElrsOptionsError);
    expect(() =>
      appendElrsOptions({ image: bare(), options: {}, luaName: 'a name far too long' }),
    ).toThrow(/does not fit in 16 bytes/);
  });

  it('leaves the hardware layout zeroed when none is supplied', () => {
    const patched = appendElrsOptions({ image: bare(), options: { uid: [1, 2, 3, 4, 5, 6] } });
    const { offset } = findFirmwareEnd(patched);
    const layout = patched.subarray(offset + ELRS_HARDWARE_OFFSET);
    expect(layout.every((byte) => byte === 0)).toBe(true);
  });
});

describe('appendElrsOptions — the prior_target_name trailer', () => {
  const options = { uid: [1, 2, 3, 4, 5, 6] };

  it('writes the bytes appendToFirmware writes, right after the layout field', () => {
    // UnifiedConfiguration.py: appendToFirmware()
    //   firmware_file.write(b'\xBE\xEF\xCA\xFE')
    //   firmware_file.write(config['prior_target_name'].upper().encode())
    //   firmware_file.write(b'\0')
    // targets.json @ 8c636b3: betafpv.rx_2400.nano prior_target_name is
    // "BETAFPV_Nano_2400_RX" — mixed case in the data, uppercased on write.
    const patched = appendElrsOptions({
      image: bare(),
      options,
      priorTargetName: 'BETAFPV_Nano_2400_RX',
    });
    const { offset } = findFirmwareEnd(patched);
    const trailer = patched.subarray(offset + ELRS_HARDWARE_OFFSET + ELRS_HARDWARE_SIZE);
    expect(hex(trailer)).toBe(
      ['be', 'ef', 'ca', 'fe']
        .concat([...new TextEncoder().encode('BETAFPV_NANO_2400_RX')].map((b) => b.toString(16)))
        .concat(['00'])
        .join(' '),
    );
  });

  it('makes the receiver`s own matcher accept the upload', () => {
    // The point of the whole exercise: a receiver still running the
    // pre-unified vendor build is scanning for BETAFPV_NANO_2400_RX, a string
    // a unified image does not otherwise contain.
    const withoutTrailer = appendElrsOptions({ image: bare(), options });
    expect(receiverAcceptsUpload(withoutTrailer, 'BETAFPV_NANO_2400_RX')).toBe(false);

    const withTrailer = appendElrsOptions({
      image: bare(),
      options,
      priorTargetName: 'BETAFPV_Nano_2400_RX',
    });
    expect(receiverAcceptsUpload(withTrailer, 'BETAFPV_NANO_2400_RX')).toBe(true);
  });

  it('does not help a receiver looking for a different target', () => {
    const patched = appendElrsOptions({
      image: bare(),
      options,
      priorTargetName: 'BETAFPV_Nano_2400_RX',
    });
    expect(receiverAcceptsUpload(patched, 'HAPPYMODEL_EP_2400_RX')).toBe(false);
    // Nor a prefix of it: sizeof() includes the NUL, so the match is exact.
    expect(receiverAcceptsUpload(patched, 'BETAFPV_NANO_2400')).toBe(false);
  });

  it('writes nothing at all when the target has no prior name', () => {
    // 204 of the 326 targets.json entries have no prior_target_name, and
    // upstream writes no trailer for them.
    const patched = appendElrsOptions({ image: bare(), options });
    const { offset } = findFirmwareEnd(patched);
    expect(patched.length).toBe(offset + 128 + 16 + 512 + 2048);
    expect(findEspTargetNames(patched)).toEqual([]);
  });

  it('replaces the trailer rather than stacking a second one', () => {
    const once = appendElrsOptions({ image: bare(), options, priorTargetName: 'FIRST_RX' });
    const twice = appendElrsOptions({ image: once, options, priorTargetName: 'SECOND_RX' });
    expect(findEspTargetNames(twice)).toEqual(['SECOND_RX']);
    expect(twice.length).toBe(once.length + 1); // "SECOND_RX" is one byte longer
  });

  it('leaves the fields the receiver reads at boot exactly where they were', () => {
    // The trailer sits past the hardware layout, so nothing before it moves.
    const patched = appendElrsOptions({
      image: bare(),
      options,
      productName: 'BETAFPV 2.4GHz Nano RX',
      luaName: 'BFPV Nano 2G4RX',
      priorTargetName: 'BETAFPV_Nano_2400_RX',
    });
    expect(readElrsOptions(patched)).toEqual(options);
    expect(readElrsNames(patched)).toEqual({
      product: 'BETAFPV 2.4GHz Nano RX',
      device: 'BFPV Nano 2G4RX',
    });
  });

  it('accepts the shapes real prior_target_names actually have', () => {
    // Checked against targets.json @ 8c636b3: of the 81 distinct values the
    // charset is [A-Za-z0-9_] plus a hyphen AND a space. Restricting the
    // trailer to [A-Z0-9_] would look tidy and would refuse real upstream
    // data, so the rule is "printable ASCII" and nothing narrower.
    for (const name of ['Jumper_AION_2400_T-Pro_TX', 'Vario 2400RX', 'BETAFPV_Nano_2400_RX']) {
      const patched = appendElrsOptions({ image: bare(), options, priorTargetName: name });
      expect(findEspTargetNames(patched)).toEqual([name.toUpperCase()]);
      expect(receiverAcceptsUpload(patched, name.toUpperCase())).toBe(true);
    }
  });

  it('refuses a name the receiver could not match instead of writing it', () => {
    // An embedded NUL truncates the string the device compares against, and a
    // non-ASCII byte cannot appear in a name that came from a PIOENV or from
    // targets.json. Both are refusals, not repairs.
    expect(() =>
      appendElrsOptions({ image: bare(), options, priorTargetName: 'BAD\u0000NAME' }),
    ).toThrow(ElrsOptionsError);
    expect(() =>
      appendElrsOptions({ image: bare(), options, priorTargetName: 'CAFÉ_RX' }),
    ).toThrow(/cannot match/);
    expect(() => appendElrsOptions({ image: bare(), options, priorTargetName: '' })).toThrow(
      /empty/,
    );
  });
});

describe('findEspTargetNames', () => {
  const magic = [0xbe, 0xef, 0xca, 0xfe];
  const embed = (...names: readonly string[]): Uint8Array => {
    const bytes: number[] = [0x00, 0x11, 0x22];
    for (const name of names) {
      bytes.push(...magic, ...new TextEncoder().encode(name), 0x00);
      bytes.push(0x33, 0x44);
    }
    return Uint8Array.from(bytes);
  };

  it('reports the compiled-in name and the trailer, in image order', () => {
    // What a heliup-prepared unified image looks like to the receiver: its own
    // options.cpp constant, then the appended prior name.
    expect(findEspTargetNames(embed('UNIFIED_ESP8285_2400_RX', 'BETAFPV_NANO_2400_RX'))).toEqual([
      'UNIFIED_ESP8285_2400_RX',
      'BETAFPV_NANO_2400_RX',
    ]);
  });

  it('requires the terminating NUL, because sizeof() counts it', () => {
    const unterminated = Uint8Array.from([...magic, ...new TextEncoder().encode('NO_NUL_HERE')]);
    expect(findEspTargetNames(unterminated)).toEqual([]);
  });

  it('ignores a magic run in the code segment that is not followed by a name', () => {
    // 0xBE 0xEF 0xCA 0xFE can occur by accident in compiled code; what follows
    // it there is not printable ASCII terminated by a NUL.
    const coincidence = Uint8Array.from([...magic, 0x01, 0x02, 0x03, 0x00, 0x00]);
    expect(findEspTargetNames(coincidence)).toEqual([]);
    // Nor an immediately-empty one.
    expect(findEspTargetNames(Uint8Array.from([...magic, 0x00, 0x00]))).toEqual([]);
  });

  it('refuses a run longer than any real target name', () => {
    const runaway = Uint8Array.from([
      ...magic,
      ...new TextEncoder().encode('A'.repeat(200)),
      0x00,
      0x00,
    ]);
    expect(findEspTargetNames(runaway)).toEqual([]);
  });
});

describe('readElrsOptions', () => {
  it('reports a bare release image as having no options', () => {
    expect(readElrsOptions(bare())).toBeUndefined();
  });

  it('treats an erased (0xFF) block as absent, as the firmware does', () => {
    const image = appendElrsOptions({ image: bare(), options: { uid: [1, 2, 3, 4, 5, 6] } });
    const { offset } = findFirmwareEnd(image);
    image.fill(0xff, offset + ELRS_OPTIONS_OFFSET, offset + ELRS_OPTIONS_OFFSET + 4);
    expect(readElrsOptions(image)).toBeUndefined();
  });

  it('raises on a present-but-corrupt block instead of pretending it is absent', () => {
    // This is the case that bricks the options: the receiver's loader returns
    // on a parse error BEFORE it reads the LittleFS copy.
    const image = appendElrsOptions({ image: bare(), options: { uid: [1, 2, 3, 4, 5, 6] } });
    const { offset } = findFirmwareEnd(image);
    image.set(new TextEncoder().encode('{"uid":[1,2'), offset + ELRS_OPTIONS_OFFSET);
    image.fill(0, offset + ELRS_OPTIONS_OFFSET + 11, offset + ELRS_OPTIONS_OFFSET + ELRS_OPTIONS_SIZE);
    expect(() => readElrsOptions(image)).toThrow(/no options at all/);
  });
});

describe('carryElrsOptions', () => {
  it('keeps the old settings and replaces the identity', () => {
    const carried = carryElrsOptions({
      previous: { 'wifi-ssid': 'home', 'rcvr-uart-baud': 420000, uid: [9, 9, 9, 9, 9, 9] },
      uid: Uint8Array.from([1, 2, 3, 4, 5, 6]),
      flashDiscriminator: 0x12345678,
    });
    expect(carried['wifi-ssid']).toBe('home');
    expect(carried['rcvr-uart-baud']).toBe(420000);
    expect(carried.uid).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('always mints a fresh flash-discriminator', () => {
    // Reusing the old one would let a stale /options.json in LittleFS override
    // the flash heliup just wrote.
    const carried = carryElrsOptions({
      previous: { 'flash-discriminator': 0xaaaaaaaa },
      uid: Uint8Array.from([1, 2, 3, 4, 5, 6]),
      flashDiscriminator: 0xbbbbbbbb,
    });
    expect(carried['flash-discriminator']).toBe(0xbbbbbbbb);
  });

  it('works with no previous options at all', () => {
    const carried = carryElrsOptions({
      uid: deriveElrsUid('my bind phrase'),
      flashDiscriminator: 1,
    });
    expect(carried.uid).toHaveLength(6);
  });

  it('refuses a uid that is not six bytes', () => {
    expect(() =>
      carryElrsOptions({ uid: Uint8Array.from([1, 2, 3]), flashDiscriminator: 1 }),
    ).toThrow(/must be 6 bytes/);
  });
});
