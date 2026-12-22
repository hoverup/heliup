// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FatSdVolume } from '@heliup/core';
import {
  EDGETX_BIN_FLAVOURS,
  EDGETX_UF2_FLAVOURS,
  EdgeTxPlacementRefusedError,
  UF2_BLOCK_SIZE,
  Uf2ParseError,
  applyEdgeTxFirmwarePlacement,
  edgeTxInstallRoute,
  findEdgeTxStamps,
  inspectEdgeTxFirmwareImage,
  inspectEdgeTxProvisioning,
  isUf2,
  parseEdgeTxStamp,
  parseUf2,
  planEdgeTxFirmwarePlacement,
} from './edgetx.js';

/**
 * Every literal in this file was read out of the real v2.12.2 release —
 * `edgetx-firmware-v2.12.2.zip`, sha256
 * a97a9d869d1dd163839689c79f20f2c117149d8099c8f7f886acf21d9c716860, downloaded
 * from GitHub on 2026-08-05 — and cross-checked against the source that
 * generates it. Only build METADATA is reproduced here; no bytes of EdgeTX's
 * (GPLv2) machine code are embedded, which is why the fixtures below place real
 * stamps at real offsets in buffers that are otherwise zero.
 *
 *   file                    stamp offsets   stamp
 *   tx16s-3673c51.bin       434, 131520     edgetx-tx16s-v2.12.2 (3673c518)
 *   boxer-3673c51.bin       398, 33168      edgetx-boxer-2.12.2 (3673c518)
 *   x9dp2019-3673c51.bin    398, 33168      edgetx-x9d+2019-2.12.2 (3673c518)
 *   x9e-hall-3673c51.bin    398, ...        edgetx-x9e-2.12.2 (3673c518)
 *   t15-3673c51.bin         ...             edgetx-t15-v2.12.2 (3673c518)
 *   tx15-3673c51.uf2        0x0800029e,     edgetx-tx15-v2.12.2 (3673c518)
 *                           0x900002a8
 *
 * The first offset in each `.bin` is `.bootversiondata` (the bootloader's copy)
 * and the second is `.fwversiondata` just past `BOOTLOADER_SIZE` — 0x20000 for
 * the horus targets (`targets/horus/board.h:53`), 0x8000 for taranis
 * (`targets/taranis/board.h:45`), which is exactly 131072+448 and 32768+400.
 */

const TX16S_STAMP = 'edgetx-tx16s-v2.12.2 (3673c518)';
const BOXER_STAMP = 'edgetx-boxer-2.12.2 (3673c518)';
const X9DP_STAMP = 'edgetx-x9d+2019-2.12.2 (3673c518)';
const TX15_STAMP = 'edgetx-tx15-v2.12.2 (3673c518)';

/** A real string from the QSPI region of `tx15-3673c51.uf2`. It is not a stamp. */
const DOC_URL = 'edgetx-user-manual/b-and-w-radios/model-select/setup#function-switches';

function putAscii(buffer: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) buffer[offset + i] = text.charCodeAt(i);
  buffer[offset + text.length] = 0;
}

/** A `.bin` shaped like a real one: two identical stamps at the real offsets. */
function binImage(stamp: string, bootOffset: number, fwOffset: number): Uint8Array {
  const data = new Uint8Array(fwOffset + 4096);
  putAscii(data, bootOffset, stamp);
  putAscii(data, fwOffset, stamp);
  return data;
}

