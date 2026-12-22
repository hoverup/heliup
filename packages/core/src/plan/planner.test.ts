// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { loadManifest } from '../manifest/resolve.js';
import { escSettingsFor } from '../manifest/escSettings.js';
import { FIXTURE_MANIFEST } from '../testing/fixtures.js';
import { baselineInstalling, planRollback, planUpgrade } from './planner.js';
import { actionDirection, planGoesBackwards, versionDirection } from './direction.js';
import { planHasChanges } from './types.js';
import type { DesiredIntent, DeviceIntent, SettingsSnapshot } from '../registry/types.js';

const resolved = loadManifest(FIXTURE_MANIFEST);
const now = () => new Date(Date.UTC(2026, 0, 2));

/** A desired intent as `applyAircraftTemplate` would have materialised it. */
function desired(version: string, templateId = 'rf-2.2-stable'): DesiredIntent {
  return { kind: 'desired', version, templateId, appliedAt: '2026-01-01T00:00:00.000Z' };
}

describe('versionDirection', () => {
  it('answers `unknown` rather than `forward` for anything it cannot compare', () => {
    // The same lesson as `tryParseVersion` returning null: a comparison heliup
    // could not make must never be reported as one it did, because every
    // surface renders `forward` as an ordinary upgrade.
    expect(versionDirection('4.5.1', '4.6.0')).toBe('forward');
    expect(versionDirection('4.6.0', '4.5.1')).toBe('backward');
    expect(versionDirection('4.6.0', '4.6.0')).toBe('unknown');
    expect(versionDirection('4.6.0', undefined)).toBe('unknown');
    expect(versionDirection('GOOSKY_3S', '2.20')).toBe('unknown');
  });

  it('gives a `noop` no direction, whatever its versions say', () => {
    expect(
      actionDirection({
        id: 'esc-0',
        device: 'esc',
        component: 'am32',
        kind: 'noop',
        current: '2.20',
        target: '2.19',
        reason: 'already the intended version',
        dependsOn: [],
        requiresBackup: false,
      }),
    ).toBe('unknown');
  });
});

describe('baselineInstalling', () => {
  it('answers only with a baseline whose installTarget IS the named version', () => {
    // The `artifact-mismatch` guard as the search predicate: no baseline may
    // hand back an image for a version it does not install.
    expect(baselineInstalling(resolved, 'rotorflight', '2.2.1')?.id).toBe('rf-2.2-stable');
    expect(baselineInstalling(resolved, 'rotorflight', '2.1.2')?.id).toBe('rf-2.1-stable');
    expect(baselineInstalling(resolved, 'rotorflight', '9.9.9')).toBeUndefined();
  });

  it('uses the hint only to order the search, never to widen it', () => {
    // A stale templateId must not resolve the wrong firmware — the hint is
    // display-only history and the predicate still decides.
    expect(baselineInstalling(resolved, 'rotorflight', '2.1.2', 'rf-2.2-stable')?.id).toBe(
      'rf-2.1-stable',
    );
  });
});

