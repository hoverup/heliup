// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  ResolvedBaseline,
  crc32,
  sha256Hex,
  type ArtifactRef,
  type SerialTransport,
} from '@heliup/core';
import type { ArtifactFetch, ArtifactLocator } from '@heliup/flows';
import { CRSF_ADDRESS, MockCrsfDevice, MockEspDevice } from '@heliup/upstream';
import {
  fetchElrsBundleWithProgress,
  flashElrsReceiverController,
  flashElrsTxController,
  resolveElrsBundle,
  scanElrsTxController,
  type ElrsDialogs,
} from './elrsController.js';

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

function esp8285(): Uint8Array {
  const inner = [0xe9, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 16, 0, 0, 0, ...new Array(16).fill(0x1b)];
  const image = new Uint8Array(0x1000 + inner.length + 64);
  image.set([0xe9, 2, 0, 0, 0, 0, 0, 0]);
  image.set(inner, 0x1000);
  return image;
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
  'firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin': esp8285(),
  'firmware/FCC/Unified_ESP8285_2400_RX/firmware.bin': esp8285(),
  'firmware/hardware/RX/Generic 2400 PA.json': '{"serial_rx": 3, "radio_dcdc": false}',
  'firmware/LBT/Unified_ESP32_2400_TX/firmware.bin': esp32(),
  'firmware/LBT/Unified_ESP32_2400_TX/bootloader.bin': new Uint8Array(16).fill(0x01),
  'firmware/LBT/Unified_ESP32_2400_TX/partitions.bin': new Uint8Array(16).fill(0x02),
  'firmware/boot_app0.bin': new Uint8Array(16).fill(0x03),
  'firmware/hardware/TX/RadioMaster TX16S.json': '{"serial_rx": 13, "power_max": 1}',
  'firmware/hardware/targets.json': JSON.stringify({
    betafpv: {
      rx_2400: {
        nano: {
          product_name: 'BETAFPV 2.4GHz Nano RX',
          lua_name: 'BFPV Nano 2G4RX',
          layout_file: 'Generic 2400 PA.json',
          overlay: { radio_dcdc: true },
          upload_methods: ['uart', 'wifi', 'betaflight'],
          platform: 'esp8285',
          firmware: 'Unified_ESP8285_2400_RX',
        },
      },
    },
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
      },
    },
  }),
});

async function makeBundleRef(): Promise<{ artifact: ArtifactRef; version: string }> {
  return {
    version: '4.1.0',
    artifact: {
      sha256: await sha256Hex(BUNDLE),
      redistributable: true,
      url: 'https://example.test/firmware.zip',
    },
  };
}

const LOCATE: ArtifactLocator = (ref) => `artifacts/${ref.sha256}.zip`;

function streamingFetch(bytes: Uint8Array, chunkSize = 512): ArtifactFetch {
  return async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          controller.enqueue(bytes.slice(offset, offset + chunkSize));
        }
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null,
      },
      body: stream,
      arrayBuffer: async () => bytes.slice().buffer,
    } as Response;
  };
}