describe('parseEdgeTxStamp', () => {
  it('parses the four forms the v2.12.2 release actually ships', () => {
    // Colour builds stamp VERSION_TAG (leading `v`), b&w builds stamp
    // VERSION_PREFIX VERSION (no `v`) — stamp.cpp:82-94. Both are real.
    expect(parseEdgeTxStamp(TX16S_STAMP)).toEqual({
      fork: 'edgetx',
      flavour: 'tx16s',
      version: 'v2.12.2',
      gitRevision: '3673c518',
    });
    expect(parseEdgeTxStamp(BOXER_STAMP)).toEqual({
      fork: 'edgetx',
      flavour: 'boxer',
      version: '2.12.2',
      gitRevision: '3673c518',
    });
    // `set(FLAVOUR x9d+2019)` — targets/taranis/CMakeLists.txt:62. The flavour
    // is NOT [a-z0-9], and it is NOT the release filename prefix (x9dp2019).
    expect(parseEdgeTxStamp(X9DP_STAMP)).toEqual({
      fork: 'edgetx',
      flavour: 'x9d+2019',
      version: '2.12.2',
      gitRevision: '3673c518',
    });
    // x9e-hall-3673c51.bin carries flavour `x9e`: the build name has a hyphen
    // the flavour does not. Parsing a flavour out of a filename is wrong twice.
    expect(parseEdgeTxStamp('edgetx-x9e-2.12.2 (3673c518)')?.flavour).toBe('x9e');
  });

  it('accepts opentx and a stamp with no git revision', () => {
    expect(parseEdgeTxStamp('opentx-x9d+-2.3.15')).toEqual({
      fork: 'opentx',
      flavour: 'x9d+',
      version: '2.3.15',
    });
  });

  it('refuses the documentation URL that shares the magic', () => {
    // Real string, present in every colour image. It starts with `edgetx-`, so
    // a scanner that trusts the magic reports flavour "user" and version
    // "manual/b-and-w-radios/...". Requiring a parseable version is what stops
    // that becoming a firmware heliup thinks it understands.
    expect(parseEdgeTxStamp(DOC_URL)).toBeNull();
  });

  it('refuses a stamp with no version and one with no flavour', () => {
    expect(parseEdgeTxStamp('edgetx-tx15')).toBeNull();
    expect(parseEdgeTxStamp('edgetx--2.12.2')).toBeNull();
    expect(parseEdgeTxStamp('rotorflight-4.6.0')).toBeNull();
  });
});

describe('findEdgeTxStamps', () => {
  it('finds both stamps in a colour .bin at the real offsets', () => {
    const data = binImage(TX16S_STAMP, 434, 131520);
    const scan = findEdgeTxStamps(data);
    expect(scan.stamps.map((stamp) => stamp.offset)).toEqual([434, 131520]);
    expect(scan.stamps[0]?.flavour).toBe('tx16s');
    expect(scan.stamps[0]?.raw).toBe(TX16S_STAMP);
    expect(scan.unparsed).toEqual([]);
  });

  it('reports a magic it could not parse instead of dropping it', () => {
    const data = new Uint8Array(4096);
    putAscii(data, 100, DOC_URL);
    const scan = findEdgeTxStamps(data);
    expect(scan.stamps).toEqual([]);
    expect(scan.unparsed).toEqual([{ offset: 100, raw: DOC_URL }]);
  });
});

