// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  assessComponent,
  buildReport,
  newestVersion,
  parsePin,
  releaseVersionsFromTags,
} from '../scripts/check-upstream.mjs';
import manifest from '../data/manifest.json';

describe('upstream release watch', () => {
  it('keeps only final release tags', () => {
    const versions = releaseVersionsFromTags([
      '4.6.0',
      '4.6.0-RC3',
      'release/4.5.1',
      'snapshot/4.6.0-20260208',
      'v2.12.2',
      'v2.20',
      'testing/2025-06-08-1',
      'nightly',
    ]);
    expect(versions).toEqual([
      { major: 4, minor: 6, patch: 0 },
      { major: 4, minor: 5, patch: 1 },
      { major: 2, minor: 12, patch: 2 },
      { major: 2, minor: 20, patch: 0 },
    ]);
  });

  it('finds the newest final', () => {
    expect(
      newestVersion(releaseVersionsFromTags(['4.5.1', '4.6.0', 'v4.4.0'])),
    ).toEqual({ major: 4, minor: 6, patch: 0 });
    expect(newestVersion([])).toBeUndefined();
  });

  it('parses pins out of ranges', () => {
    expect(parsePin('4.5.x')).toEqual({ major: 4, minor: 5, patch: 0 });
    expect(parsePin('>=2.10')).toEqual({ major: 2, minor: 10, patch: 0 });
    expect(parsePin('latest')).toBeUndefined();
  });

  it('judges pins without ordering across version lines', () => {
    const v = (major: number, minor: number, patch: number) => ({ major, minor, patch });
    expect(assessComponent(v(4, 6, 0), v(4, 6, 0))).toBe('current');
    expect(assessComponent(v(4, 5, 1), v(4, 6, 0))).toBe('upgrade-candidate');
    // An open ">=" range stays current while the newest final satisfies it.
    expect(assessComponent(v(2, 10, 0), v(2, 12, 2), { openRange: true })).toBe('current');
    expect(assessComponent(v(2, 10, 0), v(3, 0, 0), { openRange: true })).toBe('different-line');
    // AM32 taught us this: official repo on 2.x, spec-sheet number 4.5.1 —
    // never claim an ordering across lines.
    expect(assessComponent(v(4, 5, 1), v(2, 20, 0))).toBe('different-line');
    expect(assessComponent(undefined, v(1, 0, 0))).toBe('unknown');
    expect(assessComponent(v(1, 0, 0), undefined)).toBe('unknown');
    // An RC pin may lead the newest final, even onto the next major line,
    // but a final pin on another major is still a cross-line mistake.
    expect(assessComponent(v(3, 0, 0), v(2, 12, 6), { prerelease: true })).toBe('prerelease-ahead');
    expect(assessComponent(v(4, 2, 0), v(4, 1, 0), { prerelease: true })).toBe('prerelease-ahead');
    expect(assessComponent(v(3, 0, 0), v(2, 12, 6))).toBe('different-line');
  });

  it('reports on every pinned component of the shipped manifest', () => {
    const report = buildReport(
      manifest,
      {
        rotorflight: { major: 4, minor: 6, patch: 0 },
        'lua-suite': { major: 2, minor: 3, patch: 0 },
        edgetx: { major: 2, minor: 12, patch: 2 },
        elrs: { major: 4, minor: 1, patch: 0 },
        am32: { major: 2, minor: 22, patch: 0 },
      },
      '2026-08-04',
    );
    expect(report).toContain('| rf-2.2-stable | rotorflight');
    // Current deliberately holds AM32 at 2.20 while 2.22 is out upstream.
    expect(report).toContain('⚠ newer final upstream'); // am32 2.20 → 2.22
    expect(report).toContain('| rf-2.3 |');
    expect(report).toContain('◆ release candidate ahead of final'); // EdgeTX 3.0.0-rc1, ELRS 4.2.0-RC1
    // The shipped manifest must carry NO cross-line pin. It used to: `am32`
    // was pinned to Rotorflight's 4.5.1 while AM32 ships 2.x, and `elrs` sat
    // on 3.5.x after ExpressLRS moved to 4.x. Both were caught on hardware.
    // The cross-line LOGIC is covered above against `assessComponent`; this
    // asserts the shipped data is clean, which is the state worth defending.
    expect(report).not.toContain('ℹ different version line');
  });
});
