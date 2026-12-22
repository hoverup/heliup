// SPDX-License-Identifier: GPL-3.0-only

/**
 * A finished job, printed — and the exit code that goes with it.
 *
 * ## WRITTEN AND READ BACK ARE TWO CLAIMS
 *
 * `ui-flows.md` §8.5, and `stepEvidence` in `@heliup/flows` is the one
 * implementation of it. **A flash that checks its own work has proved the
 * transfer, not the contents**: the AM32 proof in
 * `docs/m5-hardware-validation.md` §5 is a SEPARATE read three minutes later
 * hashing byte-identical to the official build, and it is that separate read
 * that is the evidence. Folding the two into one "verified" is a report
 * claiming the stronger thing on the evidence for the weaker one, so this
 * renderer prints them as two labelled facts and never as a tick.
 *
 * And where the executor genuinely cannot tell — an apply that threw is
 * recorded identically to a verify that returned false, both `failed` with a
 * backup present — `stepEvidence` says heliup cannot say, and this prints
 * exactly that. Not "probably fine", not "failed": the words are the flows'
 * and this file does not improve on them.
 *
 * ## The exit code is derived from the same evidence
 *
 * {@link jobExit} reads `stepEvidence`, not `ApplyReport.ok` — which is true
 * whenever nothing FAILED, a condition an all-skipped job satisfies having
 * written to nothing. Three outcomes:
 *
 *   - every step resolved and heliup wrote something → `0`
 *   - a failure, and heliup put bytes on a device (or cannot say it did not)
 *     → `4`, which is the code that exists so `3` can keep meaning "nothing
 *     was written"
 *   - a failure with every device provably untouched (the backup did not
 *     complete, and heliup does not write to a device it could not back up)
 *     → `1`. Deliberately NOT `3`: a backup that threw is a failure, not a
 *     decline, and `3` says heliup CHOSE to stop. The report still says in
 *     words that nothing was written, which is the fact that matters.
 */

import type { ActionResult, ApplyReport, Plan, PlanAction } from '@heliup/core';
import { describeJobReport, stepEvidence, type JobNote } from '@heliup/flows';
import { EXIT, type ExitCode } from '../exit.js';
import { pairs, transition, wrap } from './text.js';

export interface JobReportInput {
  readonly plan: Plan;
  readonly report: ApplyReport;
  readonly notes: readonly JobNote[];
}

function resultFor(report: ApplyReport, action: PlanAction): ActionResult | undefined {
  return report.results.find((result) => result.actionId === action.id);
}

function where(action: PlanAction): string {
  return action.escIndex === undefined ? action.device : `${action.device} ${action.escIndex}`;
}

export function renderJobReport(input: JobReportInput): string[] {
  const lines: string[] = [];
  lines.push(...wrap(describeJobReport(input.report), 78));

  for (const action of input.plan.actions) {
    const result = resultFor(input.report, action);
    lines.push('');
    lines.push(
      `  ${action.id}  ${where(action)} · ${transition(action.current, action.target)} · ` +
        // A step with no result at all is NOT "untouched": the executor stopped
        // reporting, which is a different and worse thing to know.
        `${result?.status ?? 'NO RESULT RECORDED'}`,
    );
    if (result === undefined) {
      lines.push(
        ...wrap(
          'heliup lost track of this step. That is not the same as untouched — re-detect the ' +
            'aircraft before acting on it.',
          74,
          '      ',
        ),
      );
      continue;
    }
    // `null` is "nothing on this device to back up", which is allowed and is
    // not the same as a backup that did not happen.
    if (result.backup !== undefined) {
      lines.push(
        ...pairs(
          [['backed up', result.backup === null ? 'nothing to back up' : result.backup.label]],
          '      ',
        ),
      );
    }
    const evidence = stepEvidence(action, result);
    if (evidence !== undefined) {
      // TWO labels, always, even when both say nothing happened. One merged
      // line is how "the bytes went down the wire" comes to read as "the right
      // bytes are on the device".
      lines.push(...wrap(`written:   ${evidence.written}`, 74, '      '));
      lines.push(...wrap(`read back: ${evidence.readBack}`, 74, '      '));
    }
    if (result.error !== undefined) {
      lines.push(...wrap(`error:     ${result.error}`, 74, '      '));
    }
  }

  if (input.notes.length > 0) {
    lines.push('');
    lines.push('  Notes');
    for (const note of input.notes) {
      lines.push(...wrap(`[${note.severity}] ${note.message}`, 76, '      '));
    }
  }
  lines.push('');
  lines.push(
    ...wrap(
      'This report says what heliup did. It does NOT say what the aircraft is running now — ' +
        'only a re-detect does that, and this command has not done one.',
      78,
    ),
  );
  return lines;
}

