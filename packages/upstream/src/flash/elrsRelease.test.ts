// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { ZipEntry } from '@heliup/core';
import {
  ESP32_FLASH_OFFSETS,
  ElrsReleaseError,
  elrsReceiverImageFromRelease,
  elrsReceiverTargetsNamed,
  elrsReleaseTargets,
  elrsTxImageFromRelease,
  elrsTxPartsFromRelease,
  elrsTxTargetsNamed,
  pythonJsonEncode,
} from './elrsRelease.js';
import { deriveElrsUid, readElrsNames, readElrsOptions } from './elrsOptions.js';
import { findEspTargetNames } from './espImage.js';

const encoder = new TextEncoder();

/** A minimal ESP8285 image, as in the bootloader tests; `fill` tells FCC from LBT. */
function esp8285(fill: number): Uint8Array {
  const inner = [0xe9, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 16, 0, 0, 0, ...new Array(16).fill(fill)];
  const image = new Uint8Array(0x1000 + inner.length + 64);
  image.set([0xe9, 2, 0, 0, 0, 0, 0, 0]);
  image.set(inner, 0x1000);
  return image;
}

const entry = (name: string, data: Uint8Array | string): ZipEntry => ({
  name,
  directory: false,
  data: typeof data === 'string' ? encoder.encode(data) : data,
});

/** The shape of ExpressLRS 4.1.0's bundle, with the real BETAFPV Nano entry. */
const TARGETS = {
  betafpv: {
    rx_2400: {
      nano: {
        product_name: 'BETAFPV 2.4GHz Nano RX',
        lua_name: 'BFPV Nano 2G4RX',
        layout_file: 'Generic 2400 PA.json',
        overlay: { radio_dcdc: true },
        upload_methods: ['uart', 'wifi', 'betaflight'],
        min_version: '3.0.0',
        platform: 'esp8285',
        firmware: 'Unified_ESP8285_2400_RX',
        prior_target_name: 'BETAFPV_Nano_2400_RX',
      },
    },
    // A TX with the SAME lua name must never be offered for a receiver.
    tx_2400: { nano: { product_name: 'TX', lua_name: 'BFPV Nano 2G4RX', platform: 'esp32' } },
  },
  geprc: {
    rx_900: { nano: { product_name: 'GEPRC 900', lua_name: 'GEPRC Nano RX', platform: 'esp8285', firmware: 'Unified_ESP8285_900_RX' } },
    rx_2400: { nano: { product_name: 'GEPRC 2400', lua_name: 'GEPRC Nano RX', platform: 'esp8285', firmware: 'Unified_ESP8285_2400_RX' } },
  },
  radiomaster: {
    rx_2400: {
      c3: { product_name: 'C3', lua_name: 'RM C3', platform: 'esp32-c3', upload_methods: ['betaflight'], firmware: 'X', layout_file: 'Y.json' },
      nopass: { product_name: 'NP', lua_name: 'RM NP', platform: 'esp8285', upload_methods: ['wifi'], firmware: 'Unified_ESP8285_2400_RX', layout_file: 'Generic 2400 PA.json' },
    },
  },
};

const LAYOUT = '{"serial_rx": 3, "serial_tx": 1, "radio_busy": 5, "radio_dcdc": false, "power_values": [12, 16, 19]}';

const bundle: ZipEntry[] = [
  entry('firmware/FCC/Unified_ESP8285_2400_RX/firmware.bin', esp8285(0xf0)),
  entry('firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin', esp8285(0x1b)),
  entry('firmware/hardware/targets.json', JSON.stringify(TARGETS)),
  entry('firmware/hardware/RX/Generic 2400 PA.json', LAYOUT),
];

const nano = () => {
  const matches = elrsReceiverTargetsNamed(elrsReleaseTargets(bundle), 'BFPV Nano 2G4RX');
  expect(matches).toHaveLength(1);
  return matches[0]!;
};

describe('elrsReceiverTargetsNamed', () => {
  it('finds the one RECEIVER with the name the receiver reported, ignoring a TX that shares it', () => {
    expect(nano().key).toBe('betafpv.rx_2400.nano');
  });

  it('returns every receiver sharing a name, so the caller can refuse rather than pick', () => {
    const matches = elrsReceiverTargetsNamed(TARGETS, 'GEPRC Nano RX');
    expect(matches.map((match) => match.key).sort()).toEqual(['geprc.rx_2400.nano', 'geprc.rx_900.nano']);
  });

  it('matches exactly — a near name is a different receiver', () => {
    expect(elrsReceiverTargetsNamed(TARGETS, 'bfpv nano 2g4rx')).toEqual([]);
    expect(elrsReceiverTargetsNamed(TARGETS, 'BFPV Nano 2G4RX ')).toEqual([]);
  });
});

