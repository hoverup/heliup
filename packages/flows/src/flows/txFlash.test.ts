// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockSerialTransport,
  Registry,
  crc32,
  type ArtifactRef,
  type SerialTransport,
} from '@heliup/core';
import { CRSF_ADDRESS, MockCrsfDevice, MockEspDevice } from '@heliup/upstream';
import {
  RadioTxFlashRefusal,
  flashRadioTxOverPassthrough,
  scanRadioTxOverPassthrough,
  type RadioTxFlashFacts,
} from './txFlash.js';

const encoder = new TextEncoder();

function storedZip(files: Readonly<Record<string, Uint8Array | string>>): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = encoder.encode(path);
    const data = typeof content === 'string' ? encoder.encode(content) : content;
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const entry = new Uint8Array(46 + name.length);
    const cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    entry.set(name, 46);
    parts.push(local);
    central.push(entry);
    offset += local.length;
  }
  const directory = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, directory, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + directory + 22);
  let at = 0;
  for (const part of [...parts, ...central, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function esp32(): Uint8Array {
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = 1;
  const seg = new Uint8Array(8 + 16);
  new DataView(seg.buffer).setUint32(4, 16, true);
  seg.fill(0x42, 8);
  const image = new Uint8Array(header.length + seg.length + 64);
  image.set(header, 0);
  image.set(seg, header.length);
  return image;
}

const BUNDLE = storedZip({
  'firmware/LBT/Unified_ESP32_2400_TX/firmware.bin': esp32(),
  'firmware/LBT/Unified_ESP32_2400_TX/bootloader.bin': new Uint8Array(16).fill(0x01),
  'firmware/LBT/Unified_ESP32_2400_TX/partitions.bin': new Uint8Array(16).fill(0x02),
  'firmware/boot_app0.bin': new Uint8Array(16).fill(0x03),
  'firmware/hardware/TX/RadioMaster TX16S.json': '{"serial_rx": 13, "power_max": 1}',
  'firmware/hardware/targets.json': JSON.stringify({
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
        },
        dup1: { product_name: 'Dup A', lua_name: 'Dup TX', platform: 'esp32', firmware: 'Unified_ESP32_2400_TX', layout_file: 'RadioMaster TX16S.json' },
        dup2: { product_name: 'Dup B', lua_name: 'Dup TX', platform: 'esp32', firmware: 'Unified_ESP32_2400_TX', layout_file: 'RadioMaster TX16S.json' },
      },
    },
  }),
});

const ARTIFACT: ArtifactRef = {
  sha256: 'd'.repeat(64),
  redistributable: true,
  url: 'https://example.test/firmware.zip',
};

function attachTxModule(
  transport: SerialTransport,
  displayName: string,
  holder: { esp?: MockEspDevice },
) {
  const crsf = new MockCrsfDevice(transport, {
    deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
    displayName,
    softwareVersion: 0x00030503,
  });
  const stop = transport.onData((chunk) => {
    for (let i = 0; i + 4 < chunk.length; i++) {
      if (chunk[i] === 0xec && chunk[i + 2] === 0x32 && chunk[i + 3] === 0x62 && chunk[i + 4] === 0x6c) {
        crsf.dispose();
        stop();
        holder.esp ??= new MockEspDevice(transport);
        return;
      }
    }
  });
  return () => {
    crsf.dispose();
    stop();
  };
}

describe('scanRadioTxOverPassthrough', () => {
  it('reads CRSF DEVICE_INFO over EdgeTX passthrough and records rf', async () => {
    const [host, device] = MockSerialTransport.pair();
    const crsf = new MockCrsfDevice(device, {
      deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
      displayName: 'RM TX16S Int',
      softwareVersion: 0x00030503,
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const radio = await registry.upsertRadio({ sdId: 'card-1', name: 'TX16S' });
    try {
      const outcome = await scanRadioTxOverPassthrough({
        transport: host,
        registry,
        radioId: radio.id,
        lineDelayMs: 0,
        settleMs: 0,
        pingTimeoutMs: 200,
      });
      expect(outcome).toEqual({
        name: 'RM TX16S Int',
        version: '3.5.3',
        isElrs: true,
        recorded: true,
      });
      expect(registry.getRadio(radio.id).devices.rf?.version).toBe('3.5.3');
    } finally {
      crsf.dispose();
    }
  });
});

describe('flashRadioTxOverPassthrough', () => {
  it('reads module, resolves unique target, confirms, writes multi-part ESP32 image, and journals rf', async () => {
    const [host, device] = MockSerialTransport.pair();
    const holder: { esp?: MockEspDevice } = {};
    const dispose = attachTxModule(device, 'RM TX16S Int', holder);
    const registry = await Registry.open(new MemoryRegistryStore());
    const radio = await registry.upsertRadio({ sdId: 'card-1', name: 'TX16S' });
    const asked: RadioTxFlashFacts[] = [];

    try {
      const outcome = await flashRadioTxOverPassthrough({
        transport: host,
        registry,
        radioId: radio.id,
        bundle: { bytes: BUNDLE, artifact: ARTIFACT, version: '3.5.5' },
        domain: 'LBT',
        phrase: 'tx-bench-phrase',
        flashDiscriminator: 42,
        lineDelayMs: 0,
        settleMs: 0,
        bootloaderSettleMs: 0,
        pingTimeoutMs: 200,
        sync: { attempts: 2, timeoutMs: 200 },
        confirm: async (facts) => {
          asked.push(facts);
          return true;
        },
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]!.targetKey).toBe('radiomaster.tx_2400.tx16s');
      expect(asked[0]!.parts.map((p) => p.name)).toEqual([
        'bootloader.bin',
        'partitions.bin',
        'boot_app0.bin',
        'firmware.bin',
      ]);
      expect(outcome.partsWritten).toBe(4);
      const journal = registry.journalEntries(radio.id, { device: 'rf', facet: 'firmware' });
      expect(journal.some((e) => e.cause === 'write' && e.version === '3.5.5')).toBe(true);
      expect(registry.getRadio(radio.id).devices.rf).toMatchObject({
        version: '3.5.5',
        source: 'msp',
        firmwareName: 'RM TX16S Int',
      });
    } finally {
      dispose();
    }
  });

  it('refuses ambiguous TX targets without entering bootloader or confirming', async () => {
    const [host, device] = MockSerialTransport.pair();
    const holder: { esp?: MockEspDevice } = {};
    const dispose = attachTxModule(device, 'Dup TX', holder);
    try {
      await expect(
        flashRadioTxOverPassthrough({
          transport: host,
          bundle: { bytes: BUNDLE, artifact: ARTIFACT, version: '3.5.5' },
          domain: 'LBT',
          phrase: undefined,
          flashDiscriminator: 1,
          lineDelayMs: 0,
          settleMs: 0,
          pingTimeoutMs: 200,
          confirm: async () => true,
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof RadioTxFlashRefusal && err.linkConsumed);
      expect(holder.esp).toBeUndefined();
    } finally {
      dispose();
    }
  });
});
