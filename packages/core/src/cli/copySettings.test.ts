// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { copySettingsDump } from './copySettings.js';

function dump(options: {
  uid: string;
  name: string;
  servo: number;
  gain: number;
  board?: string;
  version?: string;
  extra?: readonly string[];
}): string {
  return [
    '# version',
    `# Rotorflight / STM32F405 (S405) ${options.version ?? '4.6.0'} Dec 20 2026 (abc) MSP API: 12.9`,
    'batch start',
    'defaults nosave',
    `board_name ${options.board ?? 'GOOSKY_F4MINI'}`,
    `mcu_id ${options.uid}`,
    `# name: ${options.name}`,
    `servo 1 ${options.servo} -700 700 500 500 333 50 0`,
    `set name = ${options.name}`,
    ...(options.extra ?? []),
    'profile 0',
    `set pitch_p_gain = ${options.gain}`,
    'save',
  ].join('\n');
}

const source = dump({
  uid: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  name: 'Source',
  servo: 1380,
  gain: 55,
  extra: ['set acc_calibration = 1,2,3,100', 'set swash_collective_trim = 178'],
});
const target = dump({
  uid: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  name: 'Target',
  servo: 1418,
  gain: 35,
  extra: ['set acc_calibration = -1,91,-40,200'],
});

describe('copySettingsDump', () => {
  it('takes the tune from the source and keeps the target airframe', () => {
    const result = copySettingsDump(source, target);
    if (!result.ok) throw new Error(result.reason);
    expect(result.dump).toContain('set pitch_p_gain = 55');
    expect(result.dump).toContain('mcu_id bbbbbbbbbbbbbbbbbbbbbbbb');
    expect(result.dump).toContain('servo 1 1418 ');
    expect(result.dump).toContain('set name = Target');
    expect(result.dump).toContain('set acc_calibration = -1,91,-40,200');
    // The target's collective trim is at default, so the source's must not travel.
    expect(result.dump).not.toContain('swash_collective_trim');
    expect(result.dump).not.toMatch(/Source|1380|aaaaaaaa/);
  });

  it('adds a line only the target has before the first profile', () => {
    const trimmed = dump({
      uid: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      name: 'Target',
      servo: 1418,
      gain: 35,
      extra: ['set swash_trim = 1,2'],
    });
    const result = copySettingsDump(source, trimmed);
    if (!result.ok) throw new Error(result.reason);
    expect(result.dump.indexOf('set swash_trim = 1,2')).toBeGreaterThan(0);
    expect(result.dump.indexOf('set swash_trim = 1,2')).toBeLessThan(result.dump.indexOf('profile 0'));
  });

  it('is unchanged when source and target are the same', () => {
    expect(copySettingsDump(target, target)).toEqual({ ok: true, dump: target });
  });

  it('refuses another board or another firmware', () => {
    const base = { uid: 'cc', name: 'x', servo: 1500, gain: 1 };
    expect(copySettingsDump(dump({ ...base, board: 'OTHER' }), target)).toEqual({
      ok: false,
      reason: 'different-board',
    });
    expect(copySettingsDump(dump({ ...base, version: '4.5.1' }), target)).toEqual({
      ok: false,
      reason: 'different-firmware',
    });
  });
});