/** One record per step plus one for the job, with the two claims kept apart. */
export function jobReportRecords(input: JobReportInput): Record<string, unknown>[] {
  const written = input.plan.actions.filter((action) => {
    const result = resultFor(input.report, action);
    return result !== undefined && stepEvidence(action, result)?.wrote === true;
  }).length;
  return [
    {
      type: 'job-report',
      planId: input.report.planId,
      startedAt: input.report.startedAt,
      finishedAt: input.report.finishedAt,
      completed: input.report.completed,
      // Deliberately NOT called `ok`: core's `ApplyReport.ok` means "no action
      // failed", which an all-skipped job satisfies having written nothing.
      noStepFailed: input.report.ok,
      stepsWritten: written,
      summary: describeJobReport(input.report),
      notes: input.notes.map((note) => ({ severity: note.severity, message: note.message })),
    },
    ...input.plan.actions.map((action) => {
      const result = resultFor(input.report, action);
      const evidence = result === undefined ? undefined : stepEvidence(action, result);
      return {
        type: 'job-step',
        planId: input.report.planId,
        id: action.id,
        device: action.device,
        escIndex: action.escIndex ?? null,
        component: action.component,
        kind: action.kind,
        current: action.current ?? null,
        target: action.target ?? null,
        status: result?.status ?? null,
        error: result?.error ?? null,
        backup: result?.backup === undefined ? null : (result.backup?.label ?? 'nothing to back up'),
        written: evidence?.written ?? null,
        readBack: evidence?.readBack ?? null,
        wrote: evidence?.wrote ?? null,
        checked: evidence?.checked ?? null,
      };
    }),
  ];
}

export interface JobOutcome {
  readonly code: ExitCode;
  /** True when heliup put bytes on a device, or cannot prove it did not. */
  readonly touchedHardware: boolean;
}

/** See the header: derived from `stepEvidence`, never from `ApplyReport.ok`. */
export function jobExit(input: JobReportInput): JobOutcome {
  let wrote = false;
  let cannotSay = false;
  let failed = false;
  for (const action of input.plan.actions) {
    const result = resultFor(input.report, action);
    if (result === undefined) {
      // No result at all means the executor stopped mid-run. heliup cannot
      // claim this device is untouched.
      failed = true;
      cannotSay = true;
      continue;
    }
    if (result.status === 'failed') failed = true;
    const evidence = stepEvidence(action, result);
    if (evidence === undefined) continue;
    if (evidence.wrote) wrote = true;
    // The one case `ActionResult` cannot distinguish: an apply that threw from
    // a verify that returned false. Both are `failed` with a backup present.
    if (result.status === 'failed' && action.requiresBackup && result.backup !== undefined) {
      cannotSay = true;
    }
    if (result.status === 'failed' && !action.requiresBackup) cannotSay = true;
  }
  const touchedHardware = wrote || cannotSay;
  if (!failed) return { code: EXIT.ok, touchedHardware: wrote };
  return { code: touchedHardware ? EXIT.partial : EXIT.error, touchedHardware };
}

/**
 * THE ARMING GATE, printed — one renderer for `run`, `rollback` and
 * `recover`, because the sentence that says an aircraft cannot take off is
 * the last place two commands may drift apart.
 *
 * `restoreDump` withholds every `aux` line binding BOXARM while any restored
 * line was rejected, so an aircraft can finish a job looking healthy and be
 * unable to arm. The lines are returned rather than printed so the caller
 * hands them to its own Output, whichever stream that is.
 */
export function renderArmingGate(restore: {
  readonly errors: readonly { readonly command: string; readonly response: string }[];
  readonly heldBack: readonly string[];
}): string[] {
  return [
    ...wrap(
      `${restore.errors.length} setting(s) were rejected by the firmware, so heliup withheld ` +
        `${restore.heldBack.length} line(s) that bind the arming switch. That is deliberate: a ` +
        'restore with unsettled rejections must not produce an aircraft that can take off.',
      78,
    ),
    ...restore.errors.flatMap((error) => [
      `  rejected: ${error.command}`,
      `            ${error.response}`,
    ]),
    ...wrap(
      'There is no flag here that re-enables arming. heliup asked about each rejected setting ' +
        'and re-enables arming only once every one is settled; at least one was left without a ' +
        'decision. Settle it in the web app’s Resolutions panel — this binary deliberately ' +
        'offers no way past it.',
      78,
    ),
  ];
}
