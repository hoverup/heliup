// SPDX-License-Identifier: GPL-3.0-only

/**
 * The ESC's pinned build, and the two ways heliup must decline to name one.
 *
 * `artifactFor` has NO version dimension — it answers "this baseline's image
 * for this target" — so a baseline that carries an artifact but pins no version
 * (or pins a version but carries no artifact for THIS ESC) is a baseline heliup
 * cannot make a checkable claim about. On an ESC the wrong build is a solder
 * station: there is no passthrough recovery for one whose application will not
 * run, so declining is the only safe answer.
 */

import { describe, expect, it } from 'vitest';
import { loadManifest } from './resolve.js';
import { pinnedAm32For } from './pinned.js';

const artifacts = {
  am32: {
    targets: {
      GOOSKY_3S_F421: {
        url: 'https://example.test/AM32_GOOSKY_3S_F421_2.20.hex',
        sha256: 'a'.repeat(64),
        redistributable: true,
      },
    },
  },
};

/** Every baseline must carry one; nothing here is about it. */
const rotorflight = { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } };

const manifest = loadManifest({
  schemaVersion: 1,
  updatedAt: '2026-08-06',
  baselines: [
    {
      id: 'pinned',
      channel: 'stable',
      components: { ...rotorflight, am32: { compatible: '2.x', recommended: '2.20' } },
      artifacts,
    },
    // An artifact with nothing saying which version it installs.
    { id: 'no-version', channel: 'stable', components: { ...rotorflight }, artifacts },
    // A version with no artifact behind it.
    {
      id: 'no-artifact',
      channel: 'stable',
      components: { ...rotorflight, am32: { compatible: '2.x', recommended: '2.20' } },
    },
  ],
  presets: [],
});

const baseline = (id: string) => manifest.baseline(id);

describe('pinnedAm32For', () => {
  it('resolves the build this ESC name pins, with the version it installs', () => {
    expect(pinnedAm32For(baseline('pinned'), 'GOOSKY_3S_F421')).toEqual({
      version: '2.20',
      artifact: artifacts.am32.targets.GOOSKY_3S_F421,
    });
  });

  it('names nothing when the baseline holds an artifact but installs no version', () => {
    // The pair has to agree. An artifact heliup cannot name a version for is
    // one it cannot check the ESC against afterwards, and offering it would put
    // unverifiable bytes behind a button labelled with a version number.
    expect(pinnedAm32For(baseline('no-version'), 'GOOSKY_3S_F421')).toBeUndefined();
  });

  it('names nothing when the baseline installs a version it has no artifact for', () => {
    expect(pinnedAm32For(baseline('no-artifact'), 'GOOSKY_3S_F421')).toBeUndefined();
  });

  it('names nothing for an ESC whose own name the baseline does not carry', () => {
    expect(pinnedAm32For(baseline('pinned'), 'SOME_OTHER_ESC')).toBeUndefined();
  });

  it('refuses to guess when the ESC never reported a name', () => {
    // The name IS the artifact key, so without it heliup has no idea which
    // build this hardware wants.
    expect(pinnedAm32For(baseline('pinned'), undefined)).toBeUndefined();
  });

  it('names nothing when no baseline has been chosen', () => {
    expect(pinnedAm32For(undefined, 'GOOSKY_3S_F421')).toBeUndefined();
  });
});
