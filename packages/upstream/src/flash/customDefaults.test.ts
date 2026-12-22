// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  CUSTOM_DEFAULTS_POINTER_ADDRESS,
  CUSTOM_DEFAULTS_PREFIX,
  CustomDefaultsError,
  boardConfigKey,
  buildCustomDefaults,
  customDefaultsPresent,
  insertCustomDefaults,
  readCustomDefaultsRegion,
} from './customDefaults.js';
import { type FlatImage } from '@heliup/core';

const FLASH_BASE = 0x08000000;

/**
 * An image shaped like a real Rotorflight unified build.
 *
 * The pointer values are the ones read out of the SHIPPED
 * `rotorflight_4.6.0_STM32F405.hex` — its record at 0x08002800 is
 * `:08280000082800080040000850`, little-endian 0x08002808 and 0x08004000. A
 * made-up pair would have proved only that the reader agrees with the test.
 */
function image(over: { start?: number; end?: number; fill?: number } = {}): FlatImage {
  const bytes = new Uint8Array(0x8000).fill(0xff);
  const view = new DataView(bytes.buffer);
  const at = CUSTOM_DEFAULTS_POINTER_ADDRESS - FLASH_BASE;
  view.setUint32(at, over.start ?? 0x08002808, true);
  view.setUint32(at + 4, over.end ?? 0x08004000, true);
  if (over.fill !== undefined) {
    bytes.fill(over.fill, 0x2808, 0x4000);
  }
  return { startAddress: FLASH_BASE, image: bytes };
}

