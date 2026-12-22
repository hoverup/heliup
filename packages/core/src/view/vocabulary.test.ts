// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { firmwareImageFingerprint } from '../fingerprint/index.js';
import type { JournalEntry } from '../journal/index.js';
import {
  deviceLabel,
  facetLabel,
  firmwareFamilyLabel,
  formatVersionWithHash,
  journalEventDescription,
  normalizeDisplayVersion,
} from './vocabulary.js';

describe('deviceLabel', () => {
  it('maps canonical device ids and numbered ESCs to human labels', () => {
    expect(deviceLabel('fc')).toBe('Flight Controller');
    expect(deviceLabel('esc')).toBe('ESCs');
    expect(deviceLabel('esc-0')).toBe('ESC 0');
    expect(deviceLabel('esc-1')).toBe('ESC 1');
    expect(deviceLabel('esc-12')).toBe('ESC 12');
    expect(deviceLabel('rx')).toBe('ELRS Receiver');
    expect(deviceLabel('fw')).toBe('Transmitter Firmware');
    expect(deviceLabel('sd')).toBe('SD Card');
    expect(deviceLabel('rf')).toBe('Internal RF Module');
    expect(deviceLabel('custom-id')).toBe('custom-id');
  });
});

describe('facetLabel', () => {
  it('maps every journal facet to its label', () => {
    expect(facetLabel('firmware')).toBe('Firmware');
    expect(facetLabel('settings')).toBe('Settings');
    expect(facetLabel('packages')).toBe('Packages');
    expect(facetLabel('user-data')).toBe('User Data');
  });
});

describe('firmwareFamilyLabel', () => {
  it('maps device ids to firmware families', () => {
    expect(firmwareFamilyLabel('fc')).toBe('Rotorflight');
    expect(firmwareFamilyLabel('esc')).toBe('AM32');
    expect(firmwareFamilyLabel('esc-0')).toBe('AM32');
    expect(firmwareFamilyLabel('esc-1')).toBe('AM32');
    expect(firmwareFamilyLabel('rx')).toBe('ExpressLRS');
    expect(firmwareFamilyLabel('rf')).toBe('ExpressLRS');
    expect(firmwareFamilyLabel('fw')).toBe('EdgeTX');
    expect(firmwareFamilyLabel('sd')).toBe('Rotorflight Lua');
  });
});

