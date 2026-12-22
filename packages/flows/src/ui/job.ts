// SPDX-License-Identifier: GPL-3.0-only

/**
 * What a running job hands a screen, and what the whole job will cost.
 *
 * Pure data and one fold. Declared in `app/src/ui/job.ts` until the flows moved
 * out from under the browser: `runJob` emits a {@link JobProgress} on every
 * phase change and `jobCosts` totals a plan before the operator commits, and
 * neither of those is a rendering decision. The view imports them back.
 */

import { actionDirection, type ActionResult, type Plan, type PlanAction } from '@heliup/core';
import type { ActionCost } from './actions.js';

/** What the caller has accumulated from `ApplyHooks` while a job runs. */
export interface JobProgress {
  /** Results the executor has recorded so far, in the order it recorded them. */
  readonly results: readonly ActionResult[];
  /** The action `onActionStart` last named and `onActionResult` has not resolved. */
  readonly runningActionId?: string;
}

export interface CostTotal {
  readonly cost: ActionCost;
  /** How many steps in the job charge it. */
  readonly count: number;
}

/**
 * Every physical cost the whole job will charge, in the order it charges them,
 * with a count.
 *
 * A `noop` step charges nothing and is excluded — that is a fact that can be
 * asserted from `ActionKind` alone, and it keeps the total honest when a caller
 * prices per device rather than per action. A `manual` step IS counted: the
 * operator still has to walk to the aircraft.
 */
export function totalCosts(
  plan: Plan,
  costsFor: (action: PlanAction) => readonly ActionCost[],
): readonly CostTotal[] {
  const counts = new Map<ActionCost, number>();
  for (const action of plan.actions) {
    if (action.kind === 'noop') continue;
    for (const cost of costsFor(action)) counts.set(cost, (counts.get(cost) ?? 0) + 1);
  }
  return [...counts.entries()].map(([cost, count]) => ({ cost, count }));
}

/**
 * WHAT THIS RUN WILL WRITE, DEVICE BY DEVICE, for the confirmation.
 *
 * **This is where the scope of a run is now stated.** The run control carries
 * one verb and no count — a count on a write button is a thing that can be
 * wrong, and one was: `Run 1 selected` ran two steps, the second a full-chip
 * erase, because the label read the ticks while the run is the dependency
 * CLOSURE. `JobConfirmRequest.plan` is the narrowed plan, closure included, so
 * these lines are the closure by construction and cannot drift from it.
 *
 * `noop` steps are left out: they write nothing, and listing them in the last
 * thing an operator reads before an erase is how the two lines that matter get
 * skimmed past. A `manual` step IS listed and says so — it is work somebody has
 * to do, and it is in this run.
 */
export function confirmLines(
  plan: Plan,
  label: (action: PlanAction) => string,
  /**
   * The FILENAME of what each step would write, when it writes an artifact.
   *
   * The one thing in this list an operator can check against a release page: a
   * version string is what heliup RESOLVED, and the filename is what it is
   * about to send. Optional because a rollback's confirmation and the CLI's
   * both call this and neither has a namer to hand.
   */
  artifact?: (action: PlanAction) => string | undefined,
): string[] {
  return plan.actions
    .filter((action) => action.kind !== 'noop')
    .map((action) => {
      const named = artifact?.(action);
      // A RESTORE HAS NO TARGET VERSION and must not be printed as though it
      // does. `? → ?` on the last line an operator reads before an erase says
      // heliup does not know what it is about to write, and it does: it is
      // about to write a named backup. See `PlanAction.backupId` for why there
      // is no version to put here.
      const versions =
        action.backupId !== undefined
          ? `from backup ${action.backupId}`
          : `${action.current ?? '?'} → ${action.target ?? '?'}`;
      return (
        `${label(action)}  ${versions}` +
        // THE DIRECTION, IN THE CONFIRMATION, because this list is the last
        // thing between a click and a full-chip erase. A step that reverts a
        // helicopter is legitimate and it is not the same act as one that
        // advances it — and until 2026-08-07 these two lines were identical.
        (actionDirection(action) === 'backward' ? '  ← GOES BACKWARDS' : '') +
        (named !== undefined ? `  ${named}` : '') +
        (action.kind === 'manual' ? '  (yours to do)' : '')
      );
    });
}
