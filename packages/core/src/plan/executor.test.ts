// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { MockDeviceAdapter } from '../adapters/mock.js';
import { applyPlan } from './executor.js';
import type { Plan, PlanAction } from './types.js';

function action(overrides: Partial<PlanAction> & Pick<PlanAction, 'id' | 'device' | 'kind'>): PlanAction {
  return {
    component: 'rotorflight',
    reason: 'test',
    dependsOn: [],
    requiresBackup: overrides.kind === 'flash' || overrides.kind === 'sync-files',
    ...overrides,
  };
}

function plan(actions: PlanAction[]): Plan {
  return {
    id: 'plan-test',
    createdAt: '2026-01-02T00:00:00.000Z',
    targetBaselineId: 'rf-2.2-stable',
    actions,
    warnings: [],
  };
}

describe('applyPlan', () => {
  it('backs up strictly before applying, then verifies', async () => {
    const fc = new MockDeviceAdapter({ device: 'fc', component: 'rotorflight', version: '2.1.2' });
    const report = await applyPlan(
      plan([action({ id: 'fc', device: 'fc', kind: 'flash', current: '2.1.2', target: '2.2.1' })]),
      { adapters: { fc } },
    );
    expect(report.ok).toBe(true);
    expect(fc.calls).toEqual(['backup', 'apply:flash', 'verify']);
    expect(fc.version).toBe('2.2.1');
    expect(report.results[0]).toMatchObject({ status: 'done' });
    expect(report.results[0]?.backup?.data).toBe('backup of fc');
  });

  it('never touches the device when its backup fails', async () => {
    const fc = new MockDeviceAdapter({
      device: 'fc',
      component: 'rotorflight',
      version: '2.1.2',
      failOn: 'backup',
    });
    const report = await applyPlan(
      plan([action({ id: 'fc', device: 'fc', kind: 'flash', target: '2.2.1' })]),
      { adapters: { fc } },
    );
    expect(report.ok).toBe(false);
    expect(fc.calls).toEqual(['backup']);
    expect(fc.version).toBe('2.1.2');
    expect(report.results[0]?.error).toContain('device untouched');
  });

  it('skips dependents when a dependency fails', async () => {
    const fc = new MockDeviceAdapter({
      device: 'fc',
      component: 'rotorflight',
      version: '2.1.2',
      failOn: 'apply',
    });
    const esc = new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '4.4.0' });
    const report = await applyPlan(
      plan([
        action({ id: 'fc', device: 'fc', kind: 'flash', target: '2.2.1' }),
        action({ id: 'esc', device: 'esc', kind: 'flash', target: '4.5.1', dependsOn: ['fc'] }),
      ]),
      { adapters: { fc, esc } },
    );
    expect(report.ok).toBe(false);
    expect(report.results.map((r) => r.status)).toEqual(['failed', 'skipped']);
    expect(esc.calls).toEqual([]);
    expect(esc.version).toBe('4.4.0');
  });

  it('proceeds past noop dependencies', async () => {
    const esc = new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '4.4.0' });
    const report = await applyPlan(
      plan([
        action({ id: 'fc', device: 'fc', kind: 'noop' }),
        action({ id: 'esc', device: 'esc', kind: 'flash', target: '4.5.1', dependsOn: ['fc'] }),
      ]),
      { adapters: { esc } },
    );
    expect(report.ok).toBe(true);
    expect(report.results.map((r) => r.status)).toEqual(['noop', 'done']);
  });

  it('fails verification mismatches', async () => {
    const fc = new MockDeviceAdapter({
      device: 'fc',
      component: 'rotorflight',
      version: '2.1.2',
      failOn: 'verify',
    });
    const report = await applyPlan(
      plan([action({ id: 'fc', device: 'fc', kind: 'flash', target: '2.2.1' })]),
      { adapters: { fc } },
    );
    expect(report.ok).toBe(false);
    expect(report.results[0]?.error).toContain('verification failed');
  });

  it('surfaces manual actions without executing anything', async () => {
    const report = await applyPlan(
      plan([action({ id: 'radio', device: 'radio', kind: 'manual' })]),
      { adapters: {} },
    );
    expect(report.ok).toBe(true);
    expect(report.results[0]?.status).toBe('manual');
  });

  it('fails actionable steps that have no adapter', async () => {
    const report = await applyPlan(
      plan([action({ id: 'fc', device: 'fc', kind: 'flash', target: '2.2.1' })]),
      { adapters: {} },
    );
    expect(report.ok).toBe(false);
    expect(report.results[0]?.error).toContain('no adapter');
  });

  it('invokes hooks in order', async () => {
    const fc = new MockDeviceAdapter({ device: 'fc', component: 'rotorflight', version: '2.1.2' });
    const events: string[] = [];
    await applyPlan(
      plan([action({ id: 'fc', device: 'fc', kind: 'flash', target: '2.2.1' })]),
      {
        adapters: { fc },
        hooks: {
          onActionStart: (a) => events.push(`start:${a.id}`),
          onBackup: (a) => events.push(`backup:${a.id}`),
          onActionResult: (a, r) => events.push(`result:${a.id}:${r.status}`),
        },
      },
    );
    expect(events).toEqual(['start:fc', 'backup:fc', 'result:fc:done']);
  });
});

