// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { Plan, PlanAction } from '@heliup/core';
import { confirmLines, totalCosts } from './job.js';

function actionLabel(a: PlanAction): string {
  if (a.kind === 'restore-image') return `Restore ESC ${a.escIndex ?? 0} firmware`;
  if (a.device === 'fc') return 'Flight controller';
  if (a.device === 'esc') return `ESC ${a.escIndex ?? 0}`;
  if (a.device === 'radio-sd') return 'Transmitter SD card';
  return a.id;
}

const action = (over: Partial<PlanAction> = {}): PlanAction => ({
  id: 'fc',
  device: 'fc',
  component: 'rotorflight',
  kind: 'flash',
  reason: 'baseline installs 4.6.0',
  dependsOn: [],
  requiresBackup: true,
  ...over,
});

const plan = (actions: readonly PlanAction[]): Plan => ({
  id: 'p',
  createdAt: '2026-08-06T00:00:00Z',
  targetBaselineId: 'rf-2.3',
  actions,
  warnings: [],
});

describe('confirmLines', () => {
  /**
   * THE SCOPE OF A RUN IS STATED HERE, because the button no longer states it.
   *
   * `Run 1 selected` ran two steps — the ticks and the dependency closure are
   * different numbers and the label showed the smaller one. The control carries
   * one verb and no count now, so this list is the last and best place the
   * operator reads what will be written, and it is built from the NARROWED plan
   * (`JobConfirmRequest.plan`), which is the closure by construction.
   */
  it('names every device the run will write, with what it will write', () => {
    const lines = confirmLines(
      plan([
        action({ current: '4.5.1', target: '4.6.0' }),
        action({ id: 'esc-1', device: 'esc', component: 'am32', escIndex: 1, current: '2.19', target: '2.20' }),
      ]),
      actionLabel,
    );
    expect(lines).toEqual([
      'Flight controller  4.5.1 → 4.6.0',
      'ESC 1  2.19 → 2.20',
    ]);
  });

  it('MARKS a step that goes backwards, because the two used to read alike', () => {
    // The bench aircraft: 4.6.0 fitted, pinned to a baseline that installs
    // 4.5.1. This list is the last thing between the click and a full-chip
    // erase, and until 2026-08-07 a line reverting a helicopter was
    // indistinguishable from one advancing it.
    const lines = confirmLines(
      plan([action({ current: '4.6.0', target: '4.5.1' })]),
      actionLabel,
    );
    expect(lines).toEqual(['Flight controller  4.6.0 → 4.5.1  ← GOES BACKWARDS']);
  });

  it('names the BACKUP for a restore, because a restore has no target version', () => {
    // `? → ?` would say heliup does not know what it is about to write. It
    // does: a byte-exact backup, by id. See `PlanAction.backupId`.
    const lines = confirmLines(
      plan([
        action({
          id: 'esc-1-restore-firmware',
          device: 'esc',
          component: 'am32',
          escIndex: 1,
          kind: 'restore-image',
          backupId: 'esc1-2026-08-06T20-32-20Z',
          current: undefined,
          target: undefined,
        }),
      ]),
      actionLabel,
    );
    expect(lines).toEqual([
      'Restore ESC 1 firmware  from backup esc1-2026-08-06T20-32-20Z',
    ]);
  });

  it('INCLUDES a pulled-in device, because that is the point of the list', () => {
    // The bench case: the tail ESC is ticked and the flight controller comes
    // with it. `subsetPlan` has already put both in `plan.actions`, so nothing
    // here has to know which was asked for — a confirmation that could tell
    // them apart could also be made to show only one.
    const lines = confirmLines(
      plan([
        action({ current: '4.5.1', target: '4.6.0' }),
        action({ id: 'esc-1', device: 'esc', component: 'am32', escIndex: 1, current: '2.19', target: '2.20', dependsOn: ['fc'] }),
      ]),
      actionLabel,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Flight controller');
  });

  it('leaves NOOPS out and marks the operator’s own work', () => {
    // A noop writes nothing, and listing it in the last thing read before an
    // erase is how the lines that matter get skimmed. A `manual` step is in the
    // run and is somebody's job, so it is listed and says which.
    const lines = confirmLines(
      plan([
        action({ id: 'esc-0', device: 'esc', kind: 'noop', current: '2.20', target: '2.20' }),
        action({ id: 'radio-sd', device: 'radio-sd', kind: 'manual', current: '2.2.1', target: '2.3.0' }),
      ]),
      actionLabel,
    );
    expect(lines).toEqual(['Transmitter SD card  2.2.1 → 2.3.0  (yours to do)']);
  });

  it('never invents a version it does not hold', () => {
    const lines = confirmLines(plan([action({ target: '4.6.0' })]), actionLabel);
    expect(lines[0]).toBe('Flight controller  ? → 4.6.0');
  });
});

describe('totalCosts', () => {
  it('counts what the whole job charges, and skips the noops', () => {
    const totals = totalCosts(
      plan([action(), action({ id: 'esc-0', kind: 'noop' })]),
      () => ['reboot'],
    );
    expect(totals).toEqual([{ cost: 'reboot', count: 1 }]);
  });
});