const header = { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' };

describe('readCustomDefaultsRegion', () => {
  it('reads the bounds the firmware published, rather than assuming them', () => {
    // They come from the build's linker script, so they are a property of the
    // image and not a constant heliup may carry.
    expect(readCustomDefaultsRegion(image())).toEqual({
      startAddress: 0x08002808,
      endAddress: 0x08004000,
      size: 6136,
    });
  });

  it('reports no region for firmware built without custom defaults', () => {
    // Equal bounds are how such a build says so. Not an error: plenty of
    // firmware has nothing to insert and nothing missing.
    expect(readCustomDefaultsRegion(image({ start: 0, end: 0 }))).toBeUndefined();
  });

  it('refuses to read a size out of bounds that are not a pointer pair', () => {
    // Reversed or out-of-image values mean heliup is reading somebody else's
    // bytes, and treating those as a length is how a splice lands anywhere.
    expect(readCustomDefaultsRegion(image({ start: 0x08004000, end: 0x08002808 }))).toBeUndefined();
    expect(readCustomDefaultsRegion(image({ start: 0x08002808, end: 0x09000000 }))).toBeUndefined();
  });

  it('is undefined for an image that does not cover the pointer at all', () => {
    expect(
      readCustomDefaultsRegion({ startAddress: 0x08010000, image: new Uint8Array(16) }),
    ).toBeUndefined();
  });
});

describe('customDefaultsPresent', () => {
  it('is FALSE for an untouched release hex, which is the whole bug', () => {
    // The shipped image reserves the area and leaves it 0xFF. heliup flashed
    // exactly this and produced a board with no motor outputs, no gyro
    // orientation, and no ESC telemetry.
    expect(customDefaultsPresent(image())).toBe(false);
  });

  it('is true once a board config has been written in', () => {
    const written = insertCustomDefaults(image(), buildCustomDefaults('board_name X\n', header));
    expect(customDefaultsPresent(written)).toBe(true);
  });

  it('is false for an area holding something the firmware would not recognise', () => {
    // The firmware matches on the prefix and ignores the area without it, so
    // heliup may not call an image configured on weaker evidence than that.
    expect(customDefaultsPresent(image({ fill: 0x41 }))).toBe(false);
  });
});

describe('buildCustomDefaults', () => {
  it('writes the header the firmware matches on', () => {
    const built = buildCustomDefaults('board_name GOOSKY_F4MINI\n', {
      ...header,
      hash: 'abc1234',
      date: '2026-01-02',
    });
    expect(built.startsWith(CUSTOM_DEFAULTS_PREFIX)).toBe(true);
    expect(built).toContain('# config: GOOSKY_F4MINI');
    expect(built).toContain('# make: GSKY');
    expect(built).toContain('# hash: abc1234');
    expect(built).toContain('\n##\n');
    expect(built).toContain('board_name GOOSKY_F4MINI');
  });

  it("drops the source file's own manufacturer_id comment, as upstream does", () => {
    const built = buildCustomDefaults(
      '# config: manufacturer_id: GSKY\nboard_name X\n',
      header,
    );
    expect(built).not.toContain('manufacturer_id: GSKY');
    expect(built).toContain('board_name X');
  });
});

describe('insertCustomDefaults', () => {
  it('writes the config, NUL-terminated, where the firmware will look', () => {
    const defaults = buildCustomDefaults('board_name GOOSKY_F4MINI\n', header);
    const written = insertCustomDefaults(image(), defaults);

    const at = 0x08002808 - FLASH_BASE;
    const bytes = new TextEncoder().encode(defaults);
    expect([...written.image.subarray(at, at + bytes.length)]).toEqual([...bytes]);
    // The firmware reads to the terminator; without it it would run on into
    // whatever follows.
    expect(written.image[at + bytes.length]).toBe(0);
  });

  it('COPIES the image rather than editing verified bytes in place', () => {
    // A FlatImage is often the hash-checked bytes of a pinned artifact.
    // Mutating it would make the hash that was verified describe something
    // that no longer exists.
    const original = image();
    const before = new Uint8Array(original.image);
    insertCustomDefaults(original, buildCustomDefaults('board_name X\n', header));
    expect([...original.image]).toEqual([...before]);
  });

  it('refuses a config that does not carry the prefix', () => {
    expect(() => insertCustomDefaults(image(), 'board_name X\n')).toThrow(CustomDefaultsError);
  });

  it('refuses a config too big for the area rather than truncating it', () => {
    // The firmware reads to the NUL, so a truncated config is a board
    // configured up to whichever line happened to fit — which is worse than
    // none at all, because it looks configured.
    const huge = buildCustomDefaults(`${'set x = 1\n'.repeat(1000)}`, header);
    expect(() => insertCustomDefaults(image(), huge)).toThrow(/6136/);
  });

  it('refuses an area that is not blank, rather than replacing what is there', () => {
    const once = insertCustomDefaults(image(), buildCustomDefaults('board_name X\n', header));
    expect(() => insertCustomDefaults(once, buildCustomDefaults('board_name Y\n', header))).toThrow(
      /not blank/,
    );
  });

  it('refuses firmware with no area at all', () => {
    expect(() =>
      insertCustomDefaults(image({ start: 0, end: 0 }), buildCustomDefaults('x\n', header)),
    ).toThrow(/reserves no custom-defaults area/);
  });

  it('leaves the rest of the image byte-identical', () => {
    // A splice that disturbed the firmware would be a far worse bug than the
    // one it fixes.
    const original = image();
    const written = insertCustomDefaults(original, buildCustomDefaults('board_name X\n', header));
    const at = 0x2808;
    expect([...written.image.subarray(0, at)]).toEqual([...original.image.subarray(0, at)]);
    expect([...written.image.subarray(0x4000)]).toEqual([...original.image.subarray(0x4000)]);
  });
});

describe('boardConfigKey', () => {
  it('names the file the way rotorflight-targets does', () => {
    // Both halves come off the board over MSP. The FIRMWARE artifact is keyed
    // by MCU (STM32F405) and this is keyed by board — two different questions,
    // and heliup needs both answered to flash one aircraft correctly.
    expect(boardConfigKey('GSKY', 'GOOSKY_F4MINI')).toBe('GSKY-GOOSKY_F4MINI');
  });
});
