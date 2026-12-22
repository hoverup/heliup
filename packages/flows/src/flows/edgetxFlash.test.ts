// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  crc32,
  type DfuDeviceInfo,
  type DfuDownloadOptions,
  type DfuProgress,
  type DfuTransport,
} from '@heliup/core';
import { EdgeTxFirmwareError, MockStm32Dfuse, Stm32Dfuse } from '@heliup/upstream';
import { flashRadioEdgeTx } from './edgetxFlash.js';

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

function validStm32Bin(size = 4096): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = i & 0xff;
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x2002_0000, true);
  view.setUint32(4, 0x0800_0189, true);
  return data;
}

const FW_JSON = JSON.stringify({
  targets: [
    ['RadioMaster TX16S', 'tx16s-'],
    ['RadioMaster TX15', 'tx15-'],
  ],
});

function dfuseTransport(mock: MockStm32Dfuse): DfuTransport {
  const engine = new Stm32Dfuse(mock, { sleep: mock.sleep });
  let lastAddr = 0x0800_0000;
  return {
    async connect(): Promise<DfuDeviceInfo> {
      await engine.readChipInfo();
      await engine.clearStatus();
      return { vendorId: 0x0483, productId: 0xdf11 };
    },
    async download(image: Uint8Array, options?: DfuDownloadOptions): Promise<void> {
      lastAddr = options?.startAddress ?? 0x0800_0000;
      await engine.download(image, {
        startAddress: lastAddr,
        eraseAll: false,
        verify: true,
        ...(options?.onProgress !== undefined
          ? {
              onProgress: (bytesTransferred: number, totalBytes: number) =>
                options.onProgress?.({ bytesTransferred, totalBytes }),
            }
          : {}),
      });
    },
    async leaveDfu(): Promise<void> {
      await engine.leave(lastAddr);
    },
    async disconnect(): Promise<void> {
      return undefined;
    },
  };
}

const ARTIFACT = {
  url: 'https://github.com/EdgeTX/edgetx/releases/download/v2.12.6/edgetx-firmware-v2.12.6.zip',
  sha256: 'cd53d4c03c2bc97dc9cf3007b7148a0462193151e333b05045ecc26fe694eb40',
  redistributable: true,
};

describe('flashRadioEdgeTx', () => {
  it('erases, writes, verifies, leaves DFU, and records detection + journal entry', async () => {
    const fw = validStm32Bin(4096);
    const zip = storedZip({
      'fw.json': FW_JSON,
      'tx16s-2.12.6.bin': fw,
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const radio = await registry.upsertRadio({ sdId: 'sd-tx16s', name: 'TX16S', boardFlavour: 'tx16s' });
    await registry.recordRadioDetection(radio.id, [{ device: 'fw', version: '2.11.4', source: 'sd' }]);

    const mock = new MockStm32Dfuse();
    const progress: DfuProgress[] = [];

    const outcome = await flashRadioEdgeTx({
      bundle: { bytes: zip, artifact: ARTIFACT, version: '2.12.6' },
      boardFlavour: 'tx16s',
      openDfu: async () => dfuseTransport(mock),
      confirm: async (facts) => {
        expect(facts.currentVersion).toBe('2.11.4');
        expect(facts.targetVersion).toBe('2.12.6');
        expect(facts.boardFlavour).toBe('tx16s');
        expect(facts.startAddress).toBe(0x0800_0000);
        expect(facts.totalBytes).toBe(4096);
        return true;
      },
      registry,
      radioId: radio.id,
      onProgress: (p) => progress.push(p),
    });

    expect(outcome.status).toBe('flashed');
    expect(mock.flash.slice(0, fw.length)).toEqual(fw);
    expect(mock.left).toBe(true);
    expect(mock.log).toContain('erase:0x8000000');
    expect(mock.log.some((entry) => entry.startsWith('upload:'))).toBe(true);
    expect(progress.at(-1)).toEqual({ bytesTransferred: 4096, totalBytes: 4096 });

    const updated = registry.getRadio(radio.id);
    expect(updated.devices.fw?.version).toBe('2.12.6');
    expect(updated.devices.fw?.source).toBe('dfu');

    const entries = registry.journalEntries(radio.id, { device: 'fw', facet: 'firmware' });
    expect(entries[0]?.cause).toBe('write');
    expect(entries[0]?.version).toBe('2.12.6');
    expect(entries[0]?.content).toEqual({
      kind: 'artifact',
      sha256: ARTIFACT.sha256,
      url: ARTIFACT.url,
    });
  });

  it('refuses cleanly without opening DFU when confirmation is declined', async () => {
    const zip = storedZip({ 'fw.json': FW_JSON, 'tx16s-2.12.6.bin': validStm32Bin(256) });
    const openDfu = vi.fn(async () => {
      throw new Error('should not be called');
    });

    const outcome = await flashRadioEdgeTx({
      bundle: { bytes: zip, artifact: ARTIFACT, version: '2.12.6' },
      boardFlavour: 'tx16s',
      openDfu,
      confirm: async () => false,
    });

    expect(outcome.status).toBe('refused');
    expect(openDfu).not.toHaveBeenCalled();
  });

  it('fails before confirm or openDfu for UF2 targets', async () => {
    const zip = storedZip({ 'fw.json': FW_JSON, 'tx15-2.12.6.uf2': new Uint8Array(512) });
    const confirm = vi.fn(async () => true);
    const openDfu = vi.fn(async () => {
      throw new Error('should not be called');
    });

    await expect(
      flashRadioEdgeTx({
        bundle: { bytes: zip, artifact: ARTIFACT, version: '2.12.6' },
        boardFlavour: 'tx15',
        openDfu,
        confirm,
      }),
    ).rejects.toThrow(EdgeTxFirmwareError);

    expect(confirm).not.toHaveBeenCalled();
    expect(openDfu).not.toHaveBeenCalled();
  });
});