describe('planUpgrade', () => {
  it('plans a full aircraft + radio upgrade from per-device intents, with passthrough dependencies', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          fc: { version: '2.1.2', intent: desired('2.2.1') },
          esc: { version: '4.4.0', intent: desired('4.5.1') },
          rx: { version: '3.4.3', intent: desired('3.5.5') },
        },
      },
      radio: {
        id: 'radio-1',
        devices: {
          // EdgeTX is a range-only component: no desired intent was
          // materialised for it, so heliup plans nothing — see the no-intent
          // noop test below.
          fw: { version: '2.9.0' },
          sd: { version: '2.1.2', intent: desired('2.2.1') },
          rf: { version: '3.4.3', intent: desired('3.5.5') },
        },
      },
    });

    const byId = new Map(plan.actions.map((a) => [a.id, a]));
    expect(byId.get('fc')).toMatchObject({
      kind: 'flash',
      current: '2.1.2',
      target: '2.2.1',
      dependsOn: [],
      requiresBackup: true,
    });
    expect(byId.get('fc')?.artifact?.url).toContain('rotorflight-2.2.1');
    expect(byId.get('esc')).toMatchObject({ kind: 'flash', target: '4.5.1', dependsOn: ['fc'] });
    expect(byId.get('rx')).toMatchObject({ kind: 'flash', target: '3.5.5', dependsOn: ['fc'] });
    expect(byId.get('fw')).toMatchObject({ kind: 'noop', current: '2.9.0' });
    expect(byId.get('sd')).toMatchObject({ kind: 'sync-files', target: '2.2.1' });
    expect(byId.get('rf')).toMatchObject({ kind: 'flash', target: '3.5.5', dependsOn: [] });

    // An upgrade plan carries no baseline id: it is derived per device from
    // (reading, intent), and no single baseline describes it.
    expect(plan.targetBaselineId).toBeUndefined();

    // Dependencies always precede dependents in plan order.
    const order = plan.actions.map((a) => a.id);
    expect(order.indexOf('fc')).toBeLessThan(order.indexOf('esc'));
    expect(order.indexOf('fc')).toBeLessThan(order.indexOf('rx'));
    expect(planHasChanges(plan)).toBe(true);
  });

  it('emits noops when devices are ON their intended versions', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        devices: {
          fc: { version: '2.2.1', intent: desired('2.2.1') },
          esc: { version: '4.5.1', intent: desired('4.5.1') },
          rx: { version: '3.5.5', intent: desired('3.5.5') },
        },
      },
    });
    expect(plan.actions.every((a) => a.kind === 'noop')).toBe(true);
    expect(planHasChanges(plan)).toBe(false);
  });

  it('offers a step for a device behind its intent, even inside a compatible range', () => {
    // The desired intent IS the install target: behind it is a step, and
    // "works with the range" is knowledge, not a verdict. This is the
    // compatible-is-not-current rule with the range taken out of the verdict
    // entirely — the reference aircraft's tolerated-but-replaceable tail ESC
    // gets a real step for the same reason every behind-intent device does.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        devices: { rx: { version: '3.5.2', intent: desired('3.5.5') } },
      },
    });
    const rx = plan.actions.find((a) => a.id === 'rx');
    expect(rx).toMatchObject({ kind: 'flash', current: '3.5.2', target: '3.5.5' });
    // Inside the template's compatible range, so the KNOWLEDGE warning stays
    // quiet: nothing here is a compatibility problem.
    expect(plan.warnings.some((w) => w.code === 'outside-compatible-range')).toBe(false);
  });

  it('DOES plan a step for a device ahead of its intent — and says it goes backwards', () => {
    // heliup does not refuse it — applying an older template and moving a
    // device onto it is what templates are for, and rollback depends on
    // writing older versions — but the step has to say which way it goes,
    // because a full-chip erase that reverts an aircraft reads exactly like
    // one that advances it.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: { id: 'aircraft-1', devices: { rx: { version: '4.1.0', intent: desired('3.5.5') } } },
    });
    const step = plan.actions.find((a) => a.id === 'rx');
    expect(step?.kind).toBe('flash');
    expect(step?.target).toBe('3.5.5');
    expect(step?.reason).toContain('BACKWARDS');
    expect(actionDirection(step!)).toBe('backward');
    expect(planGoesBackwards(plan)).toBe(true);
    // 4.1.0 is outside rf-2.2-stable's `3.5.x` — the range warns, as knowledge.
    expect(plan.warnings.some((w) => w.code === 'outside-compatible-range')).toBe(true);
  });

  it('does not gate passthrough flashes on the FC when the FC is a noop', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        devices: {
          fc: { version: '2.2.1', intent: desired('2.2.1') },
          rx: { version: '3.4.3', intent: desired('3.5.5') },
        },
      },
    });
    const rx = plan.actions.find((a) => a.id === 'rx');
    expect(rx).toMatchObject({ kind: 'flash', dependsOn: [] });
  });

  it('warns when the FC artifact cannot be resolved', () => {
    const withTarget = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        hardwareTarget: 'UNKNOWN_BOARD',
        devices: { fc: { version: '2.1.2', intent: desired('2.2.1') } },
      },
    });
    expect(withTarget.warnings.some((w) => w.code === 'artifact-missing')).toBe(true);

    const withoutTarget = planUpgrade({
      manifest: resolved,
      now,
      aircraft: { id: 'a', devices: { fc: { version: '2.1.2', intent: desired('2.2.1') } } },
    });
    expect(withoutTarget.warnings.some((w) => w.code === 'artifact-missing')).toBe(true);

    // An intent naming a version NO shipped baseline installs resolves nothing:
    // the installs-the-named-version predicate is the artifact-mismatch guard,
    // so a wrong image cannot be handed back in its place.
    const noInstaller = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        hardwareTarget: 'GOOSKY_S2',
        devices: { fc: { version: '2.1.2', intent: desired('9.9.9') } },
      },
    });
    const warning = noInstaller.warnings.find((w) => w.code === 'artifact-missing');
    expect(warning?.message).toContain('no shipped baseline or release installs');
    expect(noInstaller.actions.find((a) => a.id === 'fc')?.artifact).toBeUndefined();
  });

  it('resolves the artifact through whichever baseline INSTALLS the intended version', () => {
    // A stale templateId on the intent is only a hint: the desire named 2.1.2,
    // so the 2.1.2 image answers, never rf-2.2-stable's.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        hardwareTarget: 'GOOSKY_S2',
        devices: { fc: { version: '2.2.1', intent: desired('2.1.2', 'rf-2.2-stable') } },
      },
    });
    expect(plan.actions.find((a) => a.id === 'fc')?.artifact?.url).toContain('2.1.2');
  });

  it('warns about undetected devices with intents instead of planning them', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        devices: {
          fc: { version: '2.2.1', intent: desired('2.2.1') },
          esc: { intent: desired('4.5.1') },
          rx: { intent: desired('3.5.5') },
        },
      },
    });
    expect(plan.actions.map((a) => a.id)).toEqual(['fc']);
    const codes = plan.warnings.map((w) => `${w.code}:${w.device}`);
    expect(codes).toContain('component-not-detected:esc');
    expect(codes).toContain('component-not-detected:elrs-rx');
  });

  it('keeps a device with a reading and NO intent in place, with a noop and a warning', () => {
    // The third intent state, audible: nobody has said anything, so heliup
    // plans nothing — and says why, because a reading with no verdict beside
    // it reads as heliup refusing to work.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        devices: { fc: { version: '2.3.0-RC2', intent: desired('2.3.0-RC2') }, esc: { version: '4.5.1' } },
      },
    });
    const esc = plan.actions.find((a) => a.id === 'esc');
    expect(esc?.kind).toBe('noop');
    expect(esc?.reason).toContain('nothing is intended');
    expect(plan.warnings.some((w) => w.code === 'no-intent')).toBe(true);
  });

  it('plans nothing at all for a device with neither reading nor intent', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: { id: 'a', devices: { fc: { version: '2.2.1', intent: desired('2.2.1') } } },
    });
    expect(plan.actions.map((a) => a.id)).toEqual(['fc']);
    expect(plan.warnings).toHaveLength(0);
  });

  it('warns when a Lua sync would break another aircraft sharing the radio', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      radio: {
        id: 'radio-1',
        devices: { sd: { version: '2.1.2', intent: desired('2.2.1') } },
        otherLinkedBaselines: [resolved.baseline('rf-2.1-stable')],
      },
    });
    const warning = plan.warnings.find((w) => w.code === 'shared-lua-conflict');
    expect(warning?.message).toContain('rf-2.1-stable');
    expect(warning?.message).toContain('2.1.x');
  });

  it('does not warn about shared Lua when the target satisfies every linked baseline', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      radio: {
        id: 'radio-1',
        devices: { sd: { version: '2.1.2', intent: desired('2.2.1') } },
        otherLinkedBaselines: [resolved.baseline('rf-2.2-stable')],
      },
    });
    expect(plan.warnings.some((w) => w.code === 'shared-lua-conflict')).toBe(false);
  });
});

