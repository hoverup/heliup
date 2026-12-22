// SPDX-License-Identifier: GPL-3.0-only

/**
 * The arming gate: the state that decides whether a helicopter is allowed to
 * take off.
 *
 * `restoreDump` withholds every `aux` line that binds BOXARM while its range is
 * live, so an FC whose restore had rejections comes back CONFIGURED BUT UNABLE
 * TO ARM. Re-enabling arming is a separate, explicit act that may only happen
 * once a human has settled every rejected setting. That is deliberately kept in
 * the aircraft's own config rather than in heliup's database, so it survives
 * closing the browser — see CLAUDE.md.
 *
 * It originally lived in the app shell as two module-level `let`s and a mutable `Set` that
 * four different callbacks reached into, with the "may arming be restored?"
 * rule expressed only as a `disabled` assignment on a button. Nothing enforced
 * it, nothing tested it, and it is the single most consequential invariant in
 * the product: getting it wrong means either an aircraft that cannot fly when
 * it should, or one that can when it should not.
 *
 * So it is an object with no way to write the illegal state. There is no setter
 * for "outstanding", no way to mark the gate complete while anything is
 * unsettled, and — the one that matters most — **no way to construct a gate at
 * all from a restore that did not SAVE**. A Betaflight-lineage `save` writes
 * nothing when a batch is active and any line errored, so a restore can look
 * successful and have persisted nothing; offering to "complete" that would
 * re-enable arming on an aircraft still holding its old configuration plus
 * whatever half of the new one made it into RAM.
 *
 * No DOM. The app shell renders what this says.
 */

import type { RestoreReport } from '@heliup/core';
import type { RestoreMigrationPlan } from '../flash/flashFlow.js';

/** Why there is no gate, when there is none. */
export type NoGateReason =
  | { readonly kind: 'not-saved'; readonly warning?: string }
  | { readonly kind: 'nothing-restored' };

export class RestoreGate {
  private readonly applied: string[] = [];

  private constructor(
    /** `aux` lines binding BOXARM, withheld by the restore and replayed at the end. */
    readonly armingLines: readonly string[],
    /** Rules that applied themselves because they are marked verified. */
    private readonly autoFixes: readonly string[],
    /**
     * How many decisions each rejected line still needs — a MULTISET, not a set.
     *
     * A `Set<string>` here was a real defect: the firmware can reject the same
     * command text more than once, and two identical rejections collapsed into
     * one entry. Settling it once then dropped `outstanding` to zero and opened
     * the arming gate with a setting nobody had looked at — the exact failure
     * this class exists to prevent.
     */
    private readonly pending: Map<string, number>,
  ) {}

  /**
   * Open a gate for a restore that actually committed.
   *
   * Returns the REASON instead when it did not, so a caller cannot accidentally
   * treat a failed restore as a finished one — the type makes them look at it.
   */
  static fromReport(
    report: RestoreReport,
    migration: RestoreMigrationPlan,
  ): RestoreGate | NoGateReason {
    if (!report.saved) {
      return {
        kind: 'not-saved',
        ...(report.saveWarning !== undefined ? { warning: report.saveWarning } : {}),
      };
    }
    const pending = new Map<string, number>();
    for (const resolution of migration.resolutions) {
      if (resolution.status === 'auto') continue;
      // Counted, not just recorded: N rejections of one line need N decisions.
      pending.set(resolution.line, (pending.get(resolution.line) ?? 0) + 1);
    }
    return new RestoreGate(report.heldBack, migration.autoFixes, pending);
  }

  /** How many settings still need a human decision. */
  get outstanding(): number {
    let count = 0;
    for (const remaining of this.pending.values()) count += remaining;
    return count;
  }

  /**
   * Whether arming may be re-enabled. The whole point of this class.
   *
   * A getter with no setter: there is no "force" and no override, because the
   * only thing an override could buy is an aircraft that arms with settings
   * nobody looked at.
   */
  get canComplete(): boolean {
    return this.outstanding === 0;
  }

  /** Every command the completion will replay, in the order it will send them. */
  get fixes(): readonly string[] {
    return [...this.autoFixes, ...this.applied];
  }

  /**
   * Settle a line by replacing it with a migrated command.
   *
   * Ignores a line that is not pending OR is already settled. The second guard
   * is not tidiness: the original handler pushed the replacement and deleted from the Set,
   * and the delete is idempotent while the push is not — so a double click on
   * Apply queued the same command twice and the completion replayed it twice.
   */
  apply(line: string, replacement: string): void {
    if (!this.settleOne(line)) return;
    this.applied.push(replacement);
  }

  /** Settle a line by leaving the setting at the firmware default. */
  skip(line: string): void {
    this.settleOne(line);
  }

  /** Decrement one outstanding decision for this line; false if there were none. */
  private settleOne(line: string): boolean {
    const remaining = this.pending.get(line) ?? 0;
    if (remaining <= 0) return false;
    this.pending.set(line, remaining - 1);
    return true;
  }

  /** What the button says — the count is the reason it is disabled. */
  completionLabel(): string {
    return this.canComplete
      ? 'Complete restore + re-enable arming'
      : `${this.outstanding} setting(s) still need a decision`;
  }

  /**
   * The status line.
   *
   * Says the aircraft cannot arm, in those words, because "3 settings need a
   * decision" alone reads as tidying-up rather than as the reason a helicopter
   * will not start.
   */
  describeStatus(): string {
    return this.canComplete
      ? 'Restored — finish by re-enabling arming.'
      : `Restored, but ${this.outstanding} setting(s) need a decision — the FC cannot arm ` +
          'until you finish.';
  }

  /** What to log the moment the restore lands. */
  describeOutcome(report: RestoreReport): string {
    return (
      `restore committed with save (${report.errors.length} rejected, ` +
      `arming withheld: ${this.armingLines.length} line(s))`
    );
  }
}

/** What to tell the operator when there is no gate because nothing persisted. */
export function describeNoGate(reason: NoGateReason): string {
  if (reason.kind === 'nothing-restored') return 'Nothing was restored.';
  return (
    'Restore did NOT save — the FC refused to commit. Nothing was written.' +
    (reason.warning !== undefined && reason.warning !== '' ? ` ${reason.warning}` : '')
  );
}

/** Narrow the union without every caller repeating the shape check. */
export function isRestoreGate(value: RestoreGate | NoGateReason): value is RestoreGate {
  return value instanceof RestoreGate;
}
