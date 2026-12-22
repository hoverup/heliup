// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { MSP, type MspClient } from '@heliup/core';
import { hasFlightBattery, probeBatteryState } from './battery.js';

function batteryPayload(voltageCentiV: number, cellCount: number): Uint8Array {
  const bytes = new Uint8Array(11);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0; // state
  bytes[1] = cellCount;
  view.setUint16(6, voltageCentiV, true);
  return bytes;
}

describe('probeBatteryState', () => {
  it('polls until Rotorflight latches cellCount when voltage > 0 and cellCount === 0', async () => {
    const responses = [
      batteryPayload(1217, 0),
      batteryPayload(1217, 0),
      batteryPayload(1217, 3),
    ];
    const request = vi.fn(async (cmd: number) => {
      expect(cmd).toBe(MSP.BATTERY_STATE);
      return responses.shift() ?? batteryPayload(1217, 3);
    });
    const msp = { request } as unknown as MspClient;

    const battery = await probeBatteryState(msp, { maxAttempts: 5, intervalMs: 1 });
    expect(hasFlightBattery(battery)).toBe(true);
    expect(battery?.cellCount).toBe(3);
    expect(battery?.voltage).toBeCloseTo(12.17, 2);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('respects waitOnZeroVoltageAttempts when voltage === 0', async () => {
    const request = vi.fn(async () => batteryPayload(0, 0));
    const msp = { request } as unknown as MspClient;

    const immediate = await probeBatteryState(msp, {
      maxAttempts: 5,
      waitOnZeroVoltageAttempts: 0,
      intervalMs: 1,
    });
    expect(immediate?.voltage).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);

    request.mockClear();
    const waited = await probeBatteryState(msp, {
      maxAttempts: 5,
      waitOnZeroVoltageAttempts: 2,
      intervalMs: 1,
    });
    expect(waited?.voltage).toBe(0);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('logs probe errors via onLog instead of swallowing them', async () => {
    const logs: string[] = [];
    const msp = {
      request: vi.fn(async () => {
        throw new Error('MSP timeout');
      }),
    } as unknown as MspClient;

    const battery = await probeBatteryState(msp, { onLog: (m) => logs.push(m) });
    expect(battery).toBeUndefined();
    expect(logs).toEqual(['battery probe failed: MSP timeout']);
  });
});