describe('planUpgrade: a helicopter with more than one ESC', () => {
  /**
   * The bench aircraft. A Goosky S2 Ultra carries a main and a motorised tail,
   * both AM32. Each `esc-N` entry arrives with its own (reading, intent) pair —
   * the caller resolved `intentFor`, so a class-slot desire reaches both and a
   * per-ESC pin reaches only its own step.
   */
  const fc = { fc: { version: '2.2.1', intent: desired('2.2.1') } } as const;

  it('gives each ESC its own step, judged from its OWN version', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          // The main is current; the tail is behind the intent.
          'esc-0': { version: '4.5.1', intent: desired('4.5.1') },
          'esc-1': { version: '4.4.0', intent: desired('4.5.1') },
        },
      },
    });
    const byId = new Map(plan.actions.map((a) => [a.id, a]));
    expect(byId.get('esc-0')).toMatchObject({ device: 'esc', escIndex: 0, kind: 'noop' });
    expect(byId.get('esc-1')).toMatchObject({
      device: 'esc',
      escIndex: 1,
      kind: 'flash',
      current: '4.4.0',
      target: '4.5.1',
    });
    // And the old single step is gone: leaving it would run twice on one ESC.
    expect(byId.has('esc')).toBe(false);
  });

  it('makes EVERY ESC step depend on an FC flash, not just the first', () => {
    // A flash changes the firmware the passthrough runs through, so it is a
    // dependency of each ESC write. The old code wired the dependency through a
    // map keyed by device kind, which can hold only one esc action — with two,
    // whichever landed second would have run against the wrong firmware.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          fc: { version: '2.1.2', intent: desired('2.2.1') },
          'esc-0': { version: '4.4.0', intent: desired('4.5.1') },
          'esc-1': { version: '4.4.0', intent: desired('4.5.1') },
        },
      },
    });
    const escs = plan.actions.filter((a) => a.device === 'esc');
    expect(escs).toHaveLength(2);
    for (const action of escs) expect(action.dependsOn).toEqual(['fc']);
  });

  it('falls back to the single recorded version when no scan has run', () => {
    // A remembered detection has one `am32` number and no indexes. Inventing
    // one would put a real 4-way address on a guess, so the plan stays as it
    // was: one `esc` step, no `escIndex`.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: { ...fc, esc: { version: '4.5.1', intent: desired('4.5.1') } },
      },
    });
    const esc = plan.actions.find((a) => a.device === 'esc');
    expect(esc?.id).toBe('esc');
    expect(esc?.escIndex).toBeUndefined();
  });

  it('reports an ESC the scan could not read as not detected, per ESC', () => {
    // One unreadable ESC must not take the other out of the plan.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          'esc-0': { version: '4.4.0', intent: desired('4.5.1') },
          'esc-1': { intent: desired('4.5.1') },
        },
      },
    });
    expect(plan.actions.filter((a) => a.device === 'esc').map((a) => a.id)).toEqual(['esc-0']);
    expect(plan.warnings.some((w) => w.code === 'component-not-detected')).toBe(true);
  });
});

