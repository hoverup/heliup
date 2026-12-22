// SPDX-License-Identifier: GPL-3.0-only

/**
 * The receiver flash, end to end against a pretend FC, a pretend ExpressLRS
 * receiver on its serial-RX UART, and the ESP8285 ROM loader that receiver
 * becomes once it hears the bootloader frame — ONE passthrough session.
 *
 * What is pinned here is the ORDER: the receiver is read and its target
 * resolved before anything is written, a refusal at any point writes nothing,
 * and a refusal that needed the receiver's answer says the link is consumed.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  crc32,
  type ArtifactRef,
  type SerialTransport,
} from '@heliup/core';
import {
  MockCrsfDevice,
  MockEspDevice,
  deriveElrsUid,
  readElrsOptions,
} from '@heliup/upstream';
import {
  ReceiverFlashRefusal,
  flashAircraftReceiver,
  type ReceiverFlashFacts,
} from './rxFlash.js';

const encoder = new TextEncoder();

/** A stored (uncompressed) zip — what `readZip` reads, without a compressor. */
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

const BUNDLE = storedZip({
  'firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin': esp8285(),
  'firmware/FCC/Unified_ESP8285_2400_RX/firmware.bin': esp8285(),
  'firmware/hardware/RX/Generic 2400 PA.json': '{"serial_rx": 3, "radio_dcdc": false}',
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
          prior_target_name: 'BETAFPV_Nano_2400_RX',
        },
      },
    },
  }),
});

const ARTIFACT: ArtifactRef = { sha256: 'b'.repeat(64), redistributable: true, url: 'https://example.test/firmware.zip' };

/**
 * The receiver: answers CRSF as `displayName` until it hears the bootloader
 * frame (EC 09 32 'b' 'l' …), then becomes the ESP8285 ROM loader.
 */
function receiver(displayName: string, holder: { esp?: MockEspDevice; answersAfterFlash?: boolean }) {
  return (transport: SerialTransport) => {
    const crsf = new MockCrsfDevice(transport, { displayName, softwareVersion: 0x00030603 });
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
    // Once the loader has started the new firmware, a CRSF ping is answered again.
    let rebooted: MockCrsfDevice | undefined;
    transport.onData(() => {
      if (holder.esp?.ranUserCode === true && holder.answersAfterFlash === true) {
        rebooted ??= new MockCrsfDevice(transport, { displayName, softwareVersion: 0x00040100 });
      }
    });
    return { dispose: () => { crsf.dispose(); stop(); } };
  };
}

async function bench(name = 'BFPV Nano 2G4RX') {
  const [host, device] = MockSerialTransport.pair();
  const holder: { esp?: MockEspDevice; answersAfterFlash?: boolean } = {};
  const fc = new MockFcDevice(device, { serialRxDevice: receiver(name, holder) });
  const registry = await Registry.open(new MemoryRegistryStore());
  const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
  const logs: string[] = [];
  const asked: ReceiverFlashFacts[] = [];
  const run = (overrides: { phrase?: string | undefined; agree?: boolean } = {}) =>
    flashAircraftReceiver({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle: { bytes: BUNDLE, artifact: ARTIFACT, version: '4.1.0' },
      domain: 'LBT',
      phrase: 'phrase' in overrides ? overrides.phrase : 'example phrase',
      flashDiscriminator: 0xbeef,
      confirm: async (facts) => {
        asked.push(facts);
        return overrides.agree ?? true;
      },
      onLog: (message) => logs.push(message),
      cli: { timeoutMs: 500, settleMs: 10 },
      settleMs: 10,
      readBackPing: { retries: 3, timeoutMs: 100 },
    });
  return { fc, holder, registry, aircraftId: aircraft.id, logs, asked, run };
}

/** What the ROM loader ended up holding at 0x0. */
function written(esp: MockEspDevice | undefined): Uint8Array {
  if (esp === undefined) return new Uint8Array(0);
  const size = Math.max(-1, ...esp.flash.keys()) + 1;
  return Uint8Array.from({ length: size }, (_, at) => esp.flash.get(at) ?? 0xff);
}

