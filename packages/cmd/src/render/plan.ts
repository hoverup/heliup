// SPDX-License-Identifier: GPL-3.0-only

/**
 * A plan, printed. NOTHING here decides what is in it.
 *
 * `planAircraftJob` — the same function the web app's rail runs — produces the
 * actions, the dependency order, the warnings and the notes. This file turns
 * them into lines. That division is not tidiness: a second implementation of
 * "what would heliup do to this helicopter" is the single most dangerous
 * duplicate this project could grow, and the read-only command surface is
 * exactly where one would be tempting to write.
 *
 * ## What a printed plan has to say
 *
 * Four things, and the last two are the ones a diff-shaped renderer forgets:
 *
 *  - the transition, `4.5.1 -> 4.6.0`, per device;
 *  - the REASON, verbatim from the planner, because "works with this baseline,
 *    and it installs 4.6.0" and "does not satisfy 2.x" are different sentences
 *    that a bare arrow renders identically;
 *  - whether an artifact is actually resolved, since a step heliup has no image
 *    for cannot run, and `artifact-missing` is a warning an operator has to see
 *    BEFORE they plan an evening around it;
 *  - that this command wrote nothing at all.
 */

import { actionDirection, planHasChanges, type Plan, type PlanAction } from '@heliup/core';
import type { JobNote } from '@heliup/flows';
import { pairs, transition, wrap } from './text.js';

const KIND_VERB: Record<PlanAction['kind'], string> = {
  flash: 'flash',
  'sync-files': 'sync files',
  'restore-settings': 'restore settings',
  // Not "flash": the bytes come from a backup heliup took off THIS device, not
  // from a manifest artifact, and the distinction is the whole reason the kind
  // exists. An operator reading `flash` beside a backup id would be entitled to
  // ask which version it was — and a backup has none, only an id.
  'restore-image': 'restore firmware',
  manual: 'manual step',
  noop: 'nothing to do',
};

export interface PlanRenderInput {
  readonly plan: Plan;
  readonly notes: readonly JobNote[];
  /**
   * Whether each flash action's artifact is already in the local cache, keyed
   * by action id. Absent means heliup did not look.
   */
  readonly cached?: ReadonlyMap<string, boolean>;
}

export function renderPlan(input: PlanRenderInput): string[] {
  const { plan } = input;
  const lines: string[] = [];
  lines.push(...pairs([
    ['plan', plan.id],
    ['target', plan.targetBaselineId ?? 'per-device intents'],
    ['created', plan.createdAt],
    ['changes', planHasChanges(plan) ? 'yes' : 'no — everything is already where the baseline wants it'],
  ]));

  for (const action of plan.actions) {
    lines.push('');
    lines.push(`  ${action.id}  (${KIND_VERB[action.kind]})`);
    const rows: (readonly [string, string])[] = [
      ['device', action.escIndex === undefined ? action.device : `${action.device} #${action.escIndex}`],
      ['component', action.component],
      // THE DIRECTION, BESIDE THE VERSIONS. `4.6.0 -> 4.5.1` is a transition
      // and says nothing about which way it goes; in a terminal, where there is
      // no colour, no dot and no tint, the word is the only channel there is.
      // heliup does write older versions — a baseline pin is exactly that — so
      // this is named rather than refused.
      [
        'version',
        transition(action.current, action.target) +
          (actionDirection(action) === 'backward' ? '   GOES BACKWARDS' : ''),
      ],
      ['backup first', action.requiresBackup ? 'yes' : 'not needed'],
    ];
    // A restore's target is a BACKUP, not a version — see `PlanAction.backupId`.
    if (action.backupId !== undefined) rows.push(['from backup', action.backupId]);
    if (action.dependsOn.length > 0) rows.push(['depends on', action.dependsOn.join(', ')]);
    if (action.snapshotId !== undefined) rows.push(['from snapshot', action.snapshotId]);
    rows.push(['artifact', describeArtifact(input, action)]);
    lines.push(...pairs(rows, '      '));
    lines.push(...wrap(action.reason, 76, '      '));
  }

  if (plan.warnings.length > 0) {
    lines.push('');
    lines.push('  Warnings');
    for (const warning of plan.warnings) {
      lines.push(...wrap(`[${warning.code}] ${warning.message}`, 76, '      '));
    }
  }
  // The planner's findings and the job's notes stay apart, exactly as they do
  // in the app: forging one as the other would put words in the planner's
  // mouth, and only one of the two is a statement heliup's resolver made.
  if (input.notes.length > 0) {
    lines.push('');
    lines.push('  Notes');
    for (const note of input.notes) {
      lines.push(...wrap(`[${note.severity}] ${note.message}`, 76, '      '));
    }
  }
  return lines;
}

function describeArtifact(input: PlanRenderInput, action: PlanAction): string {
  if (action.kind !== 'flash') return 'not applicable';
  if (action.artifact === undefined) {
    return 'none resolved — this step could not run';
  }
  const pin = `sha256 ${action.artifact.sha256.slice(0, 12)}…`;
  const cached = input.cached?.get(action.id);
  if (cached === undefined) return pin;
  return `${pin} · ${cached ? 'in the local cache' : 'not downloaded yet'}`;
}

/** One record per action, plus one for the plan itself. */
export function planRecords(input: PlanRenderInput): Record<string, unknown>[] {
  const { plan } = input;
  return [
    {
      type: 'plan',
      id: plan.id,
      createdAt: plan.createdAt,
      targetBaselineId: plan.targetBaselineId ?? null,
      aircraftId: plan.aircraftId ?? null,
      radioId: plan.radioId ?? null,
      hasChanges: planHasChanges(plan),
      warnings: plan.warnings.map((warning) => ({
        code: warning.code,
        message: warning.message,
        component: warning.component ?? null,
        device: warning.device ?? null,
      })),
      notes: input.notes.map((note) => ({ severity: note.severity, message: note.message })),
    },
    ...plan.actions.map((action) => ({
      type: 'action',
      planId: plan.id,
      id: action.id,
      device: action.device,
      escIndex: action.escIndex ?? null,
      component: action.component,
      kind: action.kind,
      current: action.current ?? null,
      target: action.target ?? null,
      reason: action.reason,
      dependsOn: action.dependsOn,
      requiresBackup: action.requiresBackup,
      snapshotId: action.snapshotId ?? null,
      artifact:
        action.artifact === undefined
          ? null
          : {
              sha256: action.artifact.sha256,
              url: action.artifact.url ?? null,
              redistributable: action.artifact.redistributable,
              sizeBytes: action.artifact.sizeBytes ?? null,
              cached: input.cached?.get(action.id) ?? null,
            },
    })),
  ];
}