describe('a factory ESC build (stock Goosky S2)', () => {
  // The fixture's newest baseline publishes ONE AM32 image, keyed by the
  // firmware name upstream releases it under.
  const withAm32 = loadManifest({
    ...FIXTURE_MANIFEST,
    baselines: FIXTURE_MANIFEST.baselines.map((baseline) =>
      baseline.id === 'rf-2.2-stable'
        ? {
            ...baseline,
            artifacts: {
              ...baseline.artifacts,
              am32: {
                targets: {
                  GOOSKY_3S_F421: {
                    url: 'https://example.test/AM32_GOOSKY_3S_F421_4.5.1.hex',
                    sha256: 'a'.repeat(64),
                    redistributable: true,
                  },
                },
              },
            },
          }
        : baseline,
    ),
  });
  const fc = { fc: { version: '2.2.1', intent: desired('2.2.1') } };

  function planFor(devices: Record<string, { version: string; firmwareName?: string }>) {
    return planUpgrade({
      manifest: withAm32,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          ...Object.fromEntries(
            Object.entries(devices).map(([id, reading]) => [
              id,
              { ...reading, intent: desired('4.5.1') },
            ]),
          ),
        },
      },
    });
  }

  it('plans NOTHING for a build no template publishes, and says why', () => {
    const plan = planFor({
      'esc-0': { version: '4.4.0', firmwareName: 'GSK_3S_F421' },
      'esc-1': { version: '4.4.0', firmwareName: 'GSK_3S_F421' },
    });
    const escs = plan.actions.filter((a) => a.device === 'esc');
    expect(escs.map((a) => [a.id, a.kind])).toEqual([
      ['esc-0', 'noop'],
      ['esc-1', 'noop'],
    ]);
    expect(escs[0]?.reason).toContain('factory build with no upstream image');
    expect(planHasChanges(plan)).toBe(false);
    expect(plan.warnings.filter((w) => w.code === 'no-upstream-image')).toHaveLength(2);
  });

  it('covers the remembered collective record too — no pin needed', () => {
    const plan = planFor({ esc: { version: '4.4.0', firmwareName: 'GSK_3S_F421' } });
    expect(plan.actions.find((a) => a.id === 'esc')?.kind).toBe('noop');
  });

  it('still plans the flash for a build upstream DOES publish', () => {
    const plan = planFor({ 'esc-0': { version: '4.4.0', firmwareName: 'GOOSKY_3S_F421' } });
    expect(plan.actions.find((a) => a.id === 'esc-0')).toMatchObject({
      kind: 'flash',
      target: '4.5.1',
    });
    expect(plan.warnings.some((w) => w.code === 'no-upstream-image')).toBe(false);
  });

  it('judges nothing when the manifest publishes no AM32 image at all — it knows no catalogue', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          'esc-0': { version: '4.4.0', firmwareName: 'GSK_3S_F421', intent: desired('4.5.1') },
        },
      },
    });
    expect(plan.actions.find((a) => a.id === 'esc-0')?.kind).toBe('flash');
    expect(plan.warnings.some((w) => w.code === 'no-upstream-image')).toBe(false);
  });

  it('still plans the flash when the name was never read — absence is not evidence', () => {
    const plan = planFor({ 'esc-0': { version: '4.4.0' } });
    expect(plan.actions.find((a) => a.id === 'esc-0')?.kind).toBe('flash');
  });
});

describe('planRollback', () => {
  const snapshot: SettingsSnapshot = {
    id: 'snapshot-1',
    takenAt: '2026-01-01T00:00:00.000Z',
    baselineId: 'rf-2.1-stable',
    versions: { rotorflight: '2.1.2', elrs: '3.4.3', am32: '4.4.0' },
    settingsDump: 'diff all\nset gov_headspeed = 4400',
  };

  it('plans reflash of drifted components plus settings restore, as a unit', () => {
    const plan = planRollback({
      snapshot,
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: { fc: { version: '2.2.1' }, esc: { version: '4.5.1' }, rx: { version: '3.5.5' } },
      },
    });
    expect(plan.targetBaselineId).toBe('rf-2.1-stable');
    const byId = new Map(plan.actions.map((a) => [a.id, a]));
    expect(byId.get('fc')).toMatchObject({ kind: 'flash', current: '2.2.1', target: '2.1.2' });
    expect(byId.get('fc')?.artifact?.url).toContain('2.1.2');
    expect(byId.get('esc')).toMatchObject({ kind: 'flash', target: '4.4.0', dependsOn: ['fc'] });
    expect(byId.get('rx')).toMatchObject({ kind: 'flash', target: '3.4.3', dependsOn: ['fc'] });
    expect(byId.get('fc-settings')).toMatchObject({
      kind: 'restore-settings',
      snapshotId: 'snapshot-1',
      dependsOn: ['fc'],
      requiresBackup: true,
    });
  });

  it('skips components already at the snapshot version', () => {
    const plan = planRollback({
      snapshot,
      manifest: resolved,
      now,
      aircraft: {
        id: 'a',
        devices: { fc: { version: '2.1.2' }, esc: { version: '4.4.0' }, rx: { version: '3.5.5' } },
      },
    });
    const byId = new Map(plan.actions.map((a) => [a.id, a]));
    expect(byId.get('fc')?.kind).toBe('noop');
    expect(byId.get('esc')?.kind).toBe('noop');
    expect(byId.get('rx')).toMatchObject({ kind: 'flash', dependsOn: [] });
    expect(byId.get('fc-settings')).toMatchObject({ kind: 'restore-settings', dependsOn: [] });
  });
});

