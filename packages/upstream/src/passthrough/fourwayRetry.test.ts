// SPDX-License-Identifier: GPL-3.0-only

/**
 * Retries have to back off, because the interference is PERIODIC.
 *
 * Found on a Goosky S2 Ultra, 2026-08-05. Whole-image ESC reads (27 KB, 108
 * blocks) failed part-way with `D_GENERAL_ERROR` while the handset was
 * transmitting, and completed cleanly with it powered off. The operator worked
 * it out; the mechanism is that the flight controller BIT-BANGS 4-way on the
 * motor signal wire, so servicing CRSF frames every 2-4 ms raises its interrupt
 * load and it starts missing edges.
 *
 * The retry loop had NO DELAY. Four attempts fired back to back all landed
 * inside the same busy window, so `retries: 4` behaved as one attempt — which
 * is exactly what the bench saw. A short, non-doubling backoff steps ACROSS the
 * interferer's period instead of sitting inside it.
 */

import { describe, expect, it } from 'vitest';
import {
  FOURWAY_ACK,
  FOURWAY_RETRY_DELAYS_MS,
  FourWayClient,
  FourWayError,
  MockSerialTransport,
} from '@heliup/core';
import { MockFourWayDevice } from './mockDevices.js';

function connect(options: { retryDelaysMs?: readonly number[] } = {}) {
  const [host, port] = MockSerialTransport.pair();
  const fc = new MockFourWayDevice(port);
  const client = new FourWayClient(host, {
    timeoutMs: 300,
    ...(options.retryDelaysMs !== undefined ? { retryDelaysMs: options.retryDelaysMs } : {}),
  });
  client.attach();
  return { client, fc };
}

describe('the backoff exists at all', () => {
  it('waits between attempts instead of firing them back to back', async () => {
    const { client, fc } = connect({ retryDelaysMs: [40, 40, 40] });
    // Fail the handshake twice, then let it through — the failure mode upstream
    // retries ten times for, and the one the bench hit on reads.
    let failures = 2;
    fc.failInitFlash = () => (failures-- > 0 ? true : false);

    const started = Date.now();
    await client.initFlash(0, 4);
    const elapsed = Date.now() - started;

    // Two retries at 40 ms. A lower bound only — the point is that it is not
    // zero, which is what it was.
    expect(elapsed).toBeGreaterThanOrEqual(70);
  });

  it('does not wait when the first attempt succeeds', async () => {
    const { client } = connect({ retryDelaysMs: [500] });
    const started = Date.now();
    await client.initFlash(0, 4);
    expect(Date.now() - started).toBeLessThan(250);
  });
});

describe('the schedule is shaped for a periodic interferer', () => {
  it('starts longer than a 500 Hz frame gap', () => {
    // CRSF at 500 Hz is a 2 ms period. A retry inside that window is the same
    // attempt again.
    expect(FOURWAY_RETRY_DELAYS_MS[0]).toBeGreaterThan(2);
  });

  it('is NOT a doubling, which could stay phase-locked', () => {
    // An exact doubling can remain in step with a periodic source. These step
    // across it instead.
    const ratios = FOURWAY_RETRY_DELAYS_MS.slice(1).map(
      (delay, i) => delay / (FOURWAY_RETRY_DELAYS_MS[i] ?? 1),
    );
    expect(ratios.some((ratio) => ratio === 2)).toBe(false);
  });

  it('ends long enough to outlast a burst', () => {
    expect(FOURWAY_RETRY_DELAYS_MS.at(-1)).toBeGreaterThanOrEqual(40);
  });
});

describe('the error says what to do about it', () => {
  it('names the handset on D_GENERAL_ERROR', () => {
    // Nothing in the protocol hints at this, and the operator cannot be
    // expected to deduce that a transmitting radio breaks a wired flash.
    const error = new FourWayError(0x3a, FOURWAY_ACK.D_GENERAL_ERROR);
    expect(error.message).toMatch(/POWER THE HANDSET OFF/);
    expect(error.message).toMatch(/bit-bangs/);
  });

  it('does not offer that advice where it is irrelevant', () => {
    const error = new FourWayError(0x3a, FOURWAY_ACK.D_COMMAND_FAILED);
    expect(error.message).not.toMatch(/HANDSET/);
  });
});
