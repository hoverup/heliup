// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockFcDevice, MockSerialTransport, MspClient } from '@heliup/core';
import { SERVO_CENTRE_WINDOW_US, ServoCentreSession } from './servoCentre.js';

const OFF = 2001;

async function bench(mids = [1500, 1520, 1480]) {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 9 });
  const fc = new MockFcDevice(device, {});
  fc.servoMids = [...mids];
  const client = new MspClient(host, { timeoutMs: 500 });
  await client.open();
  const logs: string[] = [];
  return { fc, client, logs, log: (m: string) => logs.push(m) };
}

describe('ServoCentreSession', () => {
  it('holds every servo at its centre', async () => {
    const b = await bench();
    const session = await ServoCentreSession.begin(b.client, b.log);
    expect(session.count).toBe(3);
    expect(b.fc.servoOverrides.slice(0, 3)).toEqual([0, 0, 0]);
    expect(session.state.mids).toEqual([1500, 1520, 1480]);
    await session.release();
  });

  it('moves ONE servo’s centre immediately, without saving', async () => {
    const b = await bench();
    const session = await ServoCentreSession.begin(b.client, b.log);
    await session.nudge(1, 10);
    await session.nudge(1, -3);
    expect(b.fc.servoMids).toEqual([1500, 1527, 1480]);
    expect(b.fc.eepromWrites).toBe(0);
    await session.release();
  });

  it('never moves a centre more than the window from where it started', async () => {
    const b = await bench();
    const session = await ServoCentreSession.begin(b.client, b.log);
    for (let i = 0; i < 30; i++) await session.nudge(0, 10);
    expect(b.fc.servoMids[0]).toBe(1500 + SERVO_CENTRE_WINDOW_US);
    await expect(session.nudge(5, 1)).rejects.toThrow(/no servo 6/);
    await session.release();
  });

  it('saves on save(), reads it back, and keeps saved centres on release', async () => {
    const b = await bench();
    const session = await ServoCentreSession.begin(b.client, b.log);
    await session.nudge(2, 15);
    await session.save();
    expect(b.fc.eepromWrites).toBe(1);
    expect(b.fc.savedServoMids).toEqual([1500, 1520, 1495]);
    await session.release();
    expect(b.fc.servoMids).toEqual([1500, 1520, 1495]);
    expect(b.fc.servoOverrides.slice(0, 3)).toEqual([OFF, OFF, OFF]);
  });

  it('on release: holds OFF and UNSAVED centres put back', async () => {
    const b = await bench();
    const session = await ServoCentreSession.begin(b.client, b.log);
    await session.nudge(0, -25);
    const { clean } = await session.release();
    expect(clean).toBe(true);
    expect(b.fc.servoMids).toEqual([1500, 1520, 1480]);
    expect(b.fc.servoOverrides.slice(0, 3)).toEqual([OFF, OFF, OFF]);
    expect(b.logs.join('\n')).toContain('unsaved centre discarded');
    expect((await session.release()).clean).toBe(true);
    await expect(session.nudge(0, 1)).rejects.toThrow(/released/);
  });
});
