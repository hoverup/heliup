// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
} from '@heliup/core';
import { AM32_EEPROM_LAYOUT } from '@heliup/upstream';
import { detectAircraft } from '../detect.js';
import { ESC_SETTING_OFFSETS, aircraftFields } from './fields.js';

const FAST_MSP = { timeoutMs: 500 };

async function detect() {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 7 });
  new MockFcDevice(device, { fcVersion: '4.5.1', uid: 'cafe0123beef4567deadd00d' });
  const registry = await Registry.open(new MemoryRegistryStore());
  return detectAircraft({
    transport: host,
    registry,
    msp: FAST_MSP,
  });
}

describe('aircraftFields', () => {
  it('carries the AM32 setting offsets a core view model cannot import for itself', () => {
    // `AM32_EEPROM_LAYOUT` is transcribed from AM32's own eeprom.h and lives in
    // the GPL package, so `allFields` takes the offsets as input. The whole
    // value of the column is that "settings 0x2e" points at a byte in the hex
    // dump, so the numbers have to be the layout's own.
    expect(ESC_SETTING_OFFSETS['DIR_REVERSED']).toBe(
      AM32_EEPROM_LAYOUT['DIR_REVERSED']!.offset,
    );
    expect(Object.keys(ESC_SETTING_OFFSETS)).toHaveLength(Object.keys(AM32_EEPROM_LAYOUT).length);
  });

  it('unpacks a detection into the everything-page’s input', async () => {
    const groups = aircraftFields({ detect: await detect() });
    const fc = groups.find((group) => group.title === 'Flight controller');
    expect(fc?.rows.find((row) => row.label === 'Firmware version')?.value).toBe('4.5.1');
    // The MCU target, which is the flash-artifact key, and the board name,
    // which is identity. Both, and labelled apart.
    expect(fc?.rows.find((row) => row.label === 'MCU target')?.value).toBe('STM32F405');
    expect(fc?.rows.find((row) => row.label === 'Board name')?.value).toBe('GOOSKY_F4MINI');
  });

  // Absent renders as "— not read —", never omitted and never zero, so two
  // readings of the same aircraft are the same length and can be diffed.
  it('emits every group even when its device was never read', async () => {
    const withNothing = aircraftFields({});
    const withFc = aircraftFields({ detect: await detect() });
    expect(withNothing.map((group) => group.title)).toEqual(withFc.map((group) => group.title));
    const pack = withNothing.find((group) => group.title.startsWith('Pack'));
    expect(pack?.rows[0]?.missing).toBe(true);
    expect(pack?.rows[0]?.value).toBe('— not read —');
  });

  it('appends what a host hands it, verbatim', () => {
    const extra = { title: 'Radio', rows: [{ label: 'model', value: 'TX15S' }] };
    expect(aircraftFields({ extra: [extra] }).at(-1)).toEqual(extra);
  });
});
