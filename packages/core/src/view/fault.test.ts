// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { FOURWAY_ACK, FourWayError } from '../passthrough/fourway.js';
import { DEVICE_SUMMARY_MAX, faultDetail, faultSummary } from './fault.js';

describe('what a failure may say on a device', () => {
  it('splits a 4-way fault from its REMEDIATION', () => {
    // The bench string, and the whole of it was rendered on both ESC rows in
    // both columns, ellipsised mid-word, where a version belongs. "POWER THE
    // HANDSET OFF and try again" is advice about the OPERATION that failed, not
    // a fact about the ESC — so it never reaches a device node.
    const error = new FourWayError(0x37, FOURWAY_ACK.D_GENERAL_ERROR);
    expect(error.summary).toBe('4-way 0x37: D_GENERAL_ERROR');
    expect(error.remedy).toContain('POWER THE HANDSET OFF');
    expect(faultSummary(error)).toBe('4-way 0x37: D_GENERAL_ERROR');
    expect(faultSummary(error)!.length).toBeLessThanOrEqual(DEVICE_SUMMARY_MAX);

    // `message` is UNCHANGED and still carries everything, because the activity
    // log is where a whole session is read back from and the advice is exactly
    // what it is for.
    expect(faultDetail(error)).toContain('D_GENERAL_ERROR');
    expect(faultDetail(error)).toContain('POWER THE HANDSET OFF');
  });

  it('carries no remedy where there is nothing to try', () => {
    const error = new FourWayError(0x3a, FOURWAY_ACK.I_INVALID_CRC);
    expect(error.remedy).toBeUndefined();
    expect(error.message).toBe('4-way 0x3a: I_INVALID_CRC');
  });

  it('takes the first sentence of an error that carries no summary', () => {
    const error = new Error('EEPROM page too short to identify. Try scanning again.');
    expect(faultSummary(error)).toBe('EEPROM page too short to identify');
  });

  it('DROPS a fault it cannot say briefly, rather than truncating it', () => {
    // An ellipsis mid-word is the defect this module exists to remove. The full
    // text is always in the log and on the selected device's detail, so the row
    // loses nothing by saying the status word instead.
    expect(faultSummary(new Error('x'.repeat(DEVICE_SUMMARY_MAX + 1)))).toBeUndefined();
  });

  it('handles a thrown non-Error, because a transport can throw anything', () => {
    expect(faultSummary('no answer')).toBe('no answer');
    expect(faultDetail('no answer')).toBe('no answer');
  });
});
