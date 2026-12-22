// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { artifactFileName, collectArtifacts, sourceOf, sourcesNotice } from '../scripts/vendor-artifacts.mjs';
import { isBrowserFetchable } from '@heliup/core';
import manifest from '../data/manifest.json';

describe('artifact vendoring', () => {
  it('derives file names from hash + url extension', () => {
    expect(
      artifactFileName({
        sha256: 'AB'.repeat(32),
        redistributable: true,
        url: 'https://example.com/dl/fw_GOOSKY_F4MINI.hex',
      }),
    ).toBe(`${'ab'.repeat(32)}.hex`);
  });

  it('flattens artifact entries out of a manifest', () => {
    const fixture = {
      baselines: [
        {
          id: 's1',
          artifacts: {
            rotorflight: {
              targets: {
                GOOSKY_F4MINI: { sha256: '0'.repeat(64), redistributable: true, url: 'https://x/y.hex' },
              },
            },
          },
        },
        { id: 's2' },
      ],
    };
    const entries = collectArtifacts(fixture);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ baselineId: 's1', component: 'rotorflight', target: 'GOOSKY_F4MINI' });
  });

  it('every artifact in the shipped manifest is well-formed for vendoring', () => {
    for (const { ref } of collectArtifacts(manifest)) {
      expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/i);
      if (ref.redistributable) {
        expect(ref.url).toMatch(/^https:\/\//);
        expect(artifactFileName(ref)).toContain(ref.sha256.toLowerCase());
      }
    }
  });

  it('can name the source and licence of everything it mirrors', () => {
    const mirrored = collectArtifacts(manifest)
      .map(({ ref }) => ref)
      .filter((ref) => ref.redistributable && !isBrowserFetchable(ref.url!));
    expect(mirrored.length).toBeGreaterThan(0);
    const notice = sourcesNotice(mirrored);
    for (const ref of mirrored) expect(notice).toContain(sourceOf(ref.url!).source);
  });

  it('never mirrors the unlicensed board configurations', () => {
    for (const { ref, kind } of collectArtifacts(manifest)) {
      if (kind === 'boardConfig') expect(isBrowserFetchable(ref.url!)).toBe(true);
    }
  });

  it('refuses a binary whose source it cannot name', () => {
    expect(() => sourceOf('https://example.com/firmware.hex')).toThrow(/no known source/);
  });
});
