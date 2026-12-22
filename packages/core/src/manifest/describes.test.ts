// SPDX-License-Identifier: GPL-3.0-only

/**
 * Which baseline describes a state — the fix for the worst bug this project has had,
 * applied at its source rather than caught downstream.
 *
 * A snapshot's `baselineId` used to be copied from `aircraft.pinnedBaselineId`, which is
 * a mutable statement of INTENT: it changes the instant an operator picks an
 * upgrade target. So a snapshot could record "I am baseline rf-2.3" next to "I am
 * running 4.5.1", and a rollback to 4.5.1 resolved rf-2.3's 4.6.0 image.
 *
 * It also made the UI require a dance — pin one baseline, scroll away to capture a
 * snapshot, scroll back, pin another, then plan — where getting the order wrong
 * silently produced the bad record. Deriving the baseline from the versions the
 * snapshot itself recorded removes both problems at once.
 */

import { describe, expect, it } from 'vitest';
import { loadManifest } from './resolve.js';
import { baselineDescribing } from './describes.js';

const artifact = (version: string) => ({
  rotorflight: {
    targets: {
      STM32F405: {
        url: `https://example.test/rf-${version}.hex`,
        sha256: 'a'.repeat(64),
        redistributable: true,
      },
    },
  },
});

const manifest = loadManifest({
  schemaVersion: 1,
  updatedAt: '2026-08-05',
  baselines: [
    {
      id: 'rf-2.2-stable',
      channel: 'stable',
      components: { rotorflight: { compatible: '4.5.x', recommended: '4.5.1' } },
      artifacts: artifact('4.5.1'),
    },
    {
      id: 'rf-2.3',
      channel: 'stable',
      components: { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } },
      artifacts: artifact('4.6.0'),
    },
  ],
  presets: [],
});

describe('baselineDescribing', () => {
  it('names the baseline that installs what is actually running', () => {
    expect(baselineDescribing(manifest, { rotorflight: '4.5.1' })).toBe('rf-2.2-stable');
    expect(baselineDescribing(manifest, { rotorflight: '4.6.0' })).toBe('rf-2.3');
  });

  it('is not affected by what the aircraft is being moved TOWARD', () => {
    // The whole point. An operator selecting rf-2.3 in the dropdown does not
    // change what this snapshot is a snapshot OF.
    expect(baselineDescribing(manifest, { rotorflight: '4.5.1' })).toBe('rf-2.2-stable');
  });

  it('returns undefined for a version no baseline installs', () => {
    // A vendor build, or a version this manifest predates. The snapshot then
    // records no baseline and cannot be rolled back to — which is correct: heliup
    // has no image for it, so there is nothing to go back WITH.
    expect(baselineDescribing(manifest, { rotorflight: '4.4.0' })).toBeUndefined();
  });

  it('returns undefined when nothing was detected', () => {
    expect(baselineDescribing(manifest, {})).toBeUndefined();
  });

  it('REFUSES rather than guessing when two baselines install the same version', () => {
    // There is no fact of the matter about which baseline this state is, and
    // guessing would put an arbitrary baseline's artifact behind a rollback — the
    // exact failure this function exists to prevent.
    const ambiguous = loadManifest({
      schemaVersion: 1,
      updatedAt: '2026-08-05',
      baselines: [
        {
          id: 'rf-2.3',
          channel: 'stable',
          components: { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } },
          artifacts: artifact('4.6.0'),
        },
        {
          id: 'rf-2.3-preview',
          channel: 'latest',
          components: { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } },
          artifacts: artifact('4.6.0'),
        },
      ],
      presets: [],
    });
    expect(baselineDescribing(ambiguous, { rotorflight: '4.6.0' })).toBeUndefined();
  });

  it('matches on rotorflight alone, not on every component agreeing', () => {
    // Requiring every component to match would return undefined for any
    // aircraft whose ESC is a version behind — which is most of them — and a
    // snapshot with no baseline cannot be rolled back to. Rotorflight is the
    // component a snapshot exists to restore and the only one a rollback
    // resolves an artifact for.
    expect(baselineDescribing(manifest, { rotorflight: '4.5.1', am32: '2.17', elrs: '3.5.5' })).toBe(
      'rf-2.2-stable',
    );
  });

  describe('a candidate that shares the Rotorflight version of a released template', () => {
    // rf-2.3 and its candidate both install 4.6.0 and differ only in AM32 and
    // the Lua suite. A plain refusal would strip the label — and so the
    // one-click rollback — from every 4.6.0 snapshot the day the candidate
    // shipped.
    const withCandidate = loadManifest({
      schemaVersion: 1,
      updatedAt: '2026-12-20',
      baselines: [
        {
          id: 'rf-2.3',
          channel: 'latest',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            'lua-suite': { compatible: '2.3.x', recommended: '2.3.0' },
            am32: { compatible: '2.x', recommended: '2.20' },
            elrs: { compatible: '4.x', recommended: '4.1.0' },
          },
          artifacts: artifact('4.6.0'),
        },
        {
          id: 'rf-2.3.1',
          channel: 'candidate',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            'lua-suite': { compatible: '2.3.x', recommended: '2.3.0.1' },
            am32: { compatible: '2.x', recommended: '2.22' },
            elrs: { compatible: '4.x', recommended: '4.1.0' },
          },
          artifacts: artifact('4.6.0'),
        },
      ],
      presets: [],
    });

    it('lets the reading on a disputed component decide', () => {
      expect(baselineDescribing(withCandidate, { rotorflight: '4.6.0', am32: '2.20' })).toBe('rf-2.3');
      expect(baselineDescribing(withCandidate, { rotorflight: '4.6.0', am32: '2.22' })).toBe('rf-2.3.1');
    });

    it('ignores components both agree on, and readings that match neither', () => {
      // elrs is not disputed; a factory 2.16 ESC eliminates nobody.
      expect(baselineDescribing(withCandidate, { rotorflight: '4.6.0', elrs: '4.1.0' })).toBe('rf-2.3');
      expect(baselineDescribing(withCandidate, { rotorflight: '4.6.0', am32: '2.16' })).toBe('rf-2.3');
    });

    it('presumes the released template, never the candidate, when nothing settles it', () => {
      expect(baselineDescribing(withCandidate, { rotorflight: '4.6.0' })).toBe('rf-2.3');
    });

    it('still refuses two RELEASED templates that nothing tells apart', () => {
      const twoReleased = loadManifest({
        schemaVersion: 1,
        updatedAt: '2026-12-20',
        baselines: [
          { ...withCandidate.baselines[0]!.def },
          { ...withCandidate.baselines[1]!.def, channel: 'latest' },
        ],
        presets: [],
      });
      expect(baselineDescribing(twoReleased, { rotorflight: '4.6.0' })).toBeUndefined();
      expect(baselineDescribing(twoReleased, { rotorflight: '4.6.0', am32: '2.22' })).toBe('rf-2.3.1');
    });
  });
});