describe('planUpgrade: a device the operator has PINNED', () => {
  const fc = { fc: { version: '2.2.1', intent: desired('2.2.1') } } as const;
  const pinned = (version: string, displaced?: DesiredIntent) =>
    ({
      kind: 'pinned',
      version,
      pinnedAt: '2026-01-01T00:00:00.000Z',
      ...(displaced !== undefined ? { displaced } : {}),
    }) as const;

  it('turns the pinned device’s step into a noop nothing can stage', () => {
    // *"pin tail if the new firmware has issue"*. A pin moves that device's
    // source of truth from upstream to the device, so heliup stops resolving a
    // version for it — a `noop`, which no row offers to stage and no run writes.
    // PER DEVICE: the main keeps its own step, which is the entire reason the
    // key is `esc-1` and not `am32`.
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          'esc-0': { version: '4.4.0', intent: desired('4.5.1') },
          'esc-1': { version: '4.4.0', intent: pinned('4.4.0', desired('4.5.1')) },
        },
      },
    });
    const byId = new Map(plan.actions.map((a) => [a.id, a]));
    expect(byId.get('esc-0')).toMatchObject({ kind: 'flash', target: '4.5.1' });
    expect(byId.get('esc-1')).toMatchObject({ kind: 'noop', current: '4.4.0', target: '4.4.0' });
    expect(byId.get('esc-1')?.reason).toContain('pinned to 4.4.0 by you');
  });

  it('treats a pin whose device reads something else as a durable target override', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          ...fc,
          'esc-1': { version: '4.4.0', intent: pinned('4.3.0', desired('4.5.1')) },
        },
      },
    });
    expect(plan.actions.find((a) => a.id === 'esc-1')).toMatchObject({
      kind: 'flash',
      current: '4.4.0',
      target: '4.3.0',
    });
    expect(plan.warnings.some((w) => w.code === 'pin-superseded')).toBe(false);
  });

  it('keeps a pin with no displaced desire active as a target override', () => {
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        devices: { 'esc-1': { version: '4.4.0', intent: pinned('4.3.0') } },
      },
    });
    expect(plan.actions.find((a) => a.id === 'esc-1')).toMatchObject({
      kind: 'flash',
      current: '4.4.0',
      target: '4.3.0',
    });
    expect(plan.warnings.some((w) => w.code === 'pin-superseded')).toBe(false);
    expect(plan.warnings.some((w) => w.code === 'no-intent')).toBe(false);
  });
});

