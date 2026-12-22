// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ManifestError, parseManifest } from './parse.js';
import { loadManifest } from './resolve.js';
import { escSettingsFor } from './escSettings.js';

const am32 = (escSettings?: unknown) => ({
  targets: {
    GOOSKY_3S_F421: {
      url: 'https://example.test/AM32_GOOSKY_3S_F421_2.22.hex',
      sha256: 'b'.repeat(64),
      redistributable: true,
      ...(escSettings !== undefined ? { escSettings } : {}),
    },
  },
});

const manifestWith = (escSettings?: unknown) => ({
  schemaVersion: 1,
  updatedAt: '2026-12-20',
  baselines: [
    {
      id: 'rf-2.3',
      channel: 'latest',
      components: {
        rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
        am32: { compatible: '2.x', recommended: '2.20' },
      },
    },
    {
      id: 'rf-2.3.1',
      channel: 'candidate',
      components: {
        rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
        am32: { compatible: '2.x', recommended: '2.22' },
      },
      artifacts: { am32: am32(escSettings) },
    },
  ],
  presets: [],
});

const COAST = [
  { escIndex: 0, fields: { BRAKE_ON_ZERO_THROTTLE: 1 }, reason: 'main rotor coasts at motor-off' },
];

describe('escSettingsFor', () => {
  const manifest = loadManifest(manifestWith(COAST));

  it('finds the settings that go with the image being written, for that motor', () => {
    expect(
      escSettingsFor(manifest, { version: '2.22', target: 'GOOSKY_3S_F421', escIndex: 0 }),
    ).toEqual(COAST[0]);
  });

  it('never borrows them for another position, name or version', () => {
    expect(escSettingsFor(manifest, { version: '2.22', target: 'GOOSKY_3S_F421', escIndex: 1 })).toBeUndefined();
    expect(escSettingsFor(manifest, { version: '2.22', target: 'GSK_3S_F421', escIndex: 0 })).toBeUndefined();
    expect(escSettingsFor(manifest, { version: '2.20', target: 'GOOSKY_3S_F421', escIndex: 0 })).toBeUndefined();
  });
});

describe('parsing escSettings', () => {
  const issues = (escSettings: unknown): string[] => {
    try {
      parseManifest(manifestWith(escSettings));
      return [];
    } catch (error) {
      return (error as ManifestError).issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
  };

  it('accepts a well-formed bundle', () => {
    expect(issues(COAST)).toEqual([]);
  });

  it('refuses a bundle with no reason, no fields, a non-byte or a repeated ESC', () => {
    expect(issues([{ escIndex: 0, fields: { BRAKE_ON_ZERO_THROTTLE: 1 } }]).join()).toMatch(/reason/);
    expect(issues([{ escIndex: 0, fields: {}, reason: 'x' }]).join()).toMatch(/at least one/);
    expect(issues([{ escIndex: 0, fields: { BRAKE_ON_ZERO_THROTTLE: 256 }, reason: 'x' }]).join()).toMatch(/byte/);
    expect(issues([{ escIndex: 0, fields: { 'brake on zero': 1 }, reason: 'x' }]).join()).toMatch(/setting name/);
    expect(issues([...COAST, ...COAST]).join()).toMatch(/twice/);
  });
});