describe('inspectEdgeTxFirmwareImage — .bin', () => {
  it('reads flavour, version and route off a colour image', () => {
    const image = inspectEdgeTxFirmwareImage(binImage(TX16S_STAMP, 434, 131520));
    expect(image.format).toBe('bin');
    expect(image.flavour).toMatchObject({ status: 'read', value: 'tx16s' });
    expect(image.version).toMatchObject({ status: 'read', value: 'v2.12.2' });
    expect(image.gitRevision).toMatchObject({ status: 'read', value: '3673c518' });
    expect(image.route).toMatchObject({ status: 'read', value: 'sd-bootloader' });
  });

  it('reads a b&w image whose version carries no v', () => {
    const image = inspectEdgeTxFirmwareImage(binImage(BOXER_STAMP, 398, 33168));
    expect(image.flavour).toMatchObject({ status: 'read', value: 'boxer' });
    expect(image.version).toMatchObject({ status: 'read', value: '2.12.2' });
  });

  it('is unreadable, not wrong, when two stamps disagree', () => {
    // A file assembled from two releases reaches a bootloader that checks
    // neither a CRC nor a signature. heliup refuses to name it rather than
    // naming whichever stamp came first.
    const data = new Uint8Array(140000);
    putAscii(data, 434, TX16S_STAMP);
    putAscii(data, 131520, BOXER_STAMP);
    const image = inspectEdgeTxFirmwareImage(data);
    expect(image.flavour.status).toBe('unreadable');
    expect(image.stamps).toHaveLength(2);
  });

  it('is unreadable, not absent, when the magic is there and nothing parses', () => {
    const data = new Uint8Array(4096);
    putAscii(data, 8, DOC_URL);
    const image = inspectEdgeTxFirmwareImage(data);
    expect(image.flavour.status).toBe('unreadable');
    if (image.flavour.status === 'unreadable') {
      expect(image.flavour.detail).toContain('start with the stamp magic');
    }
  });

  it('says nothing at all about a file with no stamp', () => {
    const image = inspectEdgeTxFirmwareImage(new Uint8Array(1024));
    expect(image.flavour.status).toBe('unreadable');
    expect(image.route.status).toBe('unreadable');
    expect(image.stamps).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// UF2
// ---------------------------------------------------------------------------

interface BlockSpec {
  readonly flags: number;
  readonly address: number;
  readonly payload: Uint8Array;
  readonly extensions?: readonly { readonly tag: number; readonly payload: Uint8Array }[];
}

function uf2Block(spec: BlockSpec, blockNo: number, numBlocks: number): Uint8Array {
  const block = new Uint8Array(UF2_BLOCK_SIZE);
  const view = new DataView(block.buffer);
  view.setUint32(0, 0x0a324655, true);
  view.setUint32(4, 0x9e5d5157, true);
  view.setUint32(8, spec.flags, true);
  view.setUint32(12, spec.address, true);
  view.setUint32(16, spec.payload.length, true);
  view.setUint32(20, blockNo, true);
  view.setUint32(24, numBlocks, true);
  view.setUint32(28, 0, true);
  block.set(spec.payload, 32);
  let at = 32 + spec.payload.length;
  for (const extension of spec.extensions ?? []) {
    // length counts the 4-byte header; records are padded to a multiple of 4.
    const length = 4 + extension.payload.length;
    view.setUint32(at, (extension.tag << 8) | length, true);
    block.set(extension.payload, at + 4);
    at += length + ((4 - (length % 4)) % 4);
  }
  view.setUint32(UF2_BLOCK_SIZE - 4, 0x0ab16f30, true);
  return block;
}

const utf8 = new TextEncoder();
const DEVICE_EXT = { tag: 0x650d9d, payload: utf8.encode('tx15') };
const VERSION_EXT = { tag: 0x9fc7bc, payload: utf8.encode('edgetx-v2.12.2 (3673c518)') };
const REBOOT_EXT = { tag: 0xe60835, payload: new Uint8Array([0x00, 0x00, 0x00, 0x08]) };

/**
 * A UF2 with the three regions the real `tx15-3673c51.uf2` has: internal flash
 * (the bootloader), the reboot block, and QSPI (the firmware).
 */
function tx15Uf2(): Uint8Array {
  const boot = new Uint8Array(256);
  putAscii(boot, 158, TX15_STAMP); // 0x0800029e - 0x08000200
  const qspi = new Uint8Array(256);
  putAscii(qspi, 168, TX15_STAMP); // 0x900002a8 - 0x90000200
  const specs: BlockSpec[] = [
    { flags: 0x8000, address: 0x08000000, payload: new Uint8Array(256) },
    { flags: 0x8000, address: 0x08000100, payload: new Uint8Array(256) },
    { flags: 0x8000, address: 0x08000200, payload: boot },
    { flags: 0x8001, address: 0x2001fffc, payload: utf8.encode('BDFU') },
    { flags: 0x8000, address: 0x90000000, payload: new Uint8Array(256) },
    { flags: 0x8000, address: 0x90000100, payload: new Uint8Array(256) },
    { flags: 0x8000, address: 0x90000200, payload: qspi },
  ];
  const out = new Uint8Array(specs.length * UF2_BLOCK_SIZE);
  specs.forEach((spec, index) => {
    const extensions =
      spec.flags === 0x8001
        ? [REBOOT_EXT, DEVICE_EXT, VERSION_EXT]
        : [DEVICE_EXT, VERSION_EXT];
    out.set(uf2Block({ ...spec, extensions }, index, specs.length), index * UF2_BLOCK_SIZE);
  });
  return out;
}

describe('UF2 encoding matches the real artifact', () => {
  /**
   * Captured from block 0 of `tx15-3673c51.uf2`, bytes 288..328 (the extension
   * area, which begins at 32 + payloadSize = 288):
   *
   *   08 9d0d65  74783135                              length 8,  tag 0x650d9d, "tx15"
   *   1d bcc79f  "edgetx-v2.12.2 (3673c518)" 000000    length 29, tag 0x9fc7bc, padded to 32
   *
   * If the length field were ever read as excluding the header, this assertion
   * fails — which is the whole reason it is here.
   */
  it('encodes the extension records byte-for-byte', () => {
    const block = uf2Block(
      {
        flags: 0x8000,
        address: 0x08000000,
        payload: new Uint8Array(256),
        extensions: [DEVICE_EXT, VERSION_EXT],
      },
      0,
      5671,
    );
    const hex = [...block.subarray(288, 328)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    expect(hex).toBe(
      '089d0d65' +
        '74783135' +
        '1dbcc79f' +
        '6564676574782d76322e31322e322028333637336335313829' +
        '000000',
    );
  });

  /**
   * Captured header of block 256 of `tx15-3673c51.uf2`:
   *   5546320a 57515d9e 01800000 fcff0120 04000000 00010000 27160000 00000000
   * with payload `42444655` = "BDFU". Read as a little-endian word that is
   * 0x55464442 = REBOOT_CMD_DFU (bootloader/boot.cpp:36) — a value nothing in
   * EdgeTX's own code ever writes.
   */
  it('encodes the reboot block byte-for-byte', () => {
    const block = uf2Block(
      {
        flags: 0x8001,
        address: 0x2001fffc,
        payload: utf8.encode('BDFU'),
        extensions: [REBOOT_EXT],
      },
      256,
      5671,
    );
    const hex = [...block.subarray(0, 36)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    expect(hex).toBe(
      '5546320a57515d9e01800000fcff01200400000000010000271600000000000042444655',
    );
    // The extension: length 8, tag 0xe60835, payload LE 0x08000000.
    const ext = [...block.subarray(36, 44)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    expect(ext).toBe('083508e6' + '00000008');
  });
});

describe('parseUf2', () => {
  it('recovers the three regions, the device, the version and the reboot block', () => {
    const image = parseUf2(tx15Uf2());
    expect(image.blocks).toBe(7);
    expect(image.device).toBe('tx15');
    expect(image.version).toBe('edgetx-v2.12.2 (3673c518)');
    expect(image.regions.map((region) => [region.start, region.end])).toEqual([
      [0x08000000, 0x08000300],
      [0x90000000, 0x90000300],
    ]);
    // The reboot block is metadata, not an image region: it must not be
    // written to flash as if it were firmware.
    expect(image.reboot).toBeDefined();
    expect(image.reboot?.address).toBe(0x2001fffc);
    expect(image.reboot?.jumpTo).toBe(0x08000000);
    expect(new TextDecoder().decode(image.reboot?.payload)).toBe('BDFU');
  });

  it('refuses a truncated or spliced file rather than reading part of it', () => {
    const good = tx15Uf2();
    expect(() => parseUf2(good.subarray(0, good.length - 8))).toThrow(Uf2ParseError);
    const corrupt = good.slice();
    corrupt[3 * UF2_BLOCK_SIZE] = 0x00;
    expect(() => parseUf2(corrupt)).toThrow(Uf2ParseError);
  });

  it('recognises a UF2 by its first block only', () => {
    expect(isUf2(tx15Uf2())).toBe(true);
    expect(isUf2(binImage(TX16S_STAMP, 434, 131520))).toBe(false);
  });
});

describe('inspectEdgeTxFirmwareImage — .uf2', () => {
  it('takes the flavour and version from the extension tags', () => {
    const image = inspectEdgeTxFirmwareImage(tx15Uf2());
    expect(image.format).toBe('uf2');
    expect(image.flavour).toMatchObject({ status: 'read', value: 'tx15' });
    expect(image.version).toMatchObject({ status: 'read', value: 'v2.12.2' });
    expect(image.gitRevision).toMatchObject({ status: 'read', value: '3673c518' });
    expect(image.route).toMatchObject({ status: 'read', value: 'uf2-mass-storage' });
  });

  it('reports the in-image stamps at their flash addresses', () => {
    const image = inspectEdgeTxFirmwareImage(tx15Uf2());
    expect(image.stamps.map((stamp) => stamp.offset)).toEqual([0x0800029e, 0x900002a8]);
    expect(image.stamps.every((stamp) => stamp.flavour === 'tx15')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

describe('edgeTxInstallRoute', () => {
  it('puts the TX15 on the UF2 route and the Jumper T15 on the SD route', () => {
    // One character apart, opposite routes. tx15 sets FIRMWARE_FORMAT_UF2 and
    // ships tx15-<sha>.uf2; t15 is built from targets/horus and ships
    // t15-<sha>.bin. Both were in the v2.12.2 bundle.
    expect(edgeTxInstallRoute('tx15')).toBe('uf2-mass-storage');
    expect(edgeTxInstallRoute('t15')).toBe('sd-bootloader');
    expect(edgeTxInstallRoute('tx16smk3')).toBe('uf2-mass-storage');
    expect(edgeTxInstallRoute('tx16s')).toBe('sd-bootloader');
  });

  it('refuses to guess a radio it has not been taught', () => {
    expect(edgeTxInstallRoute('nosuchradio')).toBeUndefined();
  });

  it('lists no flavour twice', () => {
    const all = [...EDGETX_UF2_FLAVOURS, ...EDGETX_BIN_FLAVOURS];
    expect(new Set(all).size).toBe(all.length);
  });
});

// ---------------------------------------------------------------------------
// Provisioning markers
// ---------------------------------------------------------------------------

describe('inspectEdgeTxProvisioning', () => {
  it('reads the two markers EdgeTX Buddy writes', () => {
    const volume = FatSdVolume.from({
      'edgetx.sdcard.target': 'tx15',
      'SOUNDS/edgetx.sounds.version': 'v2.12.0',
    });
    return inspectEdgeTxProvisioning(volume).then((provisioning) => {
      expect(provisioning.target).toMatchObject({ status: 'read', value: 'tx15' });
      expect(provisioning.soundsVersion).toMatchObject({ status: 'read', value: 'v2.12.0' });
    });
  });

  it('says absent for a card no tool provisioned, not unknown', () => {
    const volume = FatSdVolume.from({ 'edgetx.sdcard.version': '2.12.1\n' });
    return inspectEdgeTxProvisioning(volume).then((provisioning) => {
      expect(provisioning.target.status).toBe('absent');
      expect(provisioning.soundsVersion.status).toBe('absent');
    });
  });

  it('takes the first line, so a packaged trailing newline reads the same', () => {
    const volume = FatSdVolume.from({ 'edgetx.sdcard.target': 'tx16s\n' });
    return inspectEdgeTxProvisioning(volume).then((provisioning) => {
      expect(provisioning.target).toMatchObject({ status: 'read', value: 'tx16s' });
    });
  });
});

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

const TX16S_IMAGE = binImage(TX16S_STAMP, 434, 131520);

describe('planEdgeTxFirmwarePlacement', () => {
  it('plans a file into /FIRMWARE when the image names this radio', () => {
    const placement = planEdgeTxFirmwarePlacement({
      image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
      fileName: 'tx16s-3673c51.bin',
      radioFlavour: 'tx16s',
    });
    expect(placement.path).toBe('FIRMWARE/tx16s-3673c51.bin');
    expect(placement.flavour).toBe('tx16s');
    expect(placement.version).toBe('v2.12.2');
    expect(placement.route).toBe('sd-bootloader');
    expect(placement.operatorStep).toContain('HOLD ENTER');
  });

  it('REFUSES another radio’s firmware — the bootloader would flash it', () => {
    // boot_menu.cpp draws INVALID FIRMWARE and menuFlashFile still returns 1 on
    // EVT_KEY_LONG(KEY_ENTER). heliup keeps the file out of the menu instead.
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
        fileName: 'tx16s-3673c51.bin',
        radioFlavour: 'boxer',
      }),
    ).toThrow(/is for "tx16s" and the radio is "boxer"/);
  });

  it('refuses a .uf2 bound for /FIRMWARE', () => {
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(tx15Uf2()),
        fileName: 'tx15-3673c51.bin',
        radioFlavour: 'tx16s',
      }),
    ).toThrow(/UF2/);
  });

  it('refuses a radio whose firmware does not come off the SD card at all', () => {
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
        fileName: 'tx16s-3673c51.bin',
        radioFlavour: 'tx15',
      }),
    ).toThrow(/mass-storage volume/);
  });

  it('refuses a radio heliup has not been taught', () => {
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
        fileName: 'tx16s-3673c51.bin',
        radioFlavour: 'nosuchradio',
      }),
    ).toThrow(/has not been taught/);
  });

  it('refuses when the radio is unknown, rather than placing unchecked', () => {
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
        fileName: 'tx16s-3673c51.bin',
        radioFlavour: '  ',
      }),
    ).toThrow(EdgeTxPlacementRefusedError);
  });

  it('refuses an image with no stamp, and a name that is not a plain .bin', () => {
    expect(() =>
      planEdgeTxFirmwarePlacement({
        image: inspectEdgeTxFirmwareImage(new Uint8Array(2048)),
        fileName: 'anything.bin',
        radioFlavour: 'tx16s',
      }),
    ).toThrow(/does not say which radio/);
    for (const fileName of ['tx16s.uf2', '../tx16s.bin', 'SCRIPTS/tx16s.bin', '']) {
      expect(() =>
        planEdgeTxFirmwarePlacement({
          image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
          fileName,
          radioFlavour: 'tx16s',
        }),
      ).toThrow(EdgeTxPlacementRefusedError);
    }
  });
});