describe('planUpgrade: durable per-device target override lifecycle', () => {
  const esc220Sha = 'c'.repeat(64);
  const esc222Sha = 'd'.repeat(64);
  const rf460Sha = 'e'.repeat(64);
  const localHexSha = 'f'.repeat(64);

  const lifecycleManifest = loadManifest({
    schemaVersion: 1,
    updatedAt: '2026-12-01',
    baselines: [
      {
        id: 'rf-2.3.1',
        channel: 'latest',
        components: {
          rotorflight: '4.6.0',
          'lua-suite': { compatible: '4.6.x', recommended: '4.6.0' },
          edgetx: '>=2.10',
          elrs: { compatible: '3.5.x', recommended: '3.5.5' },
          am32: { compatible: '2.x', recommended: '2.22' },
        },
        artifacts: {
          rotorflight: {
            targets: {
              STM32F405: {
                url: 'https://example.test/rotorflight_4.6.0_STM32F405.hex',
                sha256: rf460Sha,
                redistributable: true,
              },
            },
          },
          am32: {
            targets: {
              GOOSKY_3S_F421: {
                url: 'https://example.test/AM32_GOOSKY_3S_F421_2.22.hex',
                sha256: esc222Sha,
                redistributable: true,
              },
            },
          },
        },
      },
      {
        id: 'rf-2.2-stable',
        channel: 'stable',
        components: {
          rotorflight: '4.5.1',
          'lua-suite': { compatible: '4.5.x', recommended: '4.5.1' },
          edgetx: '>=2.10',
          elrs: { compatible: '3.5.x', recommended: '3.5.5' },
          am32: { compatible: '2.x', recommended: '2.20' },
        },
        artifacts: {
          am32: {
            targets: {
              GOOSKY_3S_F421: {
                url: 'https://example.test/AM32_GOOSKY_3S_F421_2.20.hex',
                sha256: esc220Sha,
                redistributable: true,
              },
            },
          },
        },
      },
    ],
    presets: [],
  });

  const libEntry = {
    id: 'lib-rf-460',
    deviceClass: { component: 'rotorflight' as const, targetKey: 'STM32F405' },
    sha256: localHexSha,
    bytes: 526226,
    label: 'rotorflight_4.6.0_STM32F405_local.hex',
    version: '4.6.0',
    provenance: { kind: 'operator-file' as const, fileName: 'local.hex' },
  };

  const pinVersion = (version: string, displaced?: DesiredIntent): DeviceIntent => ({
    kind: 'pinned',
    version,
    pinnedAt: '2026-12-01T00:00:00.000Z',
    ...(displaced !== undefined ? { displaced } : {}),
  });

  const libIntent = (displaced?: DesiredIntent): DeviceIntent => ({
    kind: 'library',
    sha256: localHexSha,
    version: '4.6.0',
    label: libEntry.label,
    pinnedAt: '2026-12-01T00:00:00.000Z',
    ...(displaced !== undefined ? { displaced } : {}),
  });

  interface LifecycleCase {
    readonly name: string;
    readonly deviceId: 'fc' | 'esc-0' | 'esc-1';
    readonly installed?: string;
    readonly firmwareName?: string;
    readonly installedSha256?: string;
    readonly intent: DeviceIntent;
    readonly expectedKind: 'flash' | 'noop' | undefined;
    readonly expectedCurrent?: string;
    readonly expectedTarget?: string;
    readonly expectedArtifactSha?: string;
    readonly expectedWarning?: string;
  }

  const cases: readonly LifecycleCase[] = [
    {
      name: '1. pick 2.20 on esc-0 (installed 2.22, template 2.22) → flash 2.22 → 2.20 with manifest 2.20 artifact',
      deviceId: 'esc-0',
      installed: '2.22',
      firmwareName: 'GOOSKY_3S_F421',
      intent: pinVersion('2.20', desired('2.22', 'rf-2.3.1')),
      expectedKind: 'flash',
      expectedCurrent: '2.22',
      expectedTarget: '2.20',
      expectedArtifactSha: esc220Sha,
    },
    {
      name: '2. after flash (installed 2.20) → noop',
      deviceId: 'esc-0',
      installed: '2.20',
      firmwareName: 'GOOSKY_3S_F421',
      intent: pinVersion('2.20', desired('2.22', 'rf-2.3.1')),
      expectedKind: 'noop',
      expectedCurrent: '2.20',
      expectedTarget: '2.20',
    },
    {
      name: '3. template changes (displaced updated) → still noop on 2.20',
      deviceId: 'esc-0',
      installed: '2.20',
      firmwareName: 'GOOSKY_3S_F421',
      intent: pinVersion('2.20', desired('2.23', 'rf-2.4.0')),
      expectedKind: 'noop',
      expectedCurrent: '2.20',
      expectedTarget: '2.20',
    },
    {
      name: '4. unpin (displaced restored to desired 2.22) → flash 2.20 → 2.22',
      deviceId: 'esc-0',
      installed: '2.20',
      firmwareName: 'GOOSKY_3S_F421',
      intent: desired('2.22', 'rf-2.3.1'),
      expectedKind: 'flash',
      expectedCurrent: '2.20',
      expectedTarget: '2.22',
      expectedArtifactSha: esc222Sha,
    },
    {
      name: '5. pick 2.22 on esc-0 (installed 2.22, template 2.20) → noop (holds at 2.22)',
      deviceId: 'esc-0',
      installed: '2.22',
      firmwareName: 'GOOSKY_3S_F421',
      intent: pinVersion('2.22', desired('2.20', 'rf-2.2-stable')),
      expectedKind: 'noop',
      expectedCurrent: '2.22',
      expectedTarget: '2.22',
    },
    {
      name: '6. pick local .hex (library) on fc (installed official 4.6.0) → flash with library artifact',
      deviceId: 'fc',
      installed: '4.6.0',
      installedSha256: rf460Sha,
      intent: libIntent(desired('4.6.0', 'rf-2.3.1')),
      expectedKind: 'flash',
      expectedCurrent: '4.6.0',
      expectedTarget: `4.6.0 (${localHexSha.slice(0, 8)})`,
      expectedArtifactSha: localHexSha,
    },
    {
      name: '7. after local .hex flash (installedSha256 matches) → noop',
      deviceId: 'fc',
      installed: '4.6.0',
      installedSha256: localHexSha,
      intent: libIntent(desired('4.6.0', 'rf-2.3.1')),
      expectedKind: 'noop',
      expectedCurrent: '4.6.0',
      expectedTarget: `4.6.0 (${localHexSha.slice(0, 8)})`,
    },
    {
      name: '8. unpin local .hex back to official 4.6.0 → flash 4.6.0 (sha) → 4.6.0',
      deviceId: 'fc',
      installed: '4.6.0',
      installedSha256: localHexSha,
      intent: desired('4.6.0', 'rf-2.3.1'),
      expectedKind: 'flash',
      expectedCurrent: `4.6.0 (${localHexSha.slice(0, 6)})`,
      expectedTarget: '4.6.0',
      expectedArtifactSha: rf460Sha,
    },
    {
      name: '9. swap esc-1 (pinned 2.20) with spare on 2.19 → flash 2.19 → 2.20',
      deviceId: 'esc-1',
      installed: '2.19',
      firmwareName: 'GOOSKY_3S_F421',
      intent: pinVersion('2.20', desired('2.22', 'rf-2.3.1')),
      expectedKind: 'flash',
      expectedCurrent: '2.19',
      expectedTarget: '2.20',
      expectedArtifactSha: esc220Sha,
    },
    {
      name: '10. pin an unscanned device (installed undefined) → undefined + component-not-detected warning',
      deviceId: 'esc-0',
      intent: pinVersion('2.20', desired('2.22', 'rf-2.3.1')),
      expectedKind: undefined,
      expectedWarning: 'component-not-detected',
    },
  ];

  it.each(cases)('$name', (tc) => {
    const plan = planUpgrade({
      manifest: lifecycleManifest,
      library: [libEntry],
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          [tc.deviceId]: {
            ...(tc.installed !== undefined ? { version: tc.installed } : {}),
            ...(tc.firmwareName !== undefined ? { firmwareName: tc.firmwareName } : {}),
            ...(tc.installedSha256 !== undefined ? { installedSha256: tc.installedSha256 } : {}),
            intent: tc.intent,
          },
        },
      },
    });
    expect(plan.warnings.some((w) => w.code === 'pin-superseded')).toBe(false);
    const action = plan.actions.find((a) => a.id === tc.deviceId);
    if (tc.expectedKind === undefined) {
      expect(action).toBeUndefined();
      expect(plan.warnings.some((w) => w.code === tc.expectedWarning)).toBe(true);
      return;
    }
    expect(action?.kind).toBe(tc.expectedKind);
    expect(action?.current).toBe(tc.expectedCurrent);
    expect(action?.target).toBe(tc.expectedTarget);
    if (tc.expectedArtifactSha !== undefined) {
      expect(action?.artifact?.sha256).toBe(tc.expectedArtifactSha);
    }
  });
});

