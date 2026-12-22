// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { crc32 } from '@heliup/core';
import {
  EDGETX_STM32_FLASH_BASE,
  EdgeTxFirmwareError,
  assertEdgeTxVectorTable,
  extractEdgeTxFirmware,
  parseEdgeTxFwIndex,
} from './edgetxRelease.js';

const encoder = new TextEncoder();

function storedZip(files: Readonly<Record<string, Uint8Array | string>>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = typeof raw === 'string' ? encoder.encode(raw) : raw;
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function validStm32Bin(size = 256, sp = 0x2002_0000, reset = 0x0800_0189): Uint8Array {
  const data = new Uint8Array(size).fill(0xaa);
  const view = new DataView(data.buffer);
  view.setUint32(0, sp, true);
  view.setUint32(4, reset, true);
  return data;
}

const FW_JSON = JSON.stringify({
  targets: [
    ['RadioMaster TX16S', 'tx16s-'],
    ['RadioMaster TX15', 'tx15-'],
    ['RadioMaster Boxer', 'boxer-'],
  ],
});

describe('parseEdgeTxFwIndex', () => {
  it('parses targets and strips trailing hyphen for flavour', () => {
    const targets = parseEdgeTxFwIndex(encoder.encode(FW_JSON));
    expect(targets).toEqual([
      { displayName: 'RadioMaster TX16S', prefix: 'tx16s-', flavour: 'tx16s' },
      { displayName: 'RadioMaster TX15', prefix: 'tx15-', flavour: 'tx15' },
      { displayName: 'RadioMaster Boxer', prefix: 'boxer-', flavour: 'boxer' },
    ]);
  });

  it('throws on invalid JSON or missing targets array', () => {
    expect(() => parseEdgeTxFwIndex(encoder.encode('{bad'))).toThrow(EdgeTxFirmwareError);
    expect(() => parseEdgeTxFwIndex(encoder.encode('{}'))).toThrow(EdgeTxFirmwareError);
  });
});

describe('assertEdgeTxVectorTable', () => {
  it('accepts SRAM and CCM stack pointers with flash reset vector', () => {
    expect(() => assertEdgeTxVectorTable(validStm32Bin(64, 0x2003_0000, 0x0800_1235), 'a.bin')).not.toThrow();
    expect(() => assertEdgeTxVectorTable(validStm32Bin(64, 0x1001_0000, 0x0802_0001), 'b.bin')).not.toThrow();
  });

  it('rejects empty/short payloads, bad SP, and bad reset vector', () => {
    expect(() => assertEdgeTxVectorTable(new Uint8Array(4), 'short.bin')).toThrow(EdgeTxFirmwareError);
    expect(() => assertEdgeTxVectorTable(validStm32Bin(64, 0xdead_beef, 0x0800_0189), 'badsp.bin')).toThrow(
      EdgeTxFirmwareError,
    );
    expect(() => assertEdgeTxVectorTable(validStm32Bin(64, 0x2002_0000, 0x9000_0189), 'badpc.bin')).toThrow(
      EdgeTxFirmwareError,
    );
  });
});

describe('extractEdgeTxFirmware', () => {
  it('extracts and validates a .bin image matching boardFlavour case-insensitively', async () => {
    const fw = validStm32Bin(512);
    const zip = storedZip({
      'fw.json': FW_JSON,
      'tx16s-2.12.6-abcd1234.bin': fw,
      'tx15-2.12.6-abcd1234.uf2': new Uint8Array(512),
    });

    const image = await extractEdgeTxFirmware(zip, 'TX16S');
    expect(image.format).toBe('bin');
    expect(image.target.flavour).toBe('tx16s');
    expect(image.fileName).toBe('tx16s-2.12.6-abcd1234.bin');
    expect(image.totalBytes).toBe(512);
    expect(image.segments).toHaveLength(1);
    expect(image.segments[0]?.address).toBe(EDGETX_STM32_FLASH_BASE);
    expect(image.segments[0]?.data).toEqual(fw);
  });

  it('refuses .uf2 targets with a clear error message', async () => {
    const zip = storedZip({
      'fw.json': FW_JSON,
      'tx15-2.12.6-abcd1234.uf2': new Uint8Array(512),
    });

    await expect(extractEdgeTxFirmware(zip, 'tx15')).rejects.toThrow(/UF2.*not supported/i);
  });

  it('throws when fw.json is missing or boardFlavour is unknown', async () => {
    await expect(extractEdgeTxFirmware(storedZip({ 'a.bin': validStm32Bin() }), 'tx16s')).rejects.toThrow(
      EdgeTxFirmwareError,
    );
    const zip = storedZip({ 'fw.json': FW_JSON, 'tx16s-2.12.6.bin': validStm32Bin() });
    await expect(extractEdgeTxFirmware(zip, 'unknown-radio')).rejects.toThrow(EdgeTxFirmwareError);
  });

  it('rejects a corrupt .bin vector table', async () => {
    const zip = storedZip({
      'fw.json': FW_JSON,
      'tx16s-2.12.6.bin': new Uint8Array(128).fill(0xff),
    });
    await expect(extractEdgeTxFirmware(zip, 'tx16s')).rejects.toThrow(/stack pointer/i);
  });
});
