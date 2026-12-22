// SPDX-License-Identifier: GPL-3.0-only

/**
 * The arming gate. This is the most consequential invariant heliup has: get it
 * wrong in one direction and a helicopter cannot fly when it should, get it
 * wrong in the other and it can fly with settings nobody looked at.
 *
 * It lived as two module-level `let`s and a mutable Set that four callbacks
 * reached into, with the rule expressed only as a `disabled` assignment on a
 * button. None of what follows could be tested at all.
 */

import { describe, expect, it } from 'vitest';
import type { RestoreReport } from '@heliup/core';
import type { RestoreMigrationPlan } from '../flash/flashFlow.js';
import { RestoreGate, describeNoGate, isRestoreGate } from './restoreGate.js';

const report = (over: Partial<RestoreReport> = {}): RestoreReport =>
  ({
    commandsSent: 300,
    errors: [],
    saved: true,
    heldBack: ['aux 0 0 0 1950 2050 0 0'],
    ...over,
  }) as RestoreReport;

const migration = (over: Partial<RestoreMigrationPlan> = {}): RestoreMigrationPlan =>
  ({
    autoFixes: [],
    resolutions: [],
    ...over,
  }) as RestoreMigrationPlan;

const resolution = (line: string, status: string): RestoreMigrationPlan['resolutions'][number] =>
  ({ line, status, setting: line.split(' ')[1] ?? line }) as RestoreMigrationPlan['resolutions'][number];

const gateOf = (r = report(), m = migration()): RestoreGate => {
  const gate = RestoreGate.fromReport(r, m);
  if (!isRestoreGate(gate)) throw new Error('expected a gate');
  return gate;
};

describe('a restore that did not save gets NO gate at all', () => {
  it('refuses to open one, so nothing can offer to complete it', () => {
    // The failure this shape exists to make impossible. A Betaflight-lineage
    // `save` writes NOTHING when a batch is active and any line errored, so a
    // restore can look successful and have persisted nothing. Completing that
    // would re-enable arming on an aircraft still holding its old config plus
    // whatever half of the new one reached RAM.
    const outcome = RestoreGate.fromReport(report({ saved: false }), migration());
    expect(isRestoreGate(outcome)).toBe(false);
  });

  it('carries the firmware s own refusal through to the operator', () => {
    const outcome = RestoreGate.fromReport(
      report({ saved: false, saveWarning: "PLEASE FIX ERRORS THEN 'SAVE'" }),
      migration(),
    );
    expect(isRestoreGate(outcome)).toBe(false);
    if (isRestoreGate(outcome)) return;
    const said = describeNoGate(outcome);
    expect(said).toMatch(/did NOT save/);
    expect(said).toMatch(/PLEASE FIX ERRORS/);
  });
});

describe('arming stays withheld until every rejection is settled', () => {
  const threePending = () =>
    gateOf(
      report(),
      migration({
        resolutions: [
          resolution('set gov_mode = 1', 'proposed'),
          resolution('set rc_smoothness = 20', 'proposed'),
          resolution('set unknown_thing = 3', 'unknown'),
        ],
      }),
    );

  it('cannot complete while anything is outstanding', () => {
    const gate = threePending();
    expect(gate.outstanding).toBe(3);
    expect(gate.canComplete).toBe(false);
  });

  it('opens only when the LAST one is settled, not before', () => {
    const gate = threePending();
    gate.skip('set gov_mode = 1');
    expect(gate.canComplete).toBe(false);
    gate.apply('set rc_smoothness = 20', 'set rc_smoothing = 20');
    expect(gate.canComplete).toBe(false);
    gate.skip('set unknown_thing = 3');
    expect(gate.canComplete).toBe(true);
  });

  it('says the aircraft cannot arm, in those words', () => {
    // "3 settings need a decision" alone reads as tidying up. It is the reason
    // a helicopter will not start.
    expect(threePending().describeStatus()).toMatch(/cannot arm/);
  });

  it('counts down as they are settled', () => {
    const gate = threePending();
    gate.skip('set gov_mode = 1');
    expect(gate.outstanding).toBe(2);
    expect(gate.completionLabel()).toBe('2 setting(s) still need a decision');
  });

  it('settling the same line twice does not double-count it', () => {
    // The old Set could be deleted from twice harmlessly, but a replacement
    // pushed twice would have replayed the command twice on completion.
    const gate = threePending();
    gate.apply('set gov_mode = 1', 'set gov_method = 1');
    gate.apply('set gov_mode = 1', 'set gov_method = 1');
    expect(gate.outstanding).toBe(2);
    expect(gate.fixes.filter((fix) => fix === 'set gov_method = 1')).toHaveLength(1);
  });

  it('ignores a line it never held, rather than opening early', () => {
    const gate = threePending();
    gate.skip('set something_else = 9');
    expect(gate.outstanding).toBe(3);
    expect(gate.canComplete).toBe(false);
  });
});

