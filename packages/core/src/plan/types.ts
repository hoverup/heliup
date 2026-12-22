// SPDX-License-Identifier: GPL-3.0-only

import type { ComponentId, DeviceKind } from '../devices.js';
import type { ArtifactRef } from '../manifest/types.js';

/**
 * What a step DOES to a device.
 *
 * `restore-image` is the newest and it exists because of a hole in this model
 * rather than to decorate one. A byte-exact ESC backup is the only way back
 * from an ESC flash, and putting one back used to be a BUTTON on the ESC card:
 * its own image choice, its own confirmation, its own pack gate, calling
 * `restoreAircraftEsc` directly and never touching `applyPlan`. That is the
 * third-door shape `CLAUDE.md` names — a second orchestration of the dangerous
 * primitives, which is exactly how the board-configuration defect shipped — and
 * it meant a restore got no queue, no dependency closure and none of the
 * queue's protections. If it writes, it stages.
 *
 * `restore-settings` is DEVICE-RELATIVE and always has been: on a flight
 * controller it replays a `diff all` dump named by `snapshotId`, on an ESC it
 * writes back the settings page from the backup named by `backupId`. Same verb,
 * same shape (put stored state back), two devices — and the executor dispatches
 * on `device`, so one kind cannot be mistaken for the other.
 */
export type ActionKind =
  | 'flash'
  | 'sync-files'
  | 'restore-settings'
  /** Put a byte-exact firmware backup back on the device it came off. */
  | 'restore-image'
  | 'manual'
  | 'noop';

export interface PlanAction {
  /** Stable within a plan; one action per device, keyed by the device kind. */
  readonly id: string;
  readonly device: DeviceKind;
  /**
   * Which physical ESC, on a helicopter that has more than one. Set only on
   * `esc` actions, and only when the plan was made from per-ESC readings — a
   * plan built from the registry's single `am32` version has no basis for an
   * index, and guessing one would put a real 4-way address on a guess.
   *
   * The executor's ESC adapter addresses THIS rather than a value chosen when
   * the adapter was constructed, so a plan with a step per ESC writes each one.
   */
  readonly escIndex?: number;
  readonly component: ComponentId;
  readonly kind: ActionKind;
  readonly current?: string;
  readonly target?: string;
  /** Flash artifact resolved from the manifest, when one is published. */
  readonly artifact?: ArtifactRef;
  /** Snapshot to restore settings from (an FC `restore-settings` action). */
  readonly snapshotId?: string;
  /**
   * The stored ESC backup this step puts back — `restore-image` and an ESC's
   * `restore-settings`.
   *
   * **A RESTORE'S TARGET IS A BACKUP ID, NOT A VERSION**, and that is why these
   * actions carry no `target`. Two reasons, and the second is hardware. A
   * backup is BYTES: `artifactFor` has no version dimension, and inventing a
   * version here so the step "looks like" a flash is precisely how a rollback
   * once resolved the wrong firmware silently. And an AM32 ESC reports its
   * version out of the settings page, which the new application only rewrites
   * after a power cycle — so `applyPlan`'s post-write `verify(target)` would
   * ask a question that cannot be answered yet and fail a good restore. With no
   * target the executor writes and reads nothing back, and every surface spells
   * that `written · not read back`, which is exactly what happened.
   */
  readonly backupId?: string;
  readonly reason: string;
  /** Ids of actions that must complete before this one runs. */
  readonly dependsOn: readonly string[];
  readonly requiresBackup: boolean;
}

export type PlanWarningCode =
  | 'component-not-detected'
  /**
   * The device runs a build no shipped baseline publishes an image for — a
   * vendor's own factory build (a stock Goosky S2's ESCs report `GSK_3S_F421`,
   * a name upstream AM32 has never released). Its source of truth is the
   * device: there is nothing to upgrade it TO, so no step is planned.
   */
  | 'no-upstream-image'
  | 'artifact-missing'
  /**
   * A baseline resolved an artifact that is NOT the version the action names —
   * a snapshot whose `baselineId` and `versions` disagree. The artifact is
   * dropped, so this always arrives alongside `artifact-missing`; it exists so the
   * operator is told the difference between "heliup has no image" and "heliup
   * has an image and it is the wrong firmware".
   */
  | 'artifact-mismatch'
  | 'shared-lua-conflict'
  /**
   * A per-device pin no longer describes the device it names — the operator
   * pinned an ESC to 2.19 and it now reads 2.20.
   *
   * The pin is IGNORED for this plan rather than honoured or deleted: heliup
   * cannot tell a re-flash from a swapped ESC (no serial number), so keeping the
   * decision would be inventing consent and dropping it would be discarding the
   * operator's. Both numbers are named so they can settle it.
   */
  | 'pin-superseded'
  /**
   * A device with a reading and NO INTENT — nobody has said what should be on
   * it, so heliup plans nothing for it. The third intent state made audible:
   * the fix is applying a template or pinning, never a flash.
   */
  | 'no-intent'
  /**
   * KNOWLEDGE, not a verdict: a reading sits outside the compatible range the
   * intent's own template names. The step is unchanged — ranges warn, intents
   * decide — but an operator flying a combination the matrix has an opinion
   * about deserves the sentence.
   */
  | 'outside-compatible-range';

export interface PlanWarning {
  readonly code: PlanWarningCode;
  readonly message: string;
  readonly component?: ComponentId;
  readonly device?: DeviceKind;
}

export interface Plan {
  readonly id: string;
  readonly createdAt: string;
  /**
   * A ROLLBACK's provenance: the baseline the snapshot named (or a
   * `snapshot-…` marker). Absent on an upgrade plan — an upgrade is derived
   * per device from (reading, intent) and no single baseline describes it, so
   * carrying one here would be the two-baselines-in-one-row seam reopened at
   * the plan level.
   */
  readonly targetBaselineId?: string;
  readonly aircraftId?: string;
  readonly radioId?: string;
  /** Topologically ordered: dependencies always precede dependents. */
  readonly actions: readonly PlanAction[];
  readonly warnings: readonly PlanWarning[];
}

/** True when applying the plan would change anything. */
export function planHasChanges(plan: Plan): boolean {
  return plan.actions.some((a) => a.kind !== 'noop' && a.kind !== 'manual');
}