describe('elrsReceiverImageFromRelease', () => {
  it('builds the image the Configurator builds: names, options, layout ⊕ overlay, prior target', () => {
    const built = elrsReceiverImageFromRelease({
      entries: bundle,
      target: nano(),
      domain: 'LBT',
      phrase: 'example phrase',
      flashDiscriminator: 0x1234,
    });
    expect(built.firmwarePath).toBe('firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin');
    expect(readElrsNames(built.image)).toEqual({
      product: 'BETAFPV 2.4GHz Nano RX',
      device: 'BFPV Nano 2G4RX',
    });
    expect(readElrsOptions(built.image)).toEqual({
      uid: [...deriveElrsUid('example phrase')],
      'flash-discriminator': 0x1234,
      'wifi-on-interval': 60,
    });
    // The overlay WINS over the layout file, and the encoding is Python's.
    expect(new TextDecoder().decode(built.image)).toContain(
      '{"serial_rx": 3, "serial_tx": 1, "radio_busy": 5, "radio_dcdc": true, "power_values": [12, 16, 19]}',
    );
    expect(findEspTargetNames(built.image)).toContain('BETAFPV_NANO_2400_RX');
  });

  it('takes the binary from the domain the operator stated — FCC and LBT are different builds', () => {
    const lbt = elrsReceiverImageFromRelease({ entries: bundle, target: nano(), domain: 'LBT', flashDiscriminator: 1 });
    const fcc = elrsReceiverImageFromRelease({ entries: bundle, target: nano(), domain: 'FCC', flashDiscriminator: 1 });
    expect(lbt.image[0x1000 + 16]).toBe(0x1b);
    expect(fcc.image[0x1000 + 16]).toBe(0xf0);
  });

  it('writes NO uid when no phrase is given, so the stored binding survives', () => {
    const built = elrsReceiverImageFromRelease({ entries: bundle, target: nano(), domain: 'LBT', flashDiscriminator: 7 });
    expect(readElrsOptions(built.image)?.uid).toBeUndefined();
    // …and still keeps the WiFi recovery route open: absent means NEVER.
    expect(readElrsOptions(built.image)?.['wifi-on-interval']).toBe(60);
  });

  it('refuses an empty phrase rather than binding to the MD5 of nothing', () => {
    expect(() =>
      elrsReceiverImageFromRelease({ entries: bundle, target: nano(), domain: 'LBT', phrase: '', flashDiscriminator: 1 }),
    ).toThrow(ElrsReleaseError);
  });

  it('refuses a receiver heliup cannot write: not ESP8285, or not flashable through the FC', () => {
    const [c3] = elrsReceiverTargetsNamed(TARGETS, 'RM C3');
    const [nopass] = elrsReceiverTargetsNamed(TARGETS, 'RM NP');
    expect(() => elrsReceiverImageFromRelease({ entries: bundle, target: c3!, domain: 'LBT', flashDiscriminator: 1 })).toThrow(/esp32-c3/);
    expect(() => elrsReceiverImageFromRelease({ entries: bundle, target: nopass!, domain: 'LBT', flashDiscriminator: 1 })).toThrow(/through the flight controller/);
  });

  it('refuses a bundle that lacks the build for the stated domain', () => {
    const fccOnly = bundle.filter((item) => !item.name.includes('/LBT/'));
    expect(() =>
      elrsReceiverImageFromRelease({ entries: fccOnly, target: nano(), domain: 'LBT', flashDiscriminator: 1 }),
    ).toThrow(/LBT\/Unified_ESP8285_2400_RX\/firmware.bin/);
  });
});

describe('pythonJsonEncode', () => {
  it("spells JSON the way Python's json.JSONEncoder does", () => {
    expect(pythonJsonEncode({ a: [1, 2], b: true, c: null, d: 'x', e: 0.5 })).toBe(
      '{"a": [1, 2], "b": true, "c": null, "d": "x", "e": 0.5}',
    );
    expect(pythonJsonEncode('café')).toBe('"caf\\u00e9"');
    expect(pythonJsonEncode([])).toBe('[]');
  });
});

