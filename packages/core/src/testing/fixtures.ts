// SPDX-License-Identifier: GPL-3.0-only

/**
 * Fictional manifest data for tests. Version numbers and hashes are made up;
 * the shipped seed manifest lives in packages/manifest/data.
 */

export const FIXTURE_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);

export const FIXTURE_MANIFEST = {
  schemaVersion: 1,
  updatedAt: '2026-01-01',
  baselines: [
    {
      id: 'rf-2.2-stable',
      channel: 'stable',
      components: {
        rotorflight: '2.2.1',
        'lua-suite': { compatible: '2.2.x', recommended: '2.2.1' },
        edgetx: '>=2.10',
        elrs: { compatible: '3.5.x', recommended: '3.5.5' },
        am32: '4.5.1',
      },
      artifacts: {
        rotorflight: {
          targets: {
            GOOSKY_S2: {
              url: 'https://example.test/rotorflight-2.2.1-goosky-s2.hex',
              sha256: FIXTURE_SHA,
              redistributable: true,
            },
          },
        },
      },
    },
    {
      id: 'rf-2.1-stable',
      channel: 'stable',
      components: {
        rotorflight: '2.1.2',
        'lua-suite': { compatible: '2.1.x', recommended: '2.1.2' },
        edgetx: '>=2.9',
        elrs: { compatible: '3.4.x', recommended: '3.4.3' },
        am32: '4.4.0',
      },
      artifacts: {
        rotorflight: {
          targets: {
            GOOSKY_S2: {
              url: 'https://example.test/rotorflight-2.1.2-goosky-s2.hex',
              sha256: OTHER_SHA,
              redistributable: true,
            },
          },
        },
      },
    },
    {
      id: 'rf-2.3-preview',
      channel: 'latest',
      components: {
        rotorflight: { compatible: '2.3.x', recommended: '2.3.0-RC2' },
        'lua-suite': { compatible: '2.3.x', recommended: '2.3.0-RC2' },
        edgetx: '>=2.10',
        elrs: { compatible: '3.5.x', recommended: '3.5.5' },
      },
    },
  ],
  presets: [
    {
      id: 'goosky-s2-ultra-official',
      appliesTo: 'rf-2.2-stable',
      description: 'Official Goosky S2 Ultra tune. RPM governor profiles 4400/5100/5500.',
    },
  ],
};