describe('applyEdgeTxFirmwarePlacement', () => {
  function plan() {
    return planEdgeTxFirmwarePlacement({
      image: inspectEdgeTxFirmwareImage(TX16S_IMAGE),
      fileName: 'tx16s-3673c51.bin',
      radioFlavour: 'tx16s',
    });
  }

  it('writes exactly one file, and only under FIRMWARE', async () => {
    const volume = FatSdVolume.from({ 'RADIO/radio.yml': 'semver: 2.12.2\r\nboard: tx16s\r\n' });
    const result = await applyEdgeTxFirmwarePlacement(volume, plan(), TX16S_IMAGE);
    expect(result.path).toBe('FIRMWARE/tx16s-3673c51.bin');
    expect(volume.log.filter((op) => op.op === 'write').map((op) => op.path)).toEqual([
      'FIRMWARE/tx16s-3673c51.bin',
    ]);
    expect(volume.log.some((op) => op.op === 'remove')).toBe(false);
    expect([...volume.snapshot().keys()]).toEqual([
      'FIRMWARE/tx16s-3673c51.bin',
      'RADIO/radio.yml',
    ]);
  });

  it('never overwrites — the file there may be what the radio is running', async () => {
    const volume = FatSdVolume.from({ 'FIRMWARE/tx16s-3673c51.bin': 'the operator put this here' });
    await expect(applyEdgeTxFirmwarePlacement(volume, plan(), TX16S_IMAGE)).rejects.toThrow(
      /already exists/,
    );
    expect(volume.log.some((op) => op.op === 'write')).toBe(false);
  });

  it('re-derives the plan from the bytes handed over', async () => {
    // A plan is a plain object that crosses a UI. Two independent failures are
    // needed before the wrong image lands, exactly as applyLuaSync requires.
    const volume = new FatSdVolume();
    const other = binImage(BOXER_STAMP, 398, 33168);
    const forged = { ...plan(), bytes: other.length };
    await expect(applyEdgeTxFirmwarePlacement(volume, forged, other)).rejects.toThrow(
      /names "tx16s" and the bytes supplied say "boxer"/,
    );
    expect(volume.log.some((op) => op.op === 'write')).toBe(false);
  });

  it('refuses a plan whose path was edited out of FIRMWARE', async () => {
    const volume = new FatSdVolume();
    const forged = { ...plan(), path: 'SCRIPTS/RF2/rf2.lua' };
    await expect(applyEdgeTxFirmwarePlacement(volume, forged, TX16S_IMAGE)).rejects.toThrow(
      /outside \/FIRMWARE/,
    );
    expect(volume.log.some((op) => op.op === 'write')).toBe(false);
  });
});
