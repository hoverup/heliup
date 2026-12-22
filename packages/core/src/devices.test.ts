// SPDX-License-Identifier: GPL-3.0-only

/**
 * ONE DEVICE VOCABULARY, pinned against the builders that emit it.
 *
 * The device tree's node ids, the planner's action ids, the rail's selectors,
 * the per-device pin keys and the registry's device records all use the same id
 * set. There used to be two vocabularies — a plan step said `elrs-rx` where the
 * tree said `rx` — and `devicePinKey` existed purely to translate between two
 * of heliup's own names; deleting it is only safe while the ids the trees emit
 * and the ids everything else stores really are the same strings. So this
 * asserts against the REAL builders rather than against a copy of the table:
 * an id set that drifts from them would silently store pins and readings
 * nothing ever reads.
 */

import { describe, expect, it } from 'vitest';
import { deviceComponentOf, deviceKindOf, escIndexOf, isDeviceId } from './devices.js';
import { planUpgrade } from './plan/planner.js';
import { loadManifest } from './manifest/resolve.js';
import { buildDeviceTree } from './view/devices.js';
import { buildRadioTree } from './view/fleet.js';
import { FIXTURE_MANIFEST } from './testing/fixtures.js';

describe('the device id vocabulary', () => {
  it('is every id an AIRCRAFT tree actually emits', () => {
    const tree = buildDeviceTree({
      aircraftName: 'Goosky S2 Ultra',
      fc: { variant: 'Rotorflight', version: '4.5.1' },
      escs: [
        { index: 0, info: escInfo('2.20') },
        { index: 1, info: escInfo('2.19') },
      ],
      rx: { version: '4.1.0' },
    });
    const ids = tree.children.map((child) => child.id);
    expect(ids).toEqual(['fc', 'rx', 'esc-0', 'esc-1']);
    for (const id of ids) expect(isDeviceId(id)).toBe(true);
  });

  it('is every id a RADIO tree actually emits', () => {
    const tree = buildRadioTree({
      id: 'radio-1',
      name: 'TX16S',
      devices: {},
      createdAt: '2026-08-07T00:00:00Z',
      updatedAt: '2026-08-07T00:00:00Z',
    });
    expect(tree.children.map((child) => child.id)).toEqual(['fw', 'sd', 'rf']);
    for (const child of tree.children) expect(isDeviceId(child.id)).toBe(true);
  });

  it('is every id the PLANNER emits — the seam is dead, not translated', () => {
    const manifest = loadManifest(FIXTURE_MANIFEST);
    const desired = (version: string) =>
      ({
        kind: 'desired',
        version,
        templateId: 'rf-2.2-stable',
        appliedAt: '2026-01-01T00:00:00Z',
      }) as const;
    const plan = planUpgrade({
      manifest,
      aircraft: {
        id: 'a1',
        devices: {
          fc: { version: '0.9.0', intent: desired('2.2.1') },
          'esc-0': { version: '1.0.0', intent: desired('4.5.1') },
          'esc-1': { version: '1.0.0', intent: desired('4.5.1') },
          rx: { version: '3.0.0', intent: desired('3.5.5') },
        },
      },
      radio: {
        id: 'r1',
        devices: {
          fw: { version: '2.9.0' },
          sd: { version: '0.9.0', intent: desired('2.2.1') },
          rf: { version: '3.0.0', intent: desired('3.5.5') },
        },
      },
    });
    for (const action of plan.actions) expect(isDeviceId(action.id)).toBe(true);
    expect(plan.actions.map((action) => action.id)).toEqual([
      'fc',
      'esc-0',
      'esc-1',
      'rx',
      'fw',
      'sd',
      'rf',
    ]);
  });

  it('keeps the bare `esc` id for a remembered detection, which is the honest answer', () => {
    // A plan built from a remembered detection carries ONE `esc` step covering
    // every ESC fitted. It names no particular device, so there is nothing a
    // per-device pin can be about — and `planUpgrade` refuses to apply one
    // there rather than holding both motors back.
    expect(isDeviceId('esc')).toBe(true);
    expect(escIndexOf('esc')).toBeUndefined();
    expect(escIndexOf('esc-1')).toBe(1);
  });

  it('maps each id to its kind and component at the one boundary', () => {
    expect(deviceKindOf('fc')).toBe('fc');
    expect(deviceKindOf('esc')).toBe('esc');
    expect(deviceKindOf('esc-1')).toBe('esc');
    expect(deviceKindOf('rx')).toBe('elrs-rx');
    expect(deviceKindOf('fw')).toBe('radio');
    expect(deviceKindOf('sd')).toBe('radio-sd');
    expect(deviceKindOf('rf')).toBe('elrs-tx');
    expect(deviceComponentOf('esc-1')).toBe('am32');
    expect(deviceComponentOf('rx')).toBe('elrs');
    expect(deviceComponentOf('sd')).toBe('lua-suite');
  });
});

function escInfo(version: string) {
  return {
    version,
    name: 'GOOSKY_3S_F421',
    signature: 0x3506,
    eepromLayout: 2,
    bootloaderRevision: 10,
    bootloaderMarker: true,
  };
}
