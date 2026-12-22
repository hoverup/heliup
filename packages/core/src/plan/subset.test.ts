// SPDX-License-Identifier: GPL-3.0-only

/**
 * Running part of a plan.
 *
 * The whole reason this exists: `applyPlan` satisfies a dependency only from a
 * status recorded in the same run, so handing it a raw subset makes any action
 * whose dependency was left out come back `skipped` — correct, and unreadable
 * to an operator who asked for the ESC and watched nothing happen.
 */

import { describe, expect, it } from 'vitest';
import { describeSubset, subsetPlan } from './subset.js';
import type { Plan, PlanAction } from './types.js';

const action = (over: Partial<PlanAction> & Pick<PlanAction, 'id' | 'device'>): PlanAction => ({
  component: 'rotorflight',
  kind: 'flash',
  reason: 'out of date',
  dependsOn: [],
  requiresBackup: true,
  ...over,
});

/** The shape planUpgrade produces when the FC is being flashed: esc/rx wait for it. */
const planWithFcFlash = (): Plan => ({
  id: 'plan-1',
  createdAt: '2026-08-05T12:00:00.000Z',
  targetBaselineId: 'rf-2.3',
  actions: [
    action({ id: 'fc', device: 'fc', target: '4.6.0' }),
    action({ id: 'esc', device: 'esc', component: 'am32', target: '2.20', dependsOn: ['fc'] }),
    action({
      id: 'rx',
      device: 'elrs-rx',
      component: 'elrs',
      target: '4.1.0',
      dependsOn: ['fc'],
    }),
  ],
  warnings: [],
});

/** The FC is already current, so nothing depends on it. */
const planWithoutFcFlash = (): Plan => ({
  id: 'plan-2',
  createdAt: '2026-08-05T12:00:00.000Z',
  targetBaselineId: 'rf-2.3',
  actions: [
    action({ id: 'fc', device: 'fc', kind: 'noop', reason: 'already 4.6.0' }),
    action({ id: 'esc', device: 'esc', component: 'am32', target: '2.20' }),
  ],
  warnings: [],
});

describe('narrowing a plan to one device', () => {
  it('runs just the ESC when nothing else has to happen first', async () => {
    const subset = subsetPlan(planWithoutFcFlash(), ['esc']);
    expect(subset.plan.actions.map((a) => a.id)).toEqual(['esc']);
    expect(subset.pulledIn).toEqual([]);
    expect(subset.excluded.map((a) => a.id)).toEqual(['fc']);
  });

  it('PULLS IN the FC when the ESC depends on it, and says so', async () => {
    // The dependency is never incidental: planUpgrade adds it only when the FC
    // is ITSELF being flashed, because that changes the firmware the
    // passthrough runs through.
    const subset = subsetPlan(planWithFcFlash(), ['esc']);
    expect(subset.plan.actions.map((a) => a.id)).toEqual(['fc', 'esc']);
    expect(subset.selected.map((a) => a.id)).toEqual(['esc']);
    expect(subset.pulledIn.map((a) => a.id)).toEqual(['fc']);
  });

  it('leads the description with what the operator did NOT ask for', async () => {
    // Somebody asks to update an ESC and gets a full-chip erase of their flight
    // controller. That has to be the first thing on the screen, not a footnote.
    const lines = describeSubset(subsetPlan(planWithFcFlash(), ['esc']));
    expect(lines[0]).toMatch(/ALSO REQUIRED: fc/);
    expect(lines.join('\n')).toMatch(/cannot run correctly before it/);
    expect(lines.join('\n')).toMatch(/Not in this run: rx/);
  });

  it('does not report a dependency as a surprise when it was also selected', async () => {
    const subset = subsetPlan(planWithFcFlash(), ['fc', 'esc']);
    expect(subset.selected.map((a) => a.id)).toEqual(['fc', 'esc']);
    expect(subset.pulledIn).toEqual([]);
  });
});