describe('ok is a smaller claim than it looks', () => {
  it('reports ok but NOT completed for a job that wrote to nothing', async () => {
    // `ok` is "no action failed". A plan of manual steps satisfies it while
    // every device is untouched, so a caller doing `if (report.ok)
    // setStatus('Updated')` would tell an operator their helicopter moved when
    // it did not. `completed` is the flag that means it moved.
    const plan: Plan = {
      id: 'p-manual',
      createdAt: '2026-08-05T00:00:00.000Z',
      targetBaselineId: 'rf-2.2-stable',
      actions: [
        {
          id: 'radio',
          device: 'radio',
          component: 'edgetx',
          kind: 'manual',
          reason: 'EdgeTX is flashed with the vendor tool',
          dependsOn: [],
          requiresBackup: false,
        },
      ],
      warnings: [],
    };
    const report = await applyPlan(plan, { adapters: {} });
    expect(report.ok).toBe(true);
    expect(report.completed).toBe(false);
  });
});

describe('one device kind, several physical devices', () => {
  it('sends each ESC step to its OWN adapter', async () => {
    // A helicopter carries a main and a tail ESC, both `esc`. Before adapters
    // could be resolved per step, `adapters.esc` was ONE instance with an
    // `escIndex` fixed at construction — so two steps backed up, wrote and
    // verified the SAME ESC twice while the report claimed two were done. On a
    // heli that is a tail motor left on old firmware and a report saying it
    // was updated.
    const main = new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '2.19' });
    const tail = new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '2.19' });
    const seen: (number | undefined)[] = [];

    const report = await applyPlan(
      plan([
        action({ id: 'esc-0', device: 'esc', escIndex: 0, component: 'am32', kind: 'flash', target: '2.20' }),
        action({ id: 'esc-1', device: 'esc', escIndex: 1, component: 'am32', kind: 'flash', target: '2.20' }),
      ]),
      {
        adapters: {
          esc: (action) => {
            seen.push(action.escIndex);
            return action.escIndex === 1 ? tail : main;
          },
        },
      },
    );

    expect(report.ok).toBe(true);
    expect(seen).toEqual([0, 1]);
    // BOTH were really written — the failure being guarded against is one
    // adapter doing the work twice while the other is never touched.
    expect(main.calls).toEqual(['backup', 'apply:flash', 'verify']);
    expect(tail.calls).toEqual(['backup', 'apply:flash', 'verify']);
    expect(main.version).toBe('2.20');
    expect(tail.version).toBe('2.20');
  });

  it('fails only the step whose adapter is missing', async () => {
    // A resolver that cannot place one ESC must not take the other down.
    const main = new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '2.19' });
    const report = await applyPlan(
      plan([
        action({ id: 'esc-0', device: 'esc', escIndex: 0, component: 'am32', kind: 'flash', target: '2.20' }),
        action({ id: 'esc-1', device: 'esc', escIndex: 1, component: 'am32', kind: 'flash', target: '2.20' }),
      ]),
      { adapters: { esc: (a) => (a.escIndex === 0 ? main : undefined) } },
    );
    expect(report.results.map((r) => r.status)).toEqual(['done', 'failed']);
    expect(report.results[1]?.error).toContain('no adapter registered');
  });
});
