// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { loadManifest, planUpgrade, type DeviceNode } from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json' with { type: 'json' };
import { planRecords, renderPlan } from './plan.js';
import { renderTree, treeRecords } from './tree.js';
import { pairs, transition, wrap } from './text.js';

describe('text helpers', () => {
  it('lines a label column up without a table library', () => {
    expect(pairs([['a', '1'], ['long', '2']])).toEqual(['a     1', 'long  2']);
  });

  it('wraps prose so a refusal stays readable in 80 columns', () => {
    const lines = wrap('one two three four five six', 11);
    expect(lines.every((line) => line.length <= 11)).toBe(true);
    expect(lines.join(' ')).toBe('one two three four five six');
  });

  it('shows a transition only when there is one', () => {
    expect(transition('4.5.1', '4.6.0')).toBe('4.5.1 -> 4.6.0');
    expect(transition('2.20', '2.20')).toBe('2.20');
    expect(transition(undefined, undefined)).toBe('not read');
  });
});

const NODE: DeviceNode = {
  id: 'fc',
  kind: 'fc',
  name: 'Flight controller',
  summary: 'RTFL 4.5.1',
  status: 'update',
  statusNote: 'target baseline wants 4.6.0',
  component: 'rotorflight',
  version: '4.5.1',
  details: [
    { label: 'board', value: 'GOOSKY_F4MINI' },
    { label: '3.3V rail', value: '3.29 V', diagnostic: true },
  ],
  children: [],
};

describe('renderTree', () => {
  it('spells the status out rather than colouring it', () => {
    const lines = renderTree(NODE).join('\n');
    // A word cannot vanish under a head torch; the red dot is the one that does.
    expect(lines).toContain('update available');
    expect(lines).toContain('target baseline wants 4.6.0');
  });

  // Hidden detail with no trace is indistinguishable from detail heliup never
  // read, which is exactly the thing the everything-page exists to make visible.
  it('hides diagnostic detail but says how much it hid', () => {
    const lines = renderTree(NODE).join('\n');
    expect(lines).toContain('GOOSKY_F4MINI');
    expect(lines).not.toContain('3.29 V');
    expect(lines).toContain('+1 more field — heliup show --all-fields');
  });

  it('--all-fields shows everything and then claims nothing is hidden', () => {
    const lines = renderTree(NODE, { everything: true }).join('\n');
    expect(lines).toContain('3.29 V');
    expect(lines).not.toContain('more field');
  });

  // Absent is a value: the key stays, `null` where a reading would be. Omitting
  // it reads as "there is nothing there"; a zero reads as a measurement.
  it('emits every key as JSON, with null for what heliup did not read', () => {
    const [record] = treeRecords({ ...NODE, version: undefined, statusNote: undefined });
    expect(record).toMatchObject({ version: null, statusNote: null, component: 'rotorflight' });
    expect(Object.keys(record!)).toContain('version');
  });

  it('flattens children with their parent recorded', () => {
    const records = treeRecords({
      ...NODE,
      id: 'aircraft',
      kind: 'aircraft',
      children: [NODE],
    });
    expect(records.map((record) => [record['id'], record['parent']])).toEqual([
      ['aircraft', null],
      ['fc', 'aircraft'],
    ]);
  });
});

describe('renderPlan', () => {
  const manifest = loadManifest(manifestJson);
  const desired = (version: string, templateId = 'rf-2.3') =>
    ({ kind: 'desired', version, templateId, appliedAt: '2026-08-01T00:00:00Z' }) as const;
  const plan = planUpgrade({
    manifest,
    aircraft: {
      id: 'a1',
      hardwareTarget: 'STM32F405',
      devices: { fc: { version: '4.5.1', intent: desired('4.6.0') } },
    },
  });

  it('prints the transition, the planner’s own reason, and the artifact pin', () => {
    const lines = renderPlan({ plan, notes: [] }).join('\n');
    expect(lines).toContain('4.5.1 -> 4.6.0');
    // An upgrade plan names no single baseline any more — it derives from
    // per-device intents, and the target line says so.
    expect(lines).toContain('per-device intents');
    // Verbatim from the planner. A bare arrow renders "does not satisfy" and
    // "works, and the baseline installs a newer one" identically.
    const flash = plan.actions.find((action) => action.kind === 'flash');
    expect(flash).toBeDefined();
    expect(lines).toContain(flash!.reason.split(' ').slice(0, 3).join(' '));
  });

  it('NAMES a step that goes backwards — in a terminal the word is the only channel', () => {
    // The bench aircraft: 4.6.0 fitted, pinned to a baseline that installs
    // 4.5.1. `4.6.0 -> 4.5.1` is a transition and says nothing about direction,
    // and there is no dot, no colour and no tint out here to say it instead.
    const backwards = planUpgrade({
      manifest,
      aircraft: {
        id: 'a1',
        hardwareTarget: 'STM32F405',
        devices: { fc: { version: '4.6.0', intent: desired('4.5.1', 'rf-2.2-stable') } },
      },
    });
    const lines = renderPlan({ plan: backwards, notes: [] }).join('\n');
    expect(lines).toContain('GOES BACKWARDS');
    // ...and an ordinary upgrade says nothing of the kind.
    expect(renderPlan({ plan, notes: [] }).join('\n')).not.toContain('GOES BACKWARDS');
  });

  it('says when an artifact is in the cache and when it is not', () => {
    const flash = plan.actions.find((action) => action.artifact !== undefined)!;
    expect(renderPlan({ plan, notes: [], cached: new Map([[flash.id, true]]) }).join('\n')).toContain(
      'in the local cache',
    );
    expect(
      renderPlan({ plan, notes: [], cached: new Map([[flash.id, false]]) }).join('\n'),
    ).toContain('not downloaded yet');
  });

  // A step heliup has no image for cannot run, and that is worth saying before
  // somebody plans an evening around it.
  it('says plainly when a flash step has no artifact', () => {
    const orphan = planUpgrade({
      manifest,
      aircraft: {
        id: 'a1',
        hardwareTarget: 'STM32_NOT_SHIPPED',
        devices: { fc: { version: '4.5.1', intent: desired('4.6.0') } },
      },
    });
    const lines = renderPlan({ plan: orphan, notes: [] }).join('\n');
    expect(lines).toContain('none resolved — this step could not run');
    expect(lines).toContain('artifact-missing');
  });

  // The planner's findings and the job's notes stay apart: forging one as the
  // other puts words in the resolver's mouth.
  it('keeps warnings and notes in separate blocks', () => {
    const lines = renderPlan({
      plan,
      notes: [{ severity: 'info', message: 'No ESC has been read on this aircraft' }],
    }).join('\n');
    expect(lines).toContain('Notes');
    expect(lines).toContain('[info] No ESC has been read');
  });

  it('records the plan and one row per action', () => {
    const records = planRecords({ plan, notes: [] });
    expect(records[0]).toMatchObject({ type: 'plan', targetBaselineId: null });
    expect(records.slice(1).every((record) => record['type'] === 'action')).toBe(true);
    for (const record of records.slice(1)) {
      // Every key present on every action, so two runs are diffable.
      for (const key of ['current', 'target', 'escIndex', 'snapshotId', 'artifact']) {
        expect(Object.keys(record)).toContain(key);
      }
    }
  });
});
