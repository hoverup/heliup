// SPDX-License-Identifier: GPL-3.0-only

/**
 * RESTORE INTENTS AS PLAN STEPS — so that every write on a helicopter is
 * composed the same way.
 *
 * ## Why this exists
 *
 * There is one way to compose a write in heliup: stage an intent, read it in
 * the queue with its dependency closure, commit once, agree once. The ESC card
 * had a second one — `Update firmware…`, `Restore firmware…`, `Restore
 * settings…`, each a button that picked its own image, ran its own
 * confirmation, applied its own pack gate and called into the ESC flow
 * directly. None of them went through `applyPlan`, so none of them got the
 * closure, the queue, the staleness refusal or the report.
 *
 * That is the third-door shape this codebase has already paid for once: the
 * board-configuration fix landed in `prepareArtifact` while two other paths
 * reached `flashImage` without it, and heliup shipped aircraft with no gyro
 * orientation. A parallel orchestration is worse than duplicated markup because
 * every protection has to be remembered twice.
 *
 * `Update firmware…` needed no replacement at all — it IS the `esc-N` step the
 * planner already emits, and the row's stage control already composes it. The
 * two restores had nowhere to go, because `planRollback` is whole-aircraft and
 * a settings snapshot records ONE version per component, so there is no
 * per-ESC target in it.
 *
 * ## Why a real `PlanAction` rather than a queue item of its own
 *
 * The alternative was a queue entry that is not a plan action, carried
 * alongside the plan and executed by the old flow at commit. It was rejected:
 * that is the second orchestration again, wearing the queue's clothes. A
 * restore fits `PlanAction` honestly — `applyPlan` dispatches on `device`,
 * hands the action to the adapter, and the ESC adapter can act on it — and the
 * only thing that did not fit was the target version, which a restore genuinely
 * does not have. So it does not have one: see {@link PlanAction.backupId}.
 *
 * What that buys, in order: the same commit control, the same one
 * confirmation with the step named and its backup id printed, the same
 * backup-before-write rule (`requiresBackup`), the same `written · not read
 * back` honesty in the report, and the same exit codes in the terminal.
 */

import type { PlanAction } from './types.js';
import type { Plan } from './types.js';

/** One thing an operator has asked to put back, before it is a step. */
export interface EscRestoreIntent {
  /** 4-way interface index — which physical ESC. */
  readonly escIndex: number;
  /** The stored backup, by id. */
  readonly backupId: string;
  /** When it was taken, for the queue item and the confirmation. */
  readonly takenAt: string;
  /**
   * The AM32 version the backup was taken FROM, when the scan recorded one.
   *
   * Printed, never used as a target: it says what this ESC WAS, and the ESC
   * will not report it back until a power cycle lets the restored application
   * stamp the settings page.
   */
  readonly version?: string;
  /** Firmware bytes, or the settings page. Two acts, two steps, never one. */
  readonly what: EscRestoreWhat;
}

/**
 * The two things a stored ESC backup can put back, kept apart on purpose.
 *
 * One changes what CODE runs (27 KB, the whole application region); the other
 * changes how the MOTOR BEHAVES — direction, timing, startup tune — and is one
 * page. Offering them as one act would let an operator reach for the larger
 * operation to fix the smaller problem, which is the argument the two buttons
 * were split under and it survives their deletion.
 */
export type EscRestoreWhat = 'firmware' | 'settings';

/** The step id a given intent produces — stable, so staging is idempotent. */
export function escRestoreId(escIndex: number, what: EscRestoreWhat): string {
  return `esc-${escIndex}-restore-${what}`;
}

/**
 * One restore intent as a plan step.
 *
 * `dependsOn` is empty and that is deliberate: a restore puts back what was on
 * THIS device, so it needs nothing else in the run to have happened first. It
 * is not made to depend on an `fc` flash the way a passthrough UPDATE is,
 * because the operator restoring an ESC is usually doing it INSTEAD of the
 * plan, not after it.
 */
export function escRestoreAction(intent: EscRestoreIntent): PlanAction {
  const { escIndex, what } = intent;
  return {
    id: escRestoreId(escIndex, what),
    device: 'esc',
    escIndex,
    component: 'am32',
    kind: what === 'firmware' ? 'restore-image' : 'restore-settings',
    backupId: intent.backupId,
    // What is on the ESC NOW is not known here, and a restore does not need it
    // — but where the caller knows what the backup HELD, the queue can say so.
    ...(intent.version !== undefined ? { current: intent.version } : {}),
    reason:
      what === 'firmware'
        ? `put back the firmware backed up from ESC ${escIndex} on ${intent.takenAt}` +
          (intent.version !== undefined ? ` (AM32 ${intent.version})` : '')
        : `put back the settings page backed up from ESC ${escIndex} on ${intent.takenAt}`,
    dependsOn: [],
    // The bytes on the ESC right now are the only copy of the state this step
    // is about to overwrite, and the executor aborts the action if the backup
    // throws. A restore is exactly as destructive as the flash it undoes.
    requiresBackup: true,
  };
}

/**
 * Add staged restore steps to the plan the rail is showing.
 *
 * A shallow merge rather than a second plan, because everything downstream —
 * `subsetPlan`, `railQueue`, `applyPlan`, the report — takes ONE plan, and two
 * plans on one screen is two answers to "what would Upgrade write".
 *
 * Restores go LAST. Plan order is run order, and a baseline upgrade that
 * includes an ESC flash should not be undone by a restore staged in the same
 * queue: if an operator has managed to stage both for one ESC, the one they
 * chose explicitly is the one that ends up on the hardware.
 */
export function withRestores(plan: Plan, restores: readonly PlanAction[]): Plan {
  if (restores.length === 0) return plan;
  const known = new Set(plan.actions.map((action) => action.id));
  return {
    ...plan,
    actions: [...plan.actions, ...restores.filter((action) => !known.has(action.id))],
  };
}