/** Minimal non-8285 (ESP32) image: outer segment count != 2, header at 0, 1 segment at 24. */
function esp32(fill: number): Uint8Array {
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = 1; // single segment => non-8285 branch in findFirmwareEnd
  const seg = new Uint8Array(8 + 16);
  new DataView(seg.buffer).setUint32(4, 16, true);
  seg.fill(fill, 8);
  const image = new Uint8Array(header.length + seg.length + 64);
  image.set(header, 0);
  image.set(seg, header.length);
  return image;
}

const TX_TARGETS = {
  radiomaster: {
    tx_2400: {
      tx16s: {
        product_name: 'RadioMaster TX16S Internal 2.4GHz TX',
        lua_name: 'RM TX16S Int',
        layout_file: 'RadioMaster TX16S.json',
        overlay: { power_max: 2 },
        upload_methods: ['etx', 'wifi'],
        platform: 'esp32',
        firmware: 'Unified_ESP32_2400_TX',
        prior_target_name: 'RadioMaster_TX16S_2400_TX',
      },
      tx15: {
        product_name: 'RadioMaster TX15 Internal 2.4GHz TX',
        lua_name: 'RM TX15 Int',
        layout_file: 'RadioMaster TX16S.json',
        upload_methods: ['wifi'],
        platform: 'esp32-s3',
        firmware: 'Unified_ESP32_2400_TX',
      },
    },
    rx_2400: {
      // An RX sharing a TX lua_name must never be returned by elrsTxTargetsNamed.
      shadow: {
        product_name: 'Shadow RX',
        lua_name: 'RM TX16S Int',
        platform: 'esp8285',
      },
    },
  },
  jumper: {
    tx_2400: {
      a: { product_name: 'Jumper A', lua_name: 'Jumper Shared', platform: 'esp32', firmware: 'Unified_ESP32_2400_TX', layout_file: 'RadioMaster TX16S.json' },
      b: { product_name: 'Jumper B', lua_name: 'Jumper Shared', platform: 'esp32', firmware: 'Unified_ESP32_2400_TX', layout_file: 'RadioMaster TX16S.json' },
    },
  },
  unsupported: {
    tx_2400: {
      c3: { product_name: 'Unsupported C3 TX', lua_name: 'C3 TX', platform: 'esp32-c3', firmware: 'Unified_ESP32_2400_TX', layout_file: 'RadioMaster TX16S.json' },
    },
  },
};

const TX_LAYOUT = '{"serial_rx": 13, "serial_tx": 13, "power_max": 1}';

const txBundle: ZipEntry[] = [
  entry('firmware/FCC/Unified_ESP32_2400_TX/firmware.bin', esp32(0xaa)),
  entry('firmware/LBT/Unified_ESP32_2400_TX/firmware.bin', esp32(0x55)),
  entry('firmware/hardware/targets.json', JSON.stringify(TX_TARGETS)),
  entry('firmware/hardware/TX/RadioMaster TX16S.json', TX_LAYOUT),
];

describe('elrsTxTargetsNamed', () => {
  it('finds a unique TX entry by lua_name or product_name, ignoring RX categories', () => {
    const byLua = elrsTxTargetsNamed(elrsReleaseTargets(txBundle), 'RM TX16S Int');
    expect(byLua.map((m) => m.key)).toEqual(['radiomaster.tx_2400.tx16s']);

    const byProduct = elrsTxTargetsNamed(elrsReleaseTargets(txBundle), 'RadioMaster TX16S Internal 2.4GHz TX');
    expect(byProduct.map((m) => m.key)).toEqual(['radiomaster.tx_2400.tx16s']);
  });

  it('returns all ambiguous TX matches so the caller refuses rather than guesses', () => {
    const matches = elrsTxTargetsNamed(TX_TARGETS, 'Jumper Shared');
    expect(matches.map((m) => m.key).sort()).toEqual(['jumper.tx_2400.a', 'jumper.tx_2400.b']);
  });

  it('matches exactly and is case-sensitive', () => {
    expect(elrsTxTargetsNamed(TX_TARGETS, 'rm tx16s int')).toEqual([]);
    expect(elrsTxTargetsNamed(TX_TARGETS, 'RM TX16S Int ')).toEqual([]);
    expect(elrsTxTargetsNamed(TX_TARGETS, '')).toEqual([]);
  });
});

