// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockSerialTransport } from '../transport/mock.js';
import {
  cellVoltage,
  MSP,
  MspClient,
  MspCommandError,
  MspTimeoutError,
  parseAnalog,
  parseBatteryState,
  parseBoardInfo,
  parseBuildInfo,
  readFcIdentity,
} from './client.js';
import { MockFcDevice } from './mockDevice.js';

// Real STM32 uid captured from a Goosky S2 Ultra during M1 hardware validation.
const UID = '001000aa1111222200040a01';

const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.trim().split(/\s+/).map((byte) => parseInt(byte, 16)));

// Payloads captured verbatim from the Goosky S2 Ultra (factory firmware
// "Rotorflight 4.5.1", build Jul 25 2025, e69823a) — the M1 hardware ground truth.
const HW_BOARD_INFO = fromHex(
  '53 34 30 35 00 00 00 37 09 53 54 4d 33 32 46 34 30 35 0d 47 4f 4f 53 4b 59 5f 46 34 4d 49 4e 49' +
    ' 04 52 54 46 4c 04 47 53 4b 59 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00' +
    ' 00 00 00 00 00 00 00 00 00 00 01 02 a0 0f 00 00 00 00 01 00',
);
const HW_BUILD_INFO = fromHex(
  '4a 75 6c 20 32 35 20 32 30 32 35 30 36 3a 33 36 3a 35 37 65 36 39 38 32 33 61 05 34 2e 35 2e 31',
);

// Payloads captured verbatim from an OLDER Goosky factory build on the same
// F4MINI hardware (2026-12-19, third aircraft, uid 001000cc1111222200040c03):
// "Rotorflight 4.5.0", build Jun 2 2025, e77d192. This is what a first-time
// user plugs in. It reports manufacturer "GOOSK" and NO board name or design —
// both length bytes are 0 — and its hardware definition (resources, alignment,
// clock) lives in its own `diff all` rather than in a custom-defaults area.
const HW_BOARD_INFO_GOOSK_450 = fromHex(
  '53 34 30 35 00 00 00 17 09 53 54 4d 33 32 46 34 30 35 00 00 05 47 4f 4f 53 4b 00 00 00 00 00 00' +
    ' 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 01 02 a0 0f 00 00' +
    ' 00 00 01 00',
);
const HW_BUILD_INFO_GOOSK_450 = fromHex(
  '4a 75 6e 20 20 32 20 32 30 32 35 32 31 3a 31 34 3a 33 34 65 37 37 64 31 39 32 05 34 2e 35 2e 30',
);

async function connectedClient(chunkSize?: number) {
  const [host, device] = MockSerialTransport.pair(chunkSize === undefined ? {} : { chunkSize });
  const fc = new MockFcDevice(device, {
    variant: 'RTFL',
    fcVersion: '2.1.0',
    apiVersion: '12.8',
    uid: UID,
  });
  const client = new MspClient(host, { timeoutMs: 200 });
  await client.open();
  return { client, fc };
}

describe('MspClient', () => {
  it('reads the full FC identity from a mock Rotorflight FC', async () => {
    const { client, fc } = await connectedClient();
    const identity = await readFcIdentity(client);
    expect(identity).toEqual({
      variant: 'RTFL',
      fcVersion: '2.1.0',
      apiVersion: '12.8',
      boardId: 'S405',
      targetName: 'STM32F405',
      boardName: 'GOOSKY_F4MINI',
      boardDesign: 'RTFL',
      manufacturerId: 'GSKY',
      build: { date: 'Jul 25 2025', time: '06:36:57', gitRevision: 'e69823a', version: '2.1.0' },
      uid: UID,
    });
    expect(fc.receivedCommands).toContain(MSP.UID);
    await client.close();
  });

  it('works when the link fragments frames into tiny chunks', async () => {
    const { client } = await connectedClient(3);
    const identity = await readFcIdentity(client);
    expect(identity.uid).toBe(UID);
    await client.close();
  });

  it('serializes concurrent requests over the single in-order link', async () => {
    const { client, fc } = await connectedClient();
    const [variant, version] = await Promise.all([
      client.request(MSP.FC_VARIANT),
      client.request(MSP.FC_VERSION),
    ]);
    expect(variant).toHaveLength(4);
    expect([...version]).toEqual([2, 1, 0]);
    expect(fc.receivedCommands).toEqual([MSP.FC_VARIANT, MSP.FC_VERSION]);
    await client.close();
  });

  it('rejects with MspCommandError when the device answers with an error frame', async () => {
    const { client } = await connectedClient();
    await expect(client.request(0x7777)).rejects.toThrow(MspCommandError);
    // The queue must survive a failed request.
    expect([...(await client.request(MSP.FC_VERSION))]).toEqual([2, 1, 0]);
    await client.close();
  });

  it('times out when nothing answers', async () => {
    const silent = new MockSerialTransport();
    await silent.open();
    const client = new MspClient(silent, { timeoutMs: 20 });
    await client.open();
    await expect(client.request(MSP.FC_VERSION)).rejects.toThrow(MspTimeoutError);
    await client.close();
  });
});

