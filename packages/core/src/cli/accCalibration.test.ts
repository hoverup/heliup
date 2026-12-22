// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  accCalibrationKey,
  rekeyAccCalibration,
  uidMemoryBytes,
  usesAccCalibrationKey,
} from './accCalibration.js';

// Three example UIDs. The keys were computed by a separate
// implementation of Rotorflight's `crc16_calc` (poly 0x1021, init 0) over the
// UID in memory order — not by the code under test.
const BOARDS = [
  // The first two have raw keys above 32767, which wrap negative as int16.
  { uid: '001000cc1111222200040c03', key: -9080 }, // aircraft-f6bca03e
  { uid: '001000bb1111222200040b02', key: -23717 }, // aircraft-2e1a3b8a
  { uid: '001000aa1111222200040a01', key: 15250 }, // aircraft-b4960240
];

describe('accCalibrationKey', () => {
  it('reads the uid in MEMORY order — the MSP_UID payload, not the printed words', () => {
    // MSP_UID captured off aircraft-f6bca03e: cc 00 10 00 22 22 11 11 03 0c 04 00.
    expect([...uidMemoryBytes('001000cc1111222200040c03')]).toEqual([
      0xcc, 0x00, 0x10, 0x00, 0x22, 0x22, 0x11, 0x11, 0x03, 0x0c, 0x04, 0x00,
    ]);
  });

  it('matches the firmware formula on real boards, as the int16 the firmware holds', () => {
    for (const { uid, key } of BOARDS) {
      expect(accCalibrationKey(uid), uid).toBe(key);
      // Never the 4.5 flag values, which is what makes `…,1` detectably stale.
      expect([0, 1]).not.toContain(accCalibrationKey(uid));
    }
  });

  it('refuses something that is not a 96-bit uid', () => {
    expect(() => accCalibrationKey('nope')).toThrow(/96-bit/);
  });

  it('applies from 4.6 up; 4.5 reads the field as a flag', () => {
    expect(usesAccCalibrationKey('4.6.0')).toBe(true);
    expect(usesAccCalibrationKey('4.7.1')).toBe(true);
    expect(usesAccCalibrationKey('4.5.1')).toBe(false);
  });
});

describe('rekeyAccCalibration', () => {
  const uid = BOARDS[0]!.uid;
  const dump = (mcu: string, acc = 'set acc_calibration = -1,91,-40,1') =>
    ['# version', `mcu_id ${mcu}`, 'set gov_headspeed = 4400', acc, 'save'].join('\n');

  it('re-marks a 4.5 calibration from THIS board for 4.6 — the field-day bug', () => {
    const result = rekeyAccCalibration(dump(uid), { stm32Uid: uid, firmwareVersion: '4.6.0' });
    expect(result.dump).toContain('set acc_calibration = -1,91,-40,-9080');
    expect(result.dump).not.toContain(',1\n');
    expect(result.change).toEqual({
      from: 'set acc_calibration = -1,91,-40,1',
      to: 'set acc_calibration = -1,91,-40,-9080',
    });
    // Nothing else moves.
    expect(result.dump).toContain('set gov_headspeed = 4400');
  });

  it('will NOT mark another board’s calibration as this board’s — and says so', () => {
    const result = rekeyAccCalibration(dump(BOARDS[1]!.uid), { stm32Uid: uid, firmwareVersion: '4.6.0' });
    expect(result.dump).toContain('set acc_calibration = -1,91,-40,1');
    expect(result.change).toBeUndefined();
    expect(result.notRekeyed).toContain(BOARDS[1]!.uid);
  });

  it('will not guess when the dump names no board', () => {
    const noMcu = ['# version', 'set acc_calibration = -1,91,-40,1'].join('\n');
    const result = rekeyAccCalibration(noMcu, { stm32Uid: uid, firmwareVersion: '4.6.0' });
    expect(result.change).toBeUndefined();
    expect(result.notRekeyed).toContain('no mcu_id');
  });

  it('leaves alone: firmware below 4.6, an uncalibrated 0, an already-correct key, no line', () => {
    expect(rekeyAccCalibration(dump(uid), { stm32Uid: uid, firmwareVersion: '4.5.1' }).change).toBeUndefined();
    const zero = rekeyAccCalibration(dump(uid, 'set acc_calibration = 0,0,0,0'), { stm32Uid: uid, firmwareVersion: '4.6.0' });
    expect(zero.change).toBeUndefined();
    expect(zero.notRekeyed).toBeUndefined();
    const keyed = dump(uid, 'set acc_calibration = -1,91,-40,-9080');
    expect(rekeyAccCalibration(keyed, { stm32Uid: uid, firmwareVersion: '4.6.0' }).dump).toBe(keyed);
    expect(rekeyAccCalibration('# version\nmcu_id x', { stm32Uid: uid, firmwareVersion: '4.6.0' }).change).toBeUndefined();
  });

  it('keeps CRLF line endings intact', () => {
    const crlf = dump(uid).replace(/\n/g, '\r\n');
    const result = rekeyAccCalibration(crlf, { stm32Uid: uid, firmwareVersion: '4.6.0' });
    expect(result.dump).toContain('set acc_calibration = -1,91,-40,-9080\r\n');
  });
});
