// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { diffCopiedSettings } from './copyDiff.js';

const dump = (arm: string, gains: readonly number[], extra: string): string =>
  [
    'defaults nosave',
    arm,
    'aux 2 0 0 900 900 0 0',
    'adjfunc 2 0 0 1500 1500 0 1500 1500 1500 1500 0 0 100',
    extra,
    ...gains.flatMap((gain, i) => [`profile ${i}`, `set roll_d_gain = ${gain}`]),
    'profile 0',
    'save',
  ].join('\n');

describe('diffCopiedSettings', () => {
  it('pairs old and new values under the profile they belong to, switches first', () => {
    const diff = diffCopiedSettings(
      dump('aux 0 0 0 1645 2090 0 0', [7, 7], 'set gov_startup_time = 100'),
      dump('aux 0 0 0 1950 2050 0 0', [12, 7], ''),
    );
    expect(diff.lines.map((l) => l.text)).toEqual([
      'Switches',
      'aux 0: 0 0 1645 2090 0 0 → 0 0 1950 2050 0 0',
      'General',
      'gov_startup_time: 100 → default',
      'Profile 1',
      'roll_d_gain: 7 → 12',
    ]);
    expect(diff.changedCount).toBe(3);
  });

  it('does not list unused slots that disappear', () => {
    const before = dump('', [7], '');
    const after = before.replace(/^(aux|adjfunc) 2 .*$/gm, '');
    expect(diffCopiedSettings(before, after).changedCount).toBe(0);
  });
});
