// SPDX-License-Identifier: GPL-3.0-only

/**
 * The everything-page exists because a decoded field cannot reveal a wrong
 * layout. These pin the properties that make it able to: nothing is dropped,
 * absent is visibly not zero, and the raw bytes are there to check against.
 */

import { describe, expect, it } from 'vitest';
import { MSP, parseBatteryState } from '../index.js';
import { allFields, allFieldsAsText, hexDump } from './allFields.js';

/** The bench payload: 3S at 12.36 V drawing 0.04 A, in Rotorflight's order. */
const BATTERY = Uint8Array.of(0, 3, 0x88, 0x13, 0, 0, 0xd4, 0x04, 0x04, 0x00, 80, 0);

describe('allFields', () => {
  it('shows the pack fields at the offsets the firmware writes them', () => {
    const battery = parseBatteryState(BATTERY)!;
    const groups = allFields({ diagnostics: { battery, voltageMeters: [], currentMeters: [], motors: [], unsupported: [], raw: { [MSP.BATTERY_STATE]: BATTERY } } });
    const pack = groups.find((g) => g.title.includes('BATTERY_STATE'))!;
    const value = (label: string): string | undefined =>
      pack.rows.find((r) => r.label === label)?.value;

    expect(value('Voltage')).toBe('12.36 V');
    expect(value('Cell count')).toBe('3');
    expect(value('Current')).toBe('0.04 A');
    expect(value('FC verdict')).toBe('ok');
    expect(value('Per cell')).toBe('4.12 V/cell');
  });

  it('carries the raw payload beside the decoded fields', () => {
    // The whole point. Without this a wrong layout is undetectable from the
    // page — every number looks like a number.
    const groups = allFields({
      diagnostics: {
        battery: parseBatteryState(BATTERY)!,
        voltageMeters: [],
        currentMeters: [],
        motors: [],
        unsupported: [],
        raw: { [MSP.BATTERY_STATE]: BATTERY },
      },
    });
    const pack = groups.find((g) => g.title.includes('BATTERY_STATE'))!;
    expect(pack.raw).toContain('00 03 88 13 00 00 d4 04 04 00 50 00');
  });

  it('says a field was not read rather than omitting it or showing zero', () => {
    // Both alternatives hide the failure this page is for: omission reads as
    // "nothing is there", zero reads as a measurement.
    const groups = allFields({});
    const pack = groups.find((g) => g.title.includes('BATTERY_STATE'))!;
    expect(pack.rows.every((r) => r.missing === true)).toBe(true);
    expect(pack.rows[0]?.value).not.toBe('0');
  });

  it('emits every group even when the device is absent', () => {
    // A page that is different lengths on different aircraft cannot be diffed
    // against itself, and an absent section is indistinguishable from an
    // absent device.
    const titles = allFields({}).map((g) => g.title);
    for (const expected of [
      'Flight controller',
      'Pack — MSP_BATTERY_STATE',
      'Pack — MSP_BATTERY_CONFIG',
      'Voltage meters',
      'Current meters',
      'Motor telemetry',
      'ESCs',
      'ELRS Receiver',
    ]) {
      expect(titles, expected).toContain(expected);
    }
  });

  it('lists every AM32 settings byte, not a chosen few', () => {
    // A flash that silently changed motor direction or timing is a crash on a
    // tail motor. Every setting belongs where somebody can diff it.
    const settings = { motor_direction: 1, sinusoidal_startup: 0, comp_pwm: 1 };
    const groups = allFields({
      escs: [
        {
          index: 1,
          info: {
            version: '2.20',
            name: 'GOOSKY_3S_F421',
            signature: 0x3506,
            eepromLayout: 2,
            bootloaderRevision: 10,
            bootloaderMarker: true,
            settings,
            raw: Uint8Array.of(1, 2, 10, 2, 20),
          },
        },
      ],
    });
    const esc = groups.find((g) => g.title === 'ESC 1')!;
    for (const name of Object.keys(settings)) {
      expect(esc.rows.some((r) => r.label === name), name).toBe(true);
    }
    expect(esc.raw).toContain('01 02 0a 02 14');
  });

  it('prints each setting at the offset the HOST says it lives at', () => {
    // The offsets come from `AM32_EEPROM_LAYOUT`, which is transcribed from
    // AM32's `eeprom.h` and lives in `@heliup/upstream` — a package this one
    // may not import. So they arrive as a parameter, and a name the host has
    // no offset for still gets a row, saying honestly that it only knows the
    // page rather than the byte.
    const groups = allFields({
      escs: [
        {
          index: 0,
          info: {
            version: '2.20',
            signature: 0x3506,
            eepromLayout: 2,
            bootloaderRevision: 10,
            bootloaderMarker: true,
            settings: { DIR_REVERSED: 1, SOMETHING_NEW: 0 },
          },
        },
      ],
      escSettingOffsets: { DIR_REVERSED: 0x17 },
    });
    const esc = groups.find((g) => g.title === 'ESC 0')!;
    expect(esc.rows.find((r) => r.label === 'DIR_REVERSED')?.source).toBe('settings 0x17');
    expect(esc.rows.find((r) => r.label === 'SOMETHING_NEW')?.source).toBe('settings page');
  });

  it('puts the hex in the text export, because that is the part under suspicion', () => {
    const text = allFieldsAsText(
      allFields({
        diagnostics: {
          battery: parseBatteryState(BATTERY)!,
          voltageMeters: [],
          currentMeters: [],
          motors: [],
          unsupported: [],
          raw: { [MSP.BATTERY_STATE]: BATTERY },
        },
      }),
    );
    expect(text).toContain('12.36 V');
    expect(text).toContain('00 03 88 13');
    expect(text).toContain('## Pack — MSP_BATTERY_STATE');
  });
});

describe('hexDump', () => {
  it('annotates each line with its offset, which is what an offset bug needs', () => {
    const dump = hexDump(Uint8Array.from({ length: 18 }, (_, i) => i))!;
    expect(dump.split('\n')[0]).toBe('0000  00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f');
    expect(dump.split('\n')[1]).toBe('0010  10 11');
  });

  it('has nothing to show for a payload that never arrived', () => {
    expect(hexDump(undefined)).toBeUndefined();
  });
});
