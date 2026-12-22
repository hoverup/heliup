// SPDX-License-Identifier: GPL-3.0-only

/**
 * Running part of a plan, without the parts you left out failing silently.
 *
 * `applyPlan` was built for all-or-nothing: it walks `plan.actions` in order and
 * satisfies a dependency only from a status recorded IN THAT RUN
 * (`executor.ts`). Hand it a subset and any action whose dependency was left out
 * is `skipped` with "dependency did not complete" — which is true, and reads to
 * an operator as heliup refusing for no reason.
 *
 * That matters because incremental execution is what an operator actually wants
 * on a bench. A whole-aircraft job is the right default and the wrong thing to
 * be forced into at 11pm when only the tail ESC needs attention: every extra
 * device in a run is another mass erase, another replug, another window in
 * which a power loss lands somewhere expensive.
 *
 * ## Dependencies are pulled in, never assumed away
 *
 * `planUpgrade` gives a passthrough action (`esc-N`, `rx`) a dependency on
 * `fc` **only when the FC is itself being flashed** (`planner.ts`), because a
 * flash changes the firmware the passthrough runs through. So a dependency
 * present in a plan is never incidental — it means the thing you selected
 * cannot correctly happen before the thing you did not.
 *
 * Two wrong answers were available and both are rejected here:
 *
 *   - **Run the subset anyway** and let the executor skip it. The operator
 *     asked for the ESC, watched heliup do nothing, and learned nothing.
 *   - **Quietly add the dependency.** Somebody asks to update an ESC and gets a
 *     full-chip erase of their flight controller. Never.
 *
 * So this returns the closure AND says exactly what it had to add
 * ({@link PlanSubset.pulledIn}), so a caller can put it in front of a human
 * before anything is written. Pulling in `fc` is not a detail — it is a
 * different, much larger operation with a different cost.
 */

import type { DeviceKind } from '../devices.js';
import type { Plan, PlanAction } from './types.js';

export interface PlanSubset {
  /** A runnable plan: the selection plus everything it depends on, in order. */
  readonly plan: Plan;
  /** Actions the operator selected and that survived into the subset. */
  readonly selected: readonly PlanAction[];
  /**
   * Actions added because something selected depends on them. NEVER run
   * without showing these — an `fc` pulled in behind an `esc` selection is a
   * mass erase the operator did not ask for.
   */
  readonly pulledIn: readonly PlanAction[];
  /** Actions left out of this run. */
  readonly excluded: readonly PlanAction[];
}

/**
 * Narrow a plan to the steps named, plus whatever those steps depend on.
 *
 * Ordering is inherited from the plan, which the planner guarantees is
 * topological — filtering a topologically ordered list preserves the order, so
 * this never has to sort and can never invent one the planner did not intend.
 *
 * `noop` and `manual` actions for a selected step are kept: the executor
 * records them as `noop`/`manual` rather than doing anything, and dropping them
 * would make a report that silently omits a device the operator asked about.
 *
 * ## A selector is an action id OR a device kind
 *
 * It used to be a device kind alone, which stopped being expressive enough the
 * moment a helicopter's two ESCs got a step each: `esc` names both, and there
 * was no way to say "the tail". The ID is the one device vocabulary (`fc`,
 * `rx`, `esc-0`); the KIND still matches so "update both ESCs" stays sayable as
 * `['esc']`, and so a caller still speaking kinds (`elrs-rx`) selects the same
 * step it always did.
 *
 * Keeping the device kind working is not just compatibility: "update both ESCs"
 * is a real thing to want, and `['esc']` still says it.
 */
export function subsetPlan(plan: Plan, selectors: readonly (DeviceKind | string)[]): PlanSubset {
  const wanted = new Set<string>(selectors);
  const byId = new Map(plan.actions.map((action) => [action.id, action]));

  const chosen = new Set<string>();
  const pulled = new Set<string>();

  // Walk each selection down its dependency chain. Depth is bounded by the
  // number of actions, so a cycle cannot spin — and if the planner ever emitted
  // one, `seen` turns it into a finite (wrong) answer rather than a hang.
  const include = (action: PlanAction, isSelection: boolean, seen: Set<string>): void => {
    if (seen.has(action.id)) return;
    seen.add(action.id);
    if (isSelection) chosen.add(action.id);
    else if (!chosen.has(action.id)) pulled.add(action.id);
    for (const id of action.dependsOn) {
      const dependency = byId.get(id);
      if (dependency !== undefined) include(dependency, false, seen);
    }
  };

  for (const action of plan.actions) {
    if (wanted.has(action.id) || wanted.has(action.device)) include(action, true, new Set());
  }

  // A dependency that is ALSO a selection is a selection, not a pull-in: the
  // operator asked for it, so it must not be reported as a surprise.
  for (const id of chosen) pulled.delete(id);

  const included = plan.actions.filter((a) => chosen.has(a.id) || pulled.has(a.id));
  return {
    plan: { ...plan, actions: included },
    selected: plan.actions.filter((a) => chosen.has(a.id)),
    pulledIn: plan.actions.filter((a) => pulled.has(a.id)),
    excluded: plan.actions.filter((a) => !chosen.has(a.id) && !pulled.has(a.id)),
  };
}

/**
 * What to tell the operator before running a subset.
 *
 * Leads with what was NOT asked for, because that is the part that can surprise
 * someone — and an `fc` flash pulled in behind an ESC selection is a full-chip
 * erase and a settings restore, not a footnote.
 */
/**
 * What to call one step in a list a human reads.
 *
 * The device ID — the one vocabulary — never the kind: printing the kind put
 * `elrs-rx`, heliup's internal noun, on the screen an operator reads before
 * agreeing to a write. An indexed ESC keeps its spoken form ("esc 0") because
 * the index is the thing that distinguishes two of them and the thing the write
 * addresses.
 */
function label(action: PlanAction): string {
  return action.escIndex !== undefined ? `${action.device} ${action.escIndex}` : action.id;
}

export function describeSubset(subset: PlanSubset): string[] {
  const lines: string[] = [];
  for (const action of subset.pulledIn) {
    lines.push(
      `ALSO REQUIRED: ${label(action)} — ${action.reason}. ` +
        `Your selection cannot run correctly before it.`,
    );
  }
  const names = subset.selected.map(label).join(', ');
  lines.push(`Selected: ${names || 'nothing'}.`);
  if (subset.excluded.length > 0) {
    lines.push(`Not in this run: ${subset.excluded.map(label).join(', ')}.`);
  }
  return lines;
}