describe('hardware-captured payloads', () => {
  it('parses the real BOARD_INFO payload', () => {
    expect(parseBoardInfo(HW_BOARD_INFO)).toEqual({
      boardId: 'S405',
      targetName: 'STM32F405',
      boardName: 'GOOSKY_F4MINI',
      boardDesign: 'RTFL',
      manufacturerId: 'GSKY',
    });
  });

  it('parses the real BUILD_INFO payload', () => {
    expect(parseBuildInfo(HW_BUILD_INFO)).toEqual({
      date: 'Jul 25 2025',
      time: '06:36:57',
      gitRevision: 'e69823a',
      version: '4.5.1',
    });
  });

  it('parses the older Goosky factory BOARD_INFO: a manufacturer and NO board name', () => {
    // Real hardware, not a constructed edge case. The empty strings must come
    // back ABSENT, not as '' — every board-config lookup keys on `boardName`
    // being undefined, and '' would build the key "GOOSK-".
    const info = parseBoardInfo(HW_BOARD_INFO_GOOSK_450);
    expect(info).toEqual({ boardId: 'S405', targetName: 'STM32F405', manufacturerId: 'GOOSK' });
    expect(info).not.toHaveProperty('boardName');
    expect(info).not.toHaveProperty('boardDesign');
  });

  it('parses the older Goosky factory BUILD_INFO, whose date pads the day with a space', () => {
    expect(parseBuildInfo(HW_BUILD_INFO_GOOSK_450)).toEqual({
      date: 'Jun  2 2025',
      time: '21:14:34',
      gitRevision: 'e77d192',
      version: '4.5.0',
    });
  });

  it('degrades to just the board identifier on short BOARD_INFO payloads', () => {
    expect(parseBoardInfo(fromHex('47 53 4b 59 00 00'))).toEqual({ boardId: 'GSKY' });
    expect(parseBoardInfo(fromHex('47 53'))).toBeUndefined();
  });

  it('renders the real MSP_UID payload to the firmware mcu_id form', async () => {
    // 52 00 30 00 | 10 51 35 30 | 37 34 34 38 → three LE words → the exact
    // string the firmware itself prints as `mcu_id` in diff all output.
    const { client } = await connectedClient();
    const payload = await client.request(MSP.UID);
    expect([...payload]).toEqual([
      0xaa, 0x00, 0x10, 0x00, 0x22, 0x22, 0x11, 0x11, 0x01, 0x0a, 0x04, 0x00,
    ]);
    const identity = await readFcIdentity(client);
    expect(identity.uid).toBe('001000aa1111222200040a01');
    await client.close();
  });
});