describe('the same line rejected twice needs TWO decisions', () => {
  // Found on real hardware, 2026-08-05. A 4.5.1 → 4.6.0 restore reported
  // "2 rejected", the operator settled ONE, and the gate opened — arming was
  // re-enabled with a setting nobody had looked at. `pending` was a
  // `Set<string>`, so two rejections of identical command text collapsed into
  // one entry. It is a multiset now.
  const twice = (): RestoreGate =>
    gateOf(
      report(),
      migration({
        resolutions: [
          resolution('set gov_mode = MODE1', 'proposed'),
          resolution('set gov_mode = MODE1', 'proposed'),
        ],
      }),
    );

  it('counts both', () => {
    expect(twice().outstanding).toBe(2);
  });

  it('stays shut after one of them is settled', () => {
    const gate = twice();
    gate.apply('set gov_mode = MODE1', 'set gov_mode = ELECTRIC');
    expect(gate.outstanding).toBe(1);
    expect(gate.canComplete).toBe(false);
  });

  it('opens only when both are settled', () => {
    const gate = twice();
    gate.apply('set gov_mode = MODE1', 'set gov_mode = ELECTRIC');
    gate.skip('set gov_mode = MODE1');
    expect(gate.canComplete).toBe(true);
    // One replacement, because only one of the two was applied.
    expect(gate.fixes).toEqual(['set gov_mode = ELECTRIC']);
  });

  it('a third settle changes nothing — there were only two', () => {
    const gate = twice();
    gate.skip('set gov_mode = MODE1');
    gate.skip('set gov_mode = MODE1');
    gate.apply('set gov_mode = MODE1', 'set gov_mode = ELECTRIC');
    expect(gate.outstanding).toBe(0);
    expect(gate.fixes).toEqual([]);
  });
});

describe('what the completion will replay', () => {
  it('sends auto-applied fixes AND the ones a human chose', () => {
    const gate = gateOf(
      report(),
      migration({
        autoFixes: ['set rescue_climb_collective = 700'],
        resolutions: [resolution('set gov_mode = 1', 'proposed')],
      }),
    );
    gate.apply('set gov_mode = 1', 'set gov_method = 1');
    expect(gate.fixes).toEqual(['set rescue_climb_collective = 700', 'set gov_method = 1']);
  });

  it('a skipped line contributes no command — that is what skipping means', () => {
    const gate = gateOf(
      report(),
      migration({ resolutions: [resolution('set gov_mode = 1', 'proposed')] }),
    );
    gate.skip('set gov_mode = 1');
    expect(gate.fixes).toEqual([]);
    expect(gate.canComplete).toBe(true);
  });

  it('keeps the withheld arming lines verbatim, to replay at the end', () => {
    const gate = gateOf(report({ heldBack: ['aux 0 0 0 1950 2050 0 0', 'aux 1 0 1 900 1100 0 0'] }));
    expect(gate.armingLines).toHaveLength(2);
  });
});

describe('auto-applied rules do not need a human', () => {
  it('a restore whose rejections all auto-resolve can complete immediately', () => {
    // Only `verified: true` rules auto-apply, so this is not a loosening —
    // it is the case where heliup already knows the answer with provenance.
    const gate = gateOf(
      report(),
      migration({
        autoFixes: ['set gov_method = 1'],
        resolutions: [resolution('set gov_mode = 1', 'auto')],
      }),
    );
    expect(gate.outstanding).toBe(0);
    expect(gate.canComplete).toBe(true);
    expect(gate.describeStatus()).toMatch(/finish by re-enabling arming/);
  });

  it('a clean restore still has to be completed — arming was withheld either way', () => {
    // `restoreDump` withholds the arm switch regardless of whether anything was
    // rejected, so even a perfect restore leaves an aircraft that cannot arm.
    const gate = gateOf();
    expect(gate.canComplete).toBe(true);
    expect(gate.armingLines).toHaveLength(1);
  });
});
