// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  SERVO_OVERRIDE_OFF,
  ServoConfigError,
  encodeServoCenter,
  encodeServoOverride,
  parseServoConfigurations,
} from './servo.js';

describe('MSP_SERVO_CONFIGURATIONS', () => {
  it('reads count then eight u16 per servo, min/max signed', () => {
    const payload = new Uint8Array(1 + 2 * 16);
    const view = new DataView(payload.buffer);
    view.setUint8(0, 2);
    view.setUint16(1, 1520, true);
    view.setInt16(3, -700, true);
    view.setInt16(5, 700, true);
    view.setUint16(15, 1, true); // flags of servo 0
    view.setUint16(17, 1475, true);
    expect(parseServoConfigurations(payload)).toEqual([
      { mid: 1520, min: -700, max: 700, flags: 1 },
      { mid: 1475, min: 0, max: 0, flags: 0 },
    ]);
  });

  it('refuses a payload shorter than the count it announces', () => {
    expect(() => parseServoConfigurations(Uint8Array.of(3, 0, 0))).toThrow(ServoConfigError);
  });
});

describe('servo writes', () => {
  it('encodes an override as u8 index, i16 value — 0 holds the servo at its centre', () => {
    expect([...encodeServoOverride(2, 0)]).toEqual([2, 0, 0]);
    expect([...encodeServoOverride(0, SERVO_OVERRIDE_OFF)]).toEqual([0, 0xd1, 0x07]);
  });

  it('encodes a centre as exactly 3 bytes — the firmware rejects anything else', () => {
    expect([...encodeServoCenter(1, 1525)]).toEqual([1, 0xf5, 0x05]);
    expect(() => encodeServoCenter(0, 2600)).toThrow(ServoConfigError);
    expect(() => encodeServoCenter(0, 1500.5)).toThrow(ServoConfigError);
  });
});