describe('planUpgrade: a device with a LIBRARY intent', () => {
  const libEntry = {
    id: 'entry-1',
    deviceClass: { component: 'rotorflight' as const, targetKey: 'STM32F405' },
    sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    bytes: 526226,
    label: 'rotorflight_4.6.0_STM32F405_patched.hex',
    version: '4.6.0',
    provenance: { kind: 'operator-file' as const, fileName: 'patched.hex' },
  };
  const libraryIntent = {
    kind: 'library' as const,
    sha256: libEntry.sha256,
    version: libEntry.version,
    label: libEntry.label,
    pinnedAt: '2026-01-01T00:00:00.000Z',
    note: 'RF-1/RF-2 patches',
  };

  it('always plans a flash action for a library intent even when version matches', () => {
    // sha256 is the identity and cannot be read off the device, so heliup always plans the flash
    const plan = planUpgrade({
      manifest: resolved,
      library: [libEntry],
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: { version: '4.6.0', intent: libraryIntent },
        },
      },
    });
    const fc = plan.actions.find((a) => a.id === 'fc');
    expect(fc).toMatchObject({
      kind: 'flash',
      current: '4.6.0',
      target: '4.6.0 (abcdef12)',
      artifact: {
        sha256: libEntry.sha256,
        sizeBytes: 526226,
        redistributable: false,
      },
    });
    expect(fc?.reason).toContain('library build rotorflight_4.6.0_STM32F405_patched.hex (abcdef12)');
  });

  it('plans noop when installedSha256 matches the library intent, and flash when absent or different', () => {
    const matched = planUpgrade({
      manifest: resolved,
      library: [libEntry],
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: {
            version: '4.6.0',
            intent: libraryIntent,
            installedSha256: libEntry.sha256.toUpperCase(),
          },
        },
      },
    });
    const matchedFc = matched.actions.find((a) => a.id === 'fc');
    expect(matchedFc).toMatchObject({
      kind: 'noop',
      current: '4.6.0',
      target: '4.6.0 (abcdef12)',
      requiresBackup: false,
    });
    expect(matchedFc?.reason).toContain('is already installed');
    expect(planHasChanges(matched)).toBe(false);

    const different = planUpgrade({
      manifest: resolved,
      library: [libEntry],
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: {
            version: '4.6.0',
            intent: libraryIntent,
            installedSha256: '0'.repeat(64),
          },
        },
      },
    });
    expect(different.actions.find((a) => a.id === 'fc')?.kind).toBe('flash');
    expect(planHasChanges(different)).toBe(true);
  });

  it('warns artifact-missing when the library entry is not found', () => {
    const plan = planUpgrade({
      manifest: resolved,
      library: [], // empty library
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: { version: '4.6.0', intent: libraryIntent },
        },
      },
    });
    const warning = plan.warnings.find((w) => w.code === 'artifact-missing');
    expect(warning?.message).toContain('abcdef12');
  });

  it('plans a cross-version flash for a library intent with no pin-superseded warning', () => {
    const entry470 = {
      ...libEntry,
      version: '4.7.0',
      label: 'rotorflight_4.7.0_STM32F405_local.hex',
    };
    const plan = planUpgrade({
      manifest: resolved,
      library: [entry470],
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: {
            version: '4.6.0',
            intent: {
              ...libraryIntent,
              version: '4.7.0',
              label: entry470.label,
              displaced: desired('4.6.0'),
            },
          },
        },
      },
    });
    expect(plan.warnings.some((w) => w.code === 'pin-superseded')).toBe(false);
    const fc = plan.actions.find((a) => a.id === 'fc');
    expect(fc).toMatchObject({
      kind: 'flash',
      current: '4.6.0',
      target: '4.7.0 (abcdef12)',
      artifact: {
        sha256: entry470.sha256,
        sizeBytes: 526226,
        redistributable: false,
      },
    });
  });

  it('plans a flash when unpinned from a local build that reports the same version as the official target', () => {
    const official = resolved.baseline('rf-2.2-stable').artifactFor('rotorflight', 'GOOSKY_S2')!;
    const localSha = '89e6476a00000000000000000000000000000000000000000000000000000000';
    const plan = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          fc: {
            version: '2.2.1',
            installedSha256: localSha,
            intent: desired('2.2.1'),
          },
        },
      },
    });
    const fc = plan.actions.find((a) => a.id === 'fc');
    expect(fc).toMatchObject({
      kind: 'flash',
      current: '2.2.1 (89e647)',
      target: '2.2.1',
      artifact: { sha256: official.sha256 },
    });

    // When installedSha256 matches the official artifact, it stays noop.
    const matched = planUpgrade({
      manifest: resolved,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'GOOSKY_S2',
        devices: {
          fc: {
            version: '2.2.1',
            installedSha256: official.sha256,
            intent: desired('2.2.1'),
          },
        },
      },
    });
    expect(matched.actions.find((a) => a.id === 'fc')?.kind).toBe('noop');
  });

  it('resolves pinned vertical release artifacts for FC and ESC without missing-artifact warnings', () => {
    const fc451Sha = '1'.repeat(64);
    const esc221Sha = '2'.repeat(64);
    const esc219Sha = '3'.repeat(64);
    const boardSha = '4'.repeat(64);
    const withReleases = loadManifest({
      schemaVersion: 1,
      baselines: [
        {
          id: 'rf-2.3',
          channel: 'latest',
          components: {
            rotorflight: { compatible: '4.6.x', recommended: '4.6.0' },
            am32: { compatible: '2.x', recommended: '2.22' },
          },
        },
      ],
      releases: {
        rotorflight: {
          '4.5.1': {
            targets: {
              STM32F405: {
                sha256: fc451Sha,
                redistributable: true,
                url: 'https://example.com/rotorflight_4.5.1_STM32F405.hex',
              },
            },
            boardConfigs: {
              'GSKY-GOOSKY_F4MINI': {
                sha256: boardSha,
                redistributable: true,
                url: 'https://example.com/GSKY-GOOSKY_F4MINI.config',
              },
            },
          },
        },
        am32: {
          '2.21': {
            targets: {
              GOOSKY_3S_F421: {
                sha256: esc221Sha,
                redistributable: true,
                url: 'https://example.com/AM32_GOOSKY_3S_F421_2.21.hex',
                escSettings: [
                  {
                    escIndex: 0,
                    fields: { BRAKE_ON_ZERO_THROTTLE: 1 },
                    reason: 'main motor: coast at zero throttle.',
                  },
                ],
              },
            },
          },
          '2.19': {
            targets: {
              GOOSKY_3S_F421: {
                sha256: esc219Sha,
                redistributable: true,
                url: 'https://example.com/AM32_GOOSKY_3S_F421_2.19.hex',
              },
            },
          },
        },
      },
      presets: [],
    });

    const plan = planUpgrade({
      manifest: withReleases,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: {
            version: '4.6.0',
            intent: { kind: 'pinned', version: '4.5.1', pinnedAt: '2026-12-21T00:00:00.000Z' },
          },
          'esc-0': {
            version: '2.22',
            firmwareName: 'GOOSKY_3S_F421',
            intent: { kind: 'pinned', version: '2.21', pinnedAt: '2026-12-21T00:00:00.000Z' },
          },
          'esc-1': {
            version: '2.22',
            firmwareName: 'GOOSKY_3S_F421',
            intent: { kind: 'pinned', version: '2.19', pinnedAt: '2026-12-21T00:00:00.000Z' },
          },
        },
      },
    });

    expect(plan.warnings.filter((w) => w.code === 'artifact-missing')).toEqual([]);
    expect(plan.actions.find((a) => a.id === 'fc')).toMatchObject({
      kind: 'flash',
      current: '4.6.0',
      target: '4.5.1',
      artifact: { sha256: fc451Sha },
    });
    expect(plan.actions.find((a) => a.id === 'esc-0')).toMatchObject({
      kind: 'flash',
      current: '2.22',
      target: '2.21',
      artifact: { sha256: esc221Sha },
    });
    expect(plan.actions.find((a) => a.id === 'esc-1')).toMatchObject({
      kind: 'flash',
      current: '2.22',
      target: '2.19',
      artifact: { sha256: esc219Sha },
    });
    expect(
      escSettingsFor(withReleases, {
        version: '2.21',
        target: 'GOOSKY_3S_F421',
        escIndex: 0,
      })?.fields,
    ).toEqual({ BRAKE_ON_ZERO_THROTTLE: 1 });
    expect(
      escSettingsFor(withReleases, {
        version: '2.19',
        target: 'GOOSKY_3S_F421',
        escIndex: 0,
      }),
    ).toBeUndefined();
    expect(withReleases.boardConfigForVersion('rotorflight', '4.5.1', 'GSKY-GOOSKY_F4MINI')?.sha256).toBe(
      boardSha,
    );

    // Round-trip: once installed, pinned vertical versions become noop.
    const roundTrip = planUpgrade({
      manifest: withReleases,
      now,
      aircraft: {
        id: 'aircraft-1',
        hardwareTarget: 'STM32F405',
        devices: {
          fc: {
            version: '4.5.1',
            installedSha256: fc451Sha,
            intent: { kind: 'pinned', version: '4.5.1', pinnedAt: '2026-12-21T00:00:00.000Z' },
          },
          'esc-0': {
            version: '2.21',
            installedSha256: esc221Sha,
            firmwareName: 'GOOSKY_3S_F421',
            intent: { kind: 'pinned', version: '2.21', pinnedAt: '2026-12-21T00:00:00.000Z' },
          },
        },
      },
    });
    expect(roundTrip.actions.find((a) => a.id === 'fc')?.kind).toBe('noop');
    expect(roundTrip.actions.find((a) => a.id === 'esc-0')?.kind).toBe('noop');
  });
});