describe('the subset is runnable, which is the entire point', () => {
  it('keeps the planner’s topological order so dependencies precede dependents', () => {
    // Filtering a topologically ordered list preserves the order, so this never
    // sorts — and can never invent an order the planner did not intend.
    const subset = subsetPlan(planWithFcFlash(), ['rx']);
    expect(subset.plan.actions.map((a) => a.id)).toEqual(['fc', 'rx']);
  });

  it('leaves no action depending on something outside the subset', () => {
    // The property that makes applyPlan behave. If this ever fails, the
    // executor will skip an action for an unmet dependency and blame the
    // operator's selection.
    for (const selection of [['esc'], ['rx'], ['esc', 'rx'], ['fc']] as const) {
      const subset = subsetPlan(planWithFcFlash(), [...selection]);
      const present = new Set(subset.plan.actions.map((a) => a.id));
      for (const act of subset.plan.actions) {
        for (const dep of act.dependsOn) {
          expect(present.has(dep), `${selection} -> ${act.id} needs ${dep}`).toBe(true);
        }
      }
    }
  });

  it('selecting everything is the same plan', () => {
    const plan = planWithFcFlash();
    const subset = subsetPlan(plan, ['fc', 'esc', 'rx']);
    expect(subset.plan.actions).toEqual(plan.actions);
    expect(subset.excluded).toEqual([]);
    expect(subset.pulledIn).toEqual([]);
  });

  it('selecting nothing yields an empty plan rather than the whole one', () => {
    // A selection UI with nothing ticked must not silently mean "do it all".
    const subset = subsetPlan(planWithFcFlash(), []);
    expect(subset.plan.actions).toEqual([]);
    expect(subset.excluded).toHaveLength(3);
  });
});

describe('actions that do nothing are still reported', () => {
  it('keeps a noop for a selected device', () => {
    // Dropping it would produce a report that silently omits a device the
    // operator explicitly asked about.
    const subset = subsetPlan(planWithoutFcFlash(), ['fc']);
    expect(subset.plan.actions.map((a) => a.id)).toEqual(['fc']);
    expect(subset.plan.actions[0]?.kind).toBe('noop');
  });
});

describe('a helicopter whose two ESCs are separate steps', () => {
  /** Main already correct, tail behind — the bench aircraft. */
  const twoEscs = (): Plan => ({
    id: 'plan-1',
    createdAt: '2026-08-05T12:00:00.000Z',
    targetBaselineId: 'rf-2.3',
    actions: [
      action({ id: 'fc', device: 'fc', target: '4.6.0' }),
      action({
        id: 'esc-0',
        device: 'esc',
        escIndex: 0,
        component: 'am32',
        kind: 'noop',
        target: '2.20',
      }),
      action({
        id: 'esc-1',
        device: 'esc',
        escIndex: 1,
        component: 'am32',
        target: '2.20',
        dependsOn: ['fc'],
      }),
    ],
    warnings: [],
  });

  it('can select ONE ESC, which a device kind could never express', () => {
    // The point of the whole change: the tail is behind and the main is fine,
    // so "flash the tail" has to be sayable. Every extra device in a run is
    // another erase and another window for a power loss to land somewhere
    // expensive — flashing a healthy main to reach the tail is not free.
    const subset = subsetPlan(twoEscs(), ['esc-1']);
    expect(subset.selected.map((a) => a.id)).toEqual(['esc-1']);
    expect(subset.excluded.map((a) => a.id)).toEqual(['esc-0']);
    // ...and the FC still comes with it, because the tail's step depends on it.
    expect(subset.pulledIn.map((a) => a.id)).toEqual(['fc']);
  });

  it('still lets a bare device kind mean every ESC', () => {
    // Backwards compatible, and independently worth keeping: "update both
    // ESCs" is a real thing to want and `['esc']` is how to say it.
    const subset = subsetPlan(twoEscs(), ['esc']);
    expect(subset.selected.map((a) => a.id)).toEqual(['esc-0', 'esc-1']);
  });

  it('names each ESC by index when it describes the run', () => {
    // Two steps printed as "esc, esc" name neither and read as a duplicate.
    const lines = describeSubset(subsetPlan(twoEscs(), ['esc']));
    expect(lines.join('\n')).toContain('esc 0, esc 1');
  });

  it('names the pulled-in step by index too', () => {
    const lines = describeSubset(subsetPlan(twoEscs(), ['esc-1']));
    expect(lines[0]).toContain('ALSO REQUIRED: fc');
    expect(lines.join('\n')).toContain('Not in this run: esc 0');
  });
});
