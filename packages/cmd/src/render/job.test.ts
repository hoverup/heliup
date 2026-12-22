// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE EXIT CODE OF A RUN, which is the one thing in this binary that must not
 * be got wrong.
 *
 * `3` is a PROMISE — heliup declined and nothing was written — and `4` exists
 * so that promise can go on being true once the binary can write. An operator
 * who reads "nothing was written" over a half-flashed ESC puts the aircraft
 * back together and flies it, so every case below is really one question: can
 * heliup PROVE the device is untouched?
 */

import { describe, expect, it } from 'vitest';
import type { ActionResult, ApplyReport, Plan, PlanAction } from '@heliup/core';
import { EXIT } from '../exit.js';
import { jobExit, jobReportRecords, renderJobReport } from './job.js';

const action = (over: Partial<PlanAction> = {}): PlanAction => ({
  id: 'esc-0',
  device: 'esc',
  component: 'am32',
  kind: 'flash',
  current: '2.19',
  target: '2.20',
  reason: 'the baseline installs 2.20',
  dependsOn: [],
  requiresBackup: true,
  ...over,
});

const plan = (actions: readonly PlanAction[]): Plan => ({
  id: 'plan-1',
  createdAt: '2026-08-06T00:00:00.000Z',
  targetBaselineId: 'rf-2.3',
  actions,
  warnings: [],
});

const report = (results: readonly ActionResult[], over: Partial<ApplyReport> = {}): ApplyReport => ({
  planId: 'plan-1',
  startedAt: '2026-08-06T00:00:00.000Z',
  finishedAt: '2026-08-06T00:01:00.000Z',
  ok: results.every((result) => result.status !== 'failed'),
  completed: results.every((result) => result.status === 'done' || result.status === 'noop'),
  results: [...results],
  ...over,
});

const backup = { device: 'esc' as const, label: 'ESC 0 image', takenAt: 'now', data: 'x' };

describe('jobExit', () => {
  it('is 0 when every step resolved and heliup wrote something', () => {
    const input = {
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'done', backup }]),
      notes: [],
    };
    expect(jobExit(input)).toEqual({ code: EXIT.ok, touchedHardware: true });
  });

  /**
   * THE CASE EXIT 4 EXISTS FOR. The executor records a failed backup WITHOUT
   * the `backup` field and every failure after one WITH it, so a failure with a
   * backup present means heliup got past the point of no return — and it cannot
   * distinguish an apply that threw from a verify that returned false, both of
   * which are `failed` with a backup.
   */
  it('is 4 when a step failed AFTER its backup — heliup cannot say what is on the device', () => {
    const input = {
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'failed', error: 'link lost', backup }]),
      notes: [],
    };
    expect(jobExit(input)).toEqual({ code: EXIT.partial, touchedHardware: true });
  });

  /**
   * A backup that never completed means the device was never touched — that is
   * the executor's own rule, and heliup does not write to something it could
   * not back up first. Exit 1 and NOT 3: heliup did not decline, it tried and
   * could not, and 3 is reserved for a decision.
   */
  it('is 1, not 3, when the backup failed and every device is provably untouched', () => {
    const input = {
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'failed', error: 'could not read the ESC' }]),
      notes: [],
    };
    expect(jobExit(input)).toEqual({ code: EXIT.error, touchedHardware: false });
  });

  // A step the executor never reported on is NOT untouched. That is a worse
  // thing to know than a failure, and it must not read as a clean run.
  it('is 4 when the executor stopped reporting part way through', () => {
    const input = {
      plan: plan([action({ id: 'esc-0' }), action({ id: 'esc-1', escIndex: 1 })]),
      report: report([{ actionId: 'esc-0', status: 'done', backup }]),
      notes: [],
    };
    expect(jobExit(input).code).toBe(EXIT.partial);
  });

  /**
   * `ApplyReport.ok` is true whenever nothing FAILED, which an all-skipped job
   * satisfies having written to nothing — so it is never what the exit code is
   * read off. A skipped plan is a clean exit AND `touchedHardware: false`, and
   * both halves matter.
   */
  it('does not read success off ApplyReport.ok', () => {
    const skipped = report([{ actionId: 'esc-0', status: 'skipped' }]);
    expect(skipped.ok).toBe(true);
    const outcome = jobExit({ plan: plan([action()]), report: skipped, notes: [] });
    expect(outcome).toEqual({ code: EXIT.ok, touchedHardware: false });
  });
});

describe('renderJobReport', () => {
  // Two claims, never one. A flash that checks its own work has proved the
  // transfer, not the contents.
  it('prints written and read back as two labelled facts', () => {
    const lines = renderJobReport({
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'done', backup }]),
      notes: [],
    }).join('\n');
    expect(lines).toContain('written:');
    expect(lines).toContain('read back:');
    // Wrapped at 74 columns, so matched on a fragment that cannot straddle.
    expect(lines).toContain('the flash checking its');
    // And it never claims to know the end state.
    expect(lines).toContain('does NOT say what the aircraft is running');
  });

  it('says heliup cannot say, in those words, for a failure after a backup', () => {
    const lines = renderJobReport({
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'failed', error: 'timeout', backup }]),
      notes: [],
    }).join('\n');
    expect(lines).toContain('heliup cannot say');
    expect(lines).toContain('timeout');
  });

  it('marks a step with no result as unreported rather than as untouched', () => {
    const lines = renderJobReport({
      plan: plan([action()]),
      report: report([]),
      notes: [],
    }).join('\n');
    expect(lines).toContain('NO RESULT RECORDED');
    expect(lines).toContain('not the same as untouched');
  });
});

describe('jobReportRecords', () => {
  it('keeps the two claims apart in the record too, and never calls ok success', () => {
    const [summary, step] = jobReportRecords({
      plan: plan([action()]),
      report: report([{ actionId: 'esc-0', status: 'done', backup }]),
      notes: [{ severity: 'warning', message: 'the arming mapping is withheld' }],
    });
    expect(summary).toMatchObject({ type: 'job-report', stepsWritten: 1, noStepFailed: true });
    expect(summary).not.toHaveProperty('ok');
    expect(step).toMatchObject({ type: 'job-step', wrote: true, checked: true });
    // Absent is a value, with the key present.
    expect(Object.keys(step ?? {})).toContain('escIndex');
    expect((step as Record<string, unknown>)['escIndex']).toBeNull();
  });
});
