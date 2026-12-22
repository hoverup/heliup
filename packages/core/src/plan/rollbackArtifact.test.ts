// SPDX-License-Identifier: GPL-3.0-only

/**
 * A rollback must never carry firmware that is not the version it names.
 *
 * This is the worst bug heliup has had. `ResolvedBaseline.artifactFor` answers "this
 * baseline's image for this MCU" and has NO version dimension, so a snapshot whose
 * `baselineId` and whose `versions` come from opposite sides of an upgrade resolved
 * the wrong firmware with no warning at all. The app produced exactly such a
 * snapshot: it pinned the aircraft to the UPGRADE TARGET before planning, and
 * the pre-flash snapshot was then stamped `baselineId: rf-2.3` while recording
 * `rotorflight: 4.5.1`.
 *
 * Running that plan would mass erase the flight controller, write 4.6.0, fail
 * `verify('4.5.1')`, and then SKIP the settings restore as a failed dependency
 * — leaving a wiped FC on defaults with nothing put back. On the one rung of
 * the bench protocol the owner most wants certified.
 */

import { describe, expect, it } from 'vitest';
import { loadManifest } from '../manifest/resolve.js';
import { planRollback } from './planner.js';
import type { SettingsSnapshot } from '../registry/types.js';

/** Two baselines, each installing a DIFFERENT version, each with its own image. */
const manifest = loadManifest({
  schemaVersion: 1,
  updatedAt: '2026-08-05',
  baselines: [
    {
      id: 'rf-2.2',
      channel: 'stable',
      components: { rotorflight: { compatible: '4.5.x', recommended: '4.5.1' } },
      artifacts: {
        rotorflight: {
          targets: {
            STM32F405: { url: 'https://example.test/rf-4.5.1.hex', sha256: 'a'.repeat(64), redistributable: true },
          },
        },
      },
    },
    {
      id: 'rf-2.3',
      channel: 'stable',
      components: { rotorflight: { compatible: '4.6.x', recommended: '4.6.0' } },
      artifacts: {
        rotorflight: {
          targets: {
            STM32F405: { url: 'https://example.test/rf-4.6.0.hex', sha256: 'b'.repeat(64), redistributable: true },
          },
        },
      },
    },
  ],
  presets: [],
});

const aircraft = {
  id: 'goosky-s2',
  hardwareTarget: 'STM32F405',
  devices: { fc: { version: '4.6.0' } },
};

const snapshot = (over: Partial<SettingsSnapshot> = {}): SettingsSnapshot => ({
  id: 'snap-preflash',
  takenAt: '2026-08-05T00:00:00.000Z',
  versions: { rotorflight: '4.5.1' },
  settingsDump: 'set gov_headspeed = 4400',
  ...over,
});

describe('a rollback refuses an image that is not the version it names', () => {
  it('REFUSES the baseline-from-after / version-from-before snapshot', () => {
    // The exact record the app used to produce.
    const plan = planRollback({ snapshot: snapshot({ baselineId: 'rf-2.3' }), manifest, aircraft });
    const fc = plan.actions.find((action) => action.id === 'fc');

    expect(fc?.target).toBe('4.5.1');
    // The 4.6.0 image must NOT be attached to a 4.5.1 rollback.
    expect(fc?.artifact).toBeUndefined();
    expect(plan.warnings.map((w) => w.code)).toContain('artifact-mismatch');
  });

  it('names both versions, so the operator can see which way round it is', () => {
    const plan = planRollback({ snapshot: snapshot({ baselineId: 'rf-2.3' }), manifest, aircraft });
    const said = plan.warnings.map((w) => w.message).join('\n');
    expect(said).toContain('installs rotorflight 4.6.0');
    expect(said).toContain('not the 4.5.1 this rollback is for');
  });

  it('also warns artifact-missing, so a blocker that only knows that still stops it', () => {
    // `jobBlockers` refuses on `artifact-missing`. The mismatch warning is the
    // explanation; this is the one that actually stops the job, and it must be
    // there whether or not anything has been taught the new code.
    const plan = planRollback({ snapshot: snapshot({ baselineId: 'rf-2.3' }), manifest, aircraft });
    expect(plan.warnings.map((w) => w.code)).toContain('artifact-missing');
  });

  it('allows the CORRECT pairing through, with the right image', () => {
    // The fix must not break the thing it protects.
    const plan = planRollback({ snapshot: snapshot({ baselineId: 'rf-2.2' }), manifest, aircraft });
    const fc = plan.actions.find((action) => action.id === 'fc');
    expect(fc?.target).toBe('4.5.1');
    expect(fc?.artifact?.sha256).toBe('a'.repeat(64));
    expect(plan.warnings).toEqual([]);
  });

  it('still refuses when the snapshot names no baseline at all', () => {
    const plan = planRollback({ snapshot: snapshot(), manifest, aircraft });
    const fc = plan.actions.find((action) => action.id === 'fc');
    expect(fc?.artifact).toBeUndefined();
    expect(plan.warnings.map((w) => w.code)).toContain('artifact-missing');
    // Nothing was resolved, so there is nothing to be mismatched ABOUT.
    expect(plan.warnings.map((w) => w.code)).not.toContain('artifact-mismatch');
  });

  it('says nothing when the rollback is a noop — no flash, no artifact needed', () => {
    const plan = planRollback({
      snapshot: snapshot({ baselineId: 'rf-2.3', versions: { rotorflight: '4.6.0' } }),
      manifest,
      aircraft,
    });
    expect(plan.actions.find((action) => action.id === 'fc')?.kind).toBe('noop');
    expect(plan.warnings).toEqual([]);
  });
});