describe('parseBatteryState', () => {
  /**
   * Built from rotorflight-firmware `msp.c`'s own write order, NOT from a
   * configurator's reader. The previous fixture encoded the Betaflight layout
   * the parser also assumed, so the two agreed with each other and neither
   * agreed with the firmware — the bug survived every run until a bench
   * comparison against the Rotorflight configurator caught it.
   */
  const payload = (over: Partial<Record<string, number>> = {}): Uint8Array => {
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    bytes[0] = over.state ?? 0; // batteryState_e: 0 = BATTERY_OK
    bytes[1] = over.cells ?? 6;
    view.setUint16(2, over.capacity ?? 5000, true); // mAh
    view.setUint16(4, over.drawn ?? 1200, true); // mAh used
    view.setUint16(6, over.volts ?? 2470, true); // 10mV steps
    view.setUint16(8, over.amps ?? 350, true); // 10mA steps
    bytes[10] = over.charge ?? 80; // %
    bytes[11] = over.profile ?? 0;
    return bytes;
  };

  it('decodes a pack in the order the firmware writes it', () => {
    expect(parseBatteryState(payload())).toEqual({
      cellCount: 6,
      capacity: 5000,
      voltage: 24.7,
      drawn: 1200,
      amps: 3.5,
      state: 'ok',
      chargeLevel: 80,
    });
  });

  it('reads a 3S bench pack the way the configurator shows it', () => {
    // The exact reading that exposed the bug: a Rotorflight configurator
    // showing 12.36V / 3S while heliup showed 0.04V — which was 4 x 10mA of
    // idle current, printed as volts, because every field was one slot out.
    const battery = parseBatteryState(payload({ cells: 3, volts: 1236, amps: 4 }))!;
    expect(battery.voltage).toBe(12.36);
    expect(battery.cellCount).toBe(3);
    expect(battery.amps).toBe(0.04);
    expect(cellVoltage(battery)).toBeCloseTo(4.12);
  });

  it('takes the FC\'s own verdict rather than inferring one from the cell count', () => {
    // A healthy pack is BATTERY_OK = 0. Reading that byte as the cell count is
    // what made every working aircraft look like it had no pack sensing at all,
    // and is why heliup grew an attestation path for a fault of its own.
    expect(parseBatteryState(payload({ state: 0 }))?.state).toBe('ok');
    expect(parseBatteryState(payload({ state: 3, cells: 0, volts: 0 }))?.state).toBe('not-present');
    expect(parseBatteryState(payload({ state: 4 }))?.state).toBe('init');
    // A value the firmware has not defined is left unsaid, never guessed.
    expect(parseBatteryState(payload({ state: 9 }))?.state).toBeUndefined();
  });

  it('still reads an FC that sends no charge level', () => {
    // chargeLevel and profile are the trailing bytes; through `current` is
    // enough for every field a write decision is made from.
    const short = parseBatteryState(payload().subarray(0, 10))!;
    expect(short.voltage).toBe(24.7);
    expect(short.chargeLevel).toBeUndefined();
  });

  it('refuses a short payload rather than inventing a voltage', () => {
    expect(parseBatteryState(new Uint8Array(9))).toBeUndefined();
  });

  it('reports per-cell voltage, the number that says how tired a pack is', () => {
    const battery = parseBatteryState(payload({ cells: 6, volts: 2100 }))!;
    expect(cellVoltage(battery)).toBeCloseTo(3.5);
    // Cell count unknown (0) means no per-cell figure can be claimed.
    expect(cellVoltage({ ...battery, cellCount: 0 })).toBeUndefined();
  });
});

describe('parseAnalog', () => {
  it('decodes the payload in the order the firmware writes it', () => {
    // msp.c: legacy u8 volts, u16 mAh, u16 rssi, u16 current, u16 volts.
    const bytes = new Uint8Array(9);
    const view = new DataView(bytes.buffer);
    bytes[0] = 250; // legacy decivolts — deliberately saturated
    view.setUint16(1, 1234, true); // mAh drawn
    view.setUint16(3, 900, true); // rssi
    view.setUint16(5, 350, true); // centiamps
    view.setUint16(7, 2470, true); // centivolts
    expect(parseAnalog(bytes)).toEqual({ drawn: 1234, rssi: 900, amps: 3.5, voltage: 24.7 });
  });

  it('refuses a short payload rather than reading past it', () => {
    expect(parseAnalog(new Uint8Array(8))).toBeUndefined();
  });
});