describe('journalEventDescription', () => {
  const base: JournalEntry = {
    id: 'j-1',
    device: 'fc',
    facet: 'firmware',
    cause: 'write',
    when: '2026-12-21T00:00:00.000Z',
    provenance: 'test',
    fingerprint: firmwareImageFingerprint({ sha256: 'a'.repeat(64), bytes: 10 }),
    content: { kind: 'none' },
  };

  it('describes firmware events across causes and devices', () => {
    expect(journalEventDescription({ ...base, device: 'fc', version: '4.6.0' })).toBe(
      'Flashed Rotorflight 4.6.0',
    );
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'capture', version: '4.6.0' })).toBe(
      'Backed up Rotorflight 4.6.0',
    );
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'import', version: '4.5.1' })).toBe(
      'Imported Rotorflight 4.5.1',
    );
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'observed', version: '4.5.0' })).toBe(
      'Detected Rotorflight 4.5.0',
    );
    expect(journalEventDescription({ ...base, device: 'esc-0', version: '2.22' })).toBe(
      'Flashed AM32 2.22, verified by read-back',
    );
    expect(
      journalEventDescription({ ...base, device: 'esc-1', cause: 'restore', version: '2.20' }),
    ).toBe('Restored AM32 2.20, verified by read-back');
    expect(
      journalEventDescription({ ...base, device: 'esc', cause: 'write', version: '2.21' }),
    ).toBe('Flashed AM32 2.21, verified by read-back');
    expect(
      journalEventDescription({ ...base, device: 'esc-0', cause: 'capture', version: '2.20' }),
    ).toBe('Backed up AM32 2.20');
    expect(journalEventDescription({ ...base, device: 'rx', version: '4.1.0' })).toBe(
      'Flashed ExpressLRS 4.1.0',
    );
    expect(journalEventDescription({ ...base, device: 'rf', version: '4.1.0' })).toBe(
      'Flashed ExpressLRS 4.1.0',
    );
    expect(journalEventDescription({ ...base, device: 'fw', version: '2.11.0' })).toBe(
      'Flashed EdgeTX 2.11.0',
    );
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'pin', version: '4.5.1' })).toBe(
      'Pinned Flight Controller to 4.5.1',
    );
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'pin' })).toBe(
      'Pinned Flight Controller',
    );
    expect(
      journalEventDescription({ ...base, device: 'fc', cause: 'template', version: '4.6.0' }),
    ).toBe('Set Flight Controller target to 4.6.0');
    expect(journalEventDescription({ ...base, device: 'fc', cause: 'template' })).toBe(
      'Set Flight Controller target',
    );
  });

  it('includes library label and short sha256 only for firmware-image entries', () => {
    const sha = '89e6476a0123456789abcdef0123456789abcdef0123456789abcdef01234567';
    const entry: JournalEntry = {
      ...base,
      version: '4.6.0',
      fingerprint: firmwareImageFingerprint({ sha256: sha, bytes: 526226 }),
    };
    expect(
      journalEventDescription(entry, { libraryLabel: 'rotorflight_4.6.0_STM32F405.hex' }),
    ).toBe('Flashed Rotorflight 4.6.0 · rotorflight_4.6.0_STM32F405.hex (89e647)');
    expect(journalEventDescription(entry)).toBe('Flashed Rotorflight 4.6.0');
    expect(
      journalEventDescription(
        {
          ...entry,
          fingerprint: { ...base.fingerprint, subject: 'esc-application' },
        },
        { libraryLabel: 'ignored.hex' },
      ),
    ).toBe('Flashed Rotorflight 4.6.0');
  });

  it('describes settings, packages, and user-data facets', () => {
    expect(
      journalEventDescription({ ...base, device: 'fc', facet: 'settings', cause: 'capture', version: '4.6.0' }),
    ).toBe('Recorded Flight Controller settings (Rotorflight 4.6.0)');
    expect(
      journalEventDescription({ ...base, device: 'esc-0', facet: 'settings', cause: 'restore' }),
    ).toBe('Restored ESC 0 settings');
    expect(
      journalEventDescription({ ...base, device: 'fc', facet: 'settings', cause: 'write', version: '4.6.0' }),
    ).toBe('Applied Flight Controller settings (Rotorflight 4.6.0)');
    expect(
      journalEventDescription({ ...base, device: 'fc', facet: 'settings', cause: 'import' }),
    ).toBe('Imported Flight Controller settings');
    expect(
      journalEventDescription({ ...base, device: 'fc', facet: 'settings', cause: 'observed', version: '4.5.1' }),
    ).toBe('Detected Flight Controller settings (Rotorflight 4.5.1)');

    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'packages', cause: 'write', version: '2.3.1' }),
    ).toBe('Installed Rotorflight Lua 2.3.1');
    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'packages', cause: 'restore', version: '2.3.0' }),
    ).toBe('Restored Rotorflight Lua 2.3.0');
    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'packages', cause: 'capture' }),
    ).toBe('Backed up Rotorflight Lua');

    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'user-data', cause: 'capture', note: 'models' }),
    ).toBe('Backed up SD Card user data (models)');
    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'user-data', cause: 'restore' }),
    ).toBe('Restored SD Card user data');
    expect(
      journalEventDescription({ ...base, device: 'sd', facet: 'user-data', cause: 'write', note: 'sounds' }),
    ).toBe('Updated SD Card user data (sounds)');
  });

  it('does not duplicate identical version/hash values like 89e6476a (89e6476a)', () => {
    expect(normalizeDisplayVersion('89e6476a (89e6476a)')).toBe('89e6476a');
    expect(normalizeDisplayVersion('89E6476A (89e6476a)')).toBe('89E6476A');
    expect(normalizeDisplayVersion('4.6.0 (89e6476a)')).toBe('4.6.0 (89e6476a)');

    expect(formatVersionWithHash('89e6476a', '89e6476a')).toBe('89e6476a');
    expect(formatVersionWithHash('89e6476a (89e6476a)', '89e6476a')).toBe('89e6476a');
    expect(formatVersionWithHash('4.6.0 (89e6476a)', '89e6476a')).toBe('4.6.0 (89e6476a)');
    expect(formatVersionWithHash('4.6.0', '89e6476a')).toBe('4.6.0 (89e6476a)');
    expect(formatVersionWithHash('4.6.0', '')).toBe('4.6.0');

    expect(
      journalEventDescription({
        ...base,
        device: 'fc',
        version: '89e6476a (89e6476a)',
      }),
    ).toBe('Flashed Rotorflight 89e6476a');

    expect(
      journalEventDescription({
        ...base,
        device: 'fc',
        version: '89e6476a',
      }),
    ).toBe('Flashed Rotorflight 89e6476a');

    expect(
      journalEventDescription({
        ...base,
        device: 'fc',
        version: '4.6.0 (89e6476a)',
      }),
    ).toBe('Flashed Rotorflight 4.6.0 (89e6476a)');

    const sha = '89e6476a0123456789abcdef0123456789abcdef0123456789abcdef01234567';
    expect(
      journalEventDescription(
        {
          ...base,
          device: 'fc',
          version: '89e6476a (89e6476a)',
          fingerprint: firmwareImageFingerprint({ sha256: sha, bytes: 526226 }),
        },
        { libraryLabel: '89e647' },
      ),
    ).toBe('Flashed Rotorflight 89e6476a · 89e647');
  });
});