function attachCrsfAndBootloader(
  transport: SerialTransport,
  displayName: string,
  version: number,
  holder: { esp?: MockEspDevice },
  deviceAddress?: number,
) {
  const crsf = new MockCrsfDevice(transport, {
    displayName,
    softwareVersion: version,
    ...(deviceAddress !== undefined ? { deviceAddress } : {}),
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
  return {
    dispose: () => {
      crsf.dispose();
      stop();
    },
  };
}

function makeDialogs(overrides: Partial<ElrsDialogs> = {}): ElrsDialogs {
  return {
    chooseDomain: async () => 'LBT',
    chooseBindingMode: async () => 'keep',
    promptBindingPhrase: async () => undefined,
    confirmScanTx: async () => true,
    confirmFlashRx: async () => true,
    confirmFlashTx: async () => true,
    ...overrides,
  };
}

describe('resolveElrsBundle', () => {
  it('extracts the pinned ELRS artifact and recommended version from a baseline', () => {
    const artifact: ArtifactRef = {
      sha256: 'a'.repeat(64),
      redistributable: true,
      url: 'https://example.test/firmware.zip',
    };
    const baseline = new ResolvedBaseline({
      id: 'rf-2.3.1',
      channel: 'stable',
      components: {
        rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
        elrs: { compatible: '4.x', recommended: '4.1.0' },
      },
      artifacts: {
        elrs: {
          targets: {
            'elrs-rx': artifact,
          },
        },
      },
    });

    expect(resolveElrsBundle(baseline)).toEqual({
      version: '4.1.0',
      artifact,
    });
    expect(resolveElrsBundle(undefined)).toBeUndefined();
  });
});

describe('fetchElrsBundleWithProgress', () => {
  it('streams chunks, reports download progress, and verifies SHA-256', async () => {
    const bundle = await makeBundleRef();
    const seen: Array<{ loaded: number; total: number | undefined }> = [];
    const bytes = await fetchElrsBundleWithProgress(bundle, {
      locate: LOCATE,
      fetchImpl: streamingFetch(BUNDLE, 1024),
      onDownloadProgress: (loaded, total) => seen.push({ loaded, total }),
    });
    expect(bytes.byteLength).toBe(BUNDLE.byteLength);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.at(-1)).toEqual({ loaded: BUNDLE.byteLength, total: BUNDLE.byteLength });
  });
});

describe('flashElrsReceiverController', () => {
  it('prompts domain and binding phrase, downloads, confirms, flashes, and journals', async () => {
    const bundle = await makeBundleRef();
    const [host, device] = MockSerialTransport.pair();
    const holder: { esp?: MockEspDevice } = {};
    new MockFcDevice(device, {
      serialRxDevice: (t) => attachCrsfAndBootloader(t, 'BFPV Nano 2G4RX', 0x00030603, holder),
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const progress: number[] = [];
    const confirmedFacts: string[] = [];

    const result = await flashElrsReceiverController({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle,
      locate: LOCATE,
      fetchImpl: streamingFetch(BUNDLE),
      flashDiscriminator: () => 0x1234,
      dialogs: makeDialogs({
        chooseDomain: async () => 'LBT',
        chooseBindingMode: async () => 'phrase',
        promptBindingPhrase: async () => 'bench phrase',
        confirmFlashRx: async (facts) => {
          confirmedFacts.push(`${facts.targetKey}:${facts.domain}:${facts.binding}`);
          return true;
        },
      }),
      onProgress: (written, total) => progress.push(written / total),
      cli: { timeoutMs: 500, settleMs: 10 },
      settleMs: 10,
      sync: { attempts: 3, timeoutMs: 500 },
      readBackPing: { retries: 0, timeoutMs: 50 },
    });

    expect(result.status).toBe('flashed');
    expect(result.linkConsumed).toBe(true);
    expect(confirmedFacts).toEqual(['betafpv.rx_2400.nano:LBT:phrase']);
    expect(progress.at(-1)).toBe(1);
    const [entry] = registry.journalEntries(aircraft.id, { device: 'rx', facet: 'firmware' });
    expect(entry?.cause).toBe('write');
    expect(entry?.version).toBe('4.1.0');
  });

  it('cancels before fetching or consuming the link when domain selection is dismissed', async () => {
    const bundle = await makeBundleRef();
    const [host] = MockSerialTransport.pair();
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    let fetched = false;

    const result = await flashElrsReceiverController({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle,
      locate: LOCATE,
      fetchImpl: async () => {
        fetched = true;
        throw new Error('must not fetch');
      },
      dialogs: makeDialogs({ chooseDomain: async () => undefined }),
    });

    expect(result).toEqual({ status: 'cancelled', linkConsumed: false });
    expect(fetched).toBe(false);
  });

  it('reports refusal without consuming the link when the bundle fetch fails', async () => {
    const bundle = await makeBundleRef();
    const [host] = MockSerialTransport.pair();
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'c'.repeat(24) });

    const result = await flashElrsReceiverController({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle,
      locate: LOCATE,
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
      dialogs: makeDialogs(),
    });

    expect(result.status).toBe('refused');
    expect(result.linkConsumed).toBe(false);
  });

  it('reports refusal with linkConsumed true when confirmation is declined', async () => {
    const bundle = await makeBundleRef();
    const [host, device] = MockSerialTransport.pair();
    const holder: { esp?: MockEspDevice } = {};
    new MockFcDevice(device, {
      serialRxDevice: (t) => attachCrsfAndBootloader(t, 'BFPV Nano 2G4RX', 0x00030603, holder),
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'd'.repeat(24) });

    const result = await flashElrsReceiverController({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle,
      locate: LOCATE,
      fetchImpl: streamingFetch(BUNDLE),
      dialogs: makeDialogs({ confirmFlashRx: async () => false }),
      cli: { timeoutMs: 500, settleMs: 10 },
      settleMs: 10,
    });

    expect(result.status).toBe('refused');
    expect(result.linkConsumed).toBe(true);
    expect(holder.esp).toBeUndefined();
  });
});

describe('scanElrsTxController', () => {
  it('acquires the transport after confirmation, records rf, and closes the transport', async () => {
    const [host, device] = MockSerialTransport.pair();
    const crsf = new MockCrsfDevice(device, {
      deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
      displayName: 'RM TX16S Int',
      softwareVersion: 0x00030503,
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const radio = await registry.upsertRadio({ sdId: 'card-1', name: 'TX16S' });
    let closed = false;
    const wrappedClose = host.close.bind(host);
    host.close = async () => {
      closed = true;
      await wrappedClose();
    };

    try {
      const result = await scanElrsTxController({
        acquireTransport: async () => host,
        registry,
        radioId: radio.id,
        dialogs: { confirmScanTx: async () => true },
        lineDelayMs: 0,
        settleMs: 0,
        pingTimeoutMs: 200,
      });

      expect(result.status).toBe('scanned');
      if (result.status === 'scanned') {
        expect(result.outcome).toEqual({
          name: 'RM TX16S Int',
          version: '3.5.3',
          isElrs: true,
          recorded: true,
        });
      }
      expect(closed).toBe(true);
      expect(registry.getRadio(radio.id).devices.rf?.version).toBe('3.5.3');
    } finally {
      crsf.dispose();
    }
  });

  it('matches the exact radio via /HELIUP/<radio-id> when radioId is omitted', async () => {
    const [host, device] = MockSerialTransport.pair();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const registry = await Registry.open(new MemoryRegistryStore());
    await registry.upsertRadio({ sdId: 'card-first', name: 'First Radio' });
    const target = await registry.upsertRadio({ sdId: 'card-second', name: 'Second Radio' });
    const stopLs = device.onData((chunk) => {
      if (dec.decode(chunk).includes('ls /HELIUP')) {
        void device.write(enc.encode(`ls /HELIUP\r\nradio.json\r\n${target.id}\r\n> `));
      }
    });
    const crsf = new MockCrsfDevice(device, {
      deviceAddress: CRSF_ADDRESS.CRSF_TRANSMITTER,
      displayName: 'RM TX15 Int',
      softwareVersion: 0x00040100,
    });

    try {
      const result = await scanElrsTxController({
        acquireTransport: async () => host,
        registry,
        dialogs: { confirmScanTx: async () => true },
        lineDelayMs: 0,
        settleMs: 0,
        pingTimeoutMs: 200,
      });

      expect(result.status).toBe('scanned');
      if (result.status === 'scanned') {
        expect(result.matchedRadioId).toBe(target.id);
        expect(result.outcome.recorded).toBe(true);
      }
      expect(registry.getRadio(target.id).devices.rf?.version).toBe('4.1.0');
    } finally {
      stopLs();
      crsf.dispose();
    }
  });

  it('does not acquire a serial port when confirmation is cancelled', async () => {
    let acquired = false;
    const result = await scanElrsTxController({
      acquireTransport: async () => {
        acquired = true;
        throw new Error('must not open');
      },
      dialogs: { confirmScanTx: async () => false },
    });
    expect(result).toEqual({ status: 'cancelled' });
    expect(acquired).toBe(false);
  });
});

describe('flashElrsTxController', () => {
  it('downloads, acquires transport, confirms, flashes, journals, and closes transport', async () => {
    const bundle = await makeBundleRef();
    const [host, device] = MockSerialTransport.pair();
    const holder: { esp?: MockEspDevice } = {};
    const attached = attachCrsfAndBootloader(
      device,
      'RM TX16S Int',
      0x00030503,
      holder,
      CRSF_ADDRESS.CRSF_TRANSMITTER,
    );
    const registry = await Registry.open(new MemoryRegistryStore());
    const radio = await registry.upsertRadio({ sdId: 'card-2', name: 'TX16S' });
    let closed = false;
    const wrappedClose = host.close.bind(host);
    host.close = async () => {
      closed = true;
      await wrappedClose();
    };

    try {
      const result = await flashElrsTxController({
        acquireTransport: async () => host,
        registry,
        radioId: radio.id,
        bundle,
        locate: LOCATE,
        fetchImpl: streamingFetch(BUNDLE),
        flashDiscriminator: () => 0x5678,
        dialogs: makeDialogs({
          chooseDomain: async () => 'LBT',
          chooseBindingMode: async () => 'keep',
          confirmFlashTx: async (facts) => {
            expect(facts.targetKey).toBe('radiomaster.tx_2400.tx16s');
            expect(facts.parts.length).toBeGreaterThan(0);
            return true;
          },
        }),
        lineDelayMs: 0,
        settleMs: 0,
        bootloaderSettleMs: 0,
        pingTimeoutMs: 200,
        sync: { attempts: 3, timeoutMs: 500 },
      });

      expect(result.status).toBe('flashed');
      expect(result.linkConsumed).toBe(true);
      expect(closed).toBe(true);
      const journal = registry.journalEntries(radio.id, { device: 'rf', facet: 'firmware' });
      expect(journal.some((entry) => entry.cause === 'write' && entry.version === '4.1.0')).toBe(true);
    } finally {
      attached.dispose();
    }
  });

  it('does not fetch or open serial when binding selection is cancelled', async () => {
    const bundle = await makeBundleRef();
    let fetched = false;
    let acquired = false;
    const result = await flashElrsTxController({
      acquireTransport: async () => {
        acquired = true;
        throw new Error('must not acquire');
      },
      bundle,
      locate: LOCATE,
      fetchImpl: async () => {
        fetched = true;
        throw new Error('must not fetch');
      },
      dialogs: makeDialogs({
        chooseDomain: async () => 'LBT',
        chooseBindingMode: async () => undefined,
      }),
    });

    expect(result).toEqual({ status: 'cancelled', linkConsumed: false });
    expect(fetched).toBe(false);
    expect(acquired).toBe(false);
  });
});