describe('flashAircraftReceiver', () => {
  it('asks the new firmware who it is over the same link, without another reboot', async () => {
    const b = await bench();
    b.holder.answersAfterFlash = true;
    const { readBack } = await b.run();
    expect(readBack?.version).toBe('4.1.0');
    expect(readBack?.info?.displayName).toBe('BFPV Nano 2G4RX');
  }, 30_000);

  it('still succeeds when the new firmware does not answer in time', async () => {
    const b = await bench();
    const outcome = await b.run();
    expect(outcome.running).toBe(true);
    expect(outcome.readBack).toBeUndefined();
  }, 30_000);

  it('reads the receiver, resolves its target, asks, then writes — in one passthrough', async () => {
    const b = await bench();
    const { facts, running } = await b.run();

    expect(b.asked).toHaveLength(1);
    // The ROM was left the esptool way, and never sent the FLASH_END it refuses.
    expect(running).toBe(true);
    expect(b.holder.esp?.refusedFlashEnds).toBe(0);
    expect(b.holder.esp?.ranUserCode).toBe(true);
    expect(facts).toMatchObject({
      name: 'BFPV Nano 2G4RX',
      currentVersion: '3.6.3',
      targetVersion: '4.1.0',
      targetKey: 'betafpv.rx_2400.nano',
      domain: 'LBT',
      firmwarePath: 'firmware/LBT/Unified_ESP8285_2400_RX/firmware.bin',
      binding: 'phrase',
    });
    expect(facts.uidHex).toBe([...deriveElrsUid('example phrase')].map((x) => x.toString(16).padStart(2, '0')).join(' '));

    // The ROM loader holds the configured image: the phrase's uid, a fresh
    // discriminator, and the WiFi recovery interval.
    const image = written(b.holder.esp);
    expect(readElrsOptions(image)).toMatchObject({
      uid: [...deriveElrsUid('example phrase')],
      'flash-discriminator': 0xbeef,
      'wifi-on-interval': 60,
    });

    // …and it recorded itself, as written and NOT read back.
    const [newest] = b.registry.journalEntries(b.aircraftId, { device: 'rx', facet: 'firmware' });
    expect(newest).toMatchObject({ cause: 'write', version: '4.1.0' });
    expect(newest?.provenance).toContain('NOT read back');
    // Registry.devices.rx is updated alongside the journal.
    expect(b.registry.getAircraft(b.aircraftId).devices.rx).toMatchObject({
      version: '4.1.0',
      source: 'msp',
    });
  }, 30_000);

  it('writes NOTHING when the receiver’s name resolves to no target — and says the link is gone', async () => {
    const b = await bench('Mystery RX');
    const error = await b.run().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ReceiverFlashRefusal);
    expect((error as ReceiverFlashRefusal).linkConsumed).toBe(true);
    expect((error as Error).message).toContain('Mystery RX');
    expect(b.asked).toHaveLength(0);
    expect(b.holder.esp).toBeUndefined();
  }, 30_000);

  it('writes NOTHING when the operator declines', async () => {
    const b = await bench();
    const error = await b.run({ agree: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ReceiverFlashRefusal);
    expect(b.asked).toHaveLength(1);
    expect(b.holder.esp).toBeUndefined();
  }, 30_000);

  it('says NOTHING WAS ERASED when the receiver never reaches its bootloader', async () => {
    // A sync that never answers is before FLASH_BEGIN, which is what erases.
    // Reporting that as a partial image sent the operator looking for damage.
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, {
      serialRxDevice: (t) => new MockCrsfDevice(t, { displayName: 'BFPV Nano 2G4RX', softwareVersion: 0x00030603 }),
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    const error = await flashAircraftReceiver({
      transport: host,
      registry,
      aircraftId: aircraft.id,
      bundle: { bytes: BUNDLE, artifact: ARTIFACT, version: '4.1.0' },
      domain: 'LBT',
      phrase: 'example phrase',
      flashDiscriminator: 1,
      confirm: async () => true,
      cli: { timeoutMs: 500, settleMs: 10 },
      settleMs: 10,
      sync: { attempts: 3, timeoutMs: 100 },
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ReceiverFlashRefusal);
    expect((error as Error).message).toContain('nothing was erased');
    expect((error as ReceiverFlashRefusal).linkConsumed).toBe(true);
  }, 30_000);

  it('refuses an empty phrase BEFORE the hand-over, so it costs nothing', async () => {
    const b = await bench();
    const error = await b.run({ phrase: '' }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ReceiverFlashRefusal);
    expect((error as ReceiverFlashRefusal).linkConsumed).toBe(false);
    expect(b.fc.inSerialPassthrough).toBe(false);
  }, 30_000);

  it('keeps the stored binding when no phrase is given', async () => {
    const b = await bench();
    const { facts } = await b.run({ phrase: undefined });
    expect(facts.binding).toBe('keep');
    expect(readElrsOptions(written(b.holder.esp))?.uid).toBeUndefined();
  }, 30_000);
});