describe('elrsTxImageFromRelease', () => {
  it('builds a TX16S ESP32 image with options, merged TX layout, and prior_target_name trailer', () => {
    const [tx16s] = elrsTxTargetsNamed(TX_TARGETS, 'RM TX16S Int');
    const built = elrsTxImageFromRelease({
      entries: txBundle,
      target: tx16s!,
      domain: 'LBT',
      phrase: 'bench-phrase',
      flashDiscriminator: 0x4321,
    });
    expect(built.firmwarePath).toBe('firmware/LBT/Unified_ESP32_2400_TX/firmware.bin');
    expect(built.layoutPath).toBe('firmware/hardware/TX/RadioMaster TX16S.json');
    expect(readElrsNames(built.image)).toEqual({
      product: 'RadioMaster TX16S Internal 2.4GHz TX',
      device: 'RM TX16S Int',
    });
    expect(readElrsOptions(built.image)).toEqual({
      uid: [...deriveElrsUid('bench-phrase')],
      'flash-discriminator': 0x4321,
    });
    expect(new TextDecoder().decode(built.image)).toContain(
      '{"serial_rx": 13, "serial_tx": 13, "power_max": 2}',
    );
    expect(findEspTargetNames(built.image)).toContain('RADIOMASTER_TX16S_2400_TX');
  });

  it('distinguishes FCC and LBT binaries', () => {
    const [tx16s] = elrsTxTargetsNamed(TX_TARGETS, 'RM TX16S Int');
    const fcc = elrsTxImageFromRelease({ entries: txBundle, target: tx16s!, domain: 'FCC', flashDiscriminator: 1 });
    const lbt = elrsTxImageFromRelease({ entries: txBundle, target: tx16s!, domain: 'LBT', flashDiscriminator: 2 });
    expect(fcc.image[24 + 8]).toBe(0xaa);
    expect(lbt.image[24 + 8]).toBe(0x55);
  });

  it('supports esp32-s3 TX targets and omits uid when phrase is undefined', () => {
    const [tx15] = elrsTxTargetsNamed(TX_TARGETS, 'RM TX15 Int');
    const built = elrsTxImageFromRelease({
      entries: txBundle,
      target: tx15!,
      domain: 'FCC',
      flashDiscriminator: 9,
    });
    expect(readElrsOptions(built.image)?.uid).toBeUndefined();
    expect(readElrsOptions(built.image)?.['flash-discriminator']).toBe(9);
  });

  it('refuses unsupported platforms and empty binding phrase', () => {
    const [c3] = elrsTxTargetsNamed(TX_TARGETS, 'C3 TX');
    expect(() =>
      elrsTxImageFromRelease({ entries: txBundle, target: c3!, domain: 'LBT', flashDiscriminator: 1 }),
    ).toThrow(/esp32-c3/);
    const [tx16s] = elrsTxTargetsNamed(TX_TARGETS, 'RM TX16S Int');
    expect(() =>
      elrsTxImageFromRelease({ entries: txBundle, target: tx16s!, domain: 'LBT', phrase: '', flashDiscriminator: 1 }),
    ).toThrow(ElrsReleaseError);
  });

  it('emits ESP32 multi-part flash regions at standard offsets when present in the bundle', () => {
    const [tx16s] = elrsTxTargetsNamed(TX_TARGETS, 'RM TX16S Int');
    const multipartBundle: ZipEntry[] = [
      ...txBundle,
      entry('firmware/LBT/Unified_ESP32_2400_TX/bootloader.bin', new Uint8Array([1, 2, 3])),
      entry('firmware/LBT/Unified_ESP32_2400_TX/partitions.bin', new Uint8Array([4, 5, 6])),
      entry('firmware/boot_app0.bin', new Uint8Array([7, 8, 9])),
    ];
    const built = elrsTxPartsFromRelease({
      entries: multipartBundle,
      target: tx16s!,
      domain: 'LBT',
      flashDiscriminator: 42,
    });
    expect(built.parts.map((p) => [p.name, p.offset])).toEqual([
      ['bootloader.bin', ESP32_FLASH_OFFSETS.bootloader],
      ['partitions.bin', ESP32_FLASH_OFFSETS.partitions],
      ['boot_app0.bin', ESP32_FLASH_OFFSETS.bootApp0],
      ['firmware.bin', ESP32_FLASH_OFFSETS.app],
    ]);
    expect(built.parts[3]!.data).toBe(built.image);
  });
});
