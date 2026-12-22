// SPDX-License-Identifier: GPL-3.0-only

/**
 * Which baseline DESCRIBES a state, as opposed to which baseline an aircraft is
 * being moved toward.
 *
 * A snapshot's `baselineId` answers "what would I need to put this back?" — so
 * it has to name the baseline that installs the versions the snapshot RECORDED.
 * It was written from `aircraft.pinnedBaselineId` instead, and the pin is a
 * mutable statement of intent that changes the moment an operator picks an
 * upgrade target. The two silently disagreed and a rollback resolved the wrong
 * firmware (see `planRollback`'s `artifact-mismatch` guard, and CLAUDE.md).
 *
 * Deriving it removes the disagreement at the source rather than catching it
 * downstream, and it removes a genuinely bad piece of UI with it: the operator
 * no longer has to pin one baseline, scroll away to capture a snapshot, scroll
 * back and pin another before planning. A snapshot describes itself.
 */

import type { ComponentId } from '../devices.js';
import { componentVersionsOf, type Aircraft } from '../registry/types.js';
import type { ResolvedManifest } from './resolve.js';

/**
 * The baseline that installs exactly these versions, if the manifest has one.
 *
 * Matched on `rotorflight` alone, deliberately. It is the component a snapshot
 * exists to restore, the only one whose artifact a rollback resolves, and the
 * one every baseline names — requiring every component to agree would return
 * undefined for an aircraft whose ESC is a version behind, which is most of
 * them, and a snapshot with no baseline is a snapshot that cannot be rolled
 * back to.
 *
 * Ambiguity is resolved by refusing: if two baselines install the same firmware
 * version there is no fact of the matter about which one this state is, and
 * guessing would put the wrong artifact behind a rollback — the exact failure
 * this function exists to prevent.
 *
 * **Except where the state itself settles it.** Two templates can share a
 * Rotorflight version and differ elsewhere — `rf-2.3` and the candidate that
 * moves only AM32 and the Lua suite — and a plain refusal there would strip
 * the label (and so the one-click rollback) from EVERY snapshot of every
 * aircraft on that firmware the day the candidate shipped. So a tie is narrowed
 * in two steps, each of which only ever uses facts:
 *
 *   1. by the components on which the tied baselines DISAGREE, wherever the
 *      state recorded a reading: a baseline whose install target differs from
 *      what was read does not describe it. A component that was not read, or
 *      on which they all agree, decides nothing — so an ESC a version behind
 *      both still leaves them tied rather than eliminating both;
 *   2. then, if still tied, a `candidate` never wins over a released template:
 *      a candidate exists to be qualified, so it is not what an unqualified
 *      state is presumed to be.
 *
 * Anything still tied after that is refused as before.
 */
export function baselineDescribing(
  manifest: ResolvedManifest,
  versions: Partial<Record<ComponentId, string>>,
): string | undefined {
  const running = versions['rotorflight'];
  if (running === undefined) return undefined;
  let matches = manifest.baselines.filter(
    (baseline) => baseline.installTarget('rotorflight') === running,
  );
  if (matches.length > 1) {
    const disputed = new Set<ComponentId>();
    for (const baseline of matches) {
      for (const other of matches) {
        for (const component of Object.keys(baseline.def.components) as ComponentId[]) {
          if (baseline.installTarget(component) !== other.installTarget(component)) disputed.add(component);
        }
      }
    }
    for (const component of disputed) {
      const read = versions[component];
      if (read === undefined) continue;
      const agreeing = matches.filter((baseline) => baseline.installTarget(component) === read);
      if (agreeing.length > 0) matches = agreeing;
    }
  }
  if (matches.length > 1) {
    const released = matches.filter((baseline) => baseline.channel !== 'candidate');
    if (released.length > 0) matches = released;
  }
  return matches.length === 1 ? matches[0]?.id : undefined;
}

/**
 * {@link baselineDescribing} for an aircraft, refusing outright while it is
 * running an operator's own build.
 *
 * **Every snapshot-creating path must use this rather than
 * `baselineDescribing`.** A locally built firmware reports whatever version its
 * source tree says, so a fork of 4.6.0 announces itself as "4.6.0" and
 * `baselineDescribing` maps it to the baseline that installs the OFFICIAL
 * 4.6.0. The snapshot would then claim to be a stock 4.6.0 it is not, and
 * rolling back to it would resolve the official image and overwrite the very
 * build the operator was testing — silently, and with every version number
 * agreeing.
 *
 * Returning undefined costs that snapshot its one-click rollback, which is the
 * right trade: heliup cannot name the firmware, so it must not pretend to.
 */
export function baselineDescribingAircraft(
  manifest: ResolvedManifest,
  aircraft: Aircraft,
): string | undefined {
  if (aircraft.localBuild !== undefined) return undefined;
  return baselineDescribing(manifest, componentVersionsOf(aircraft.devices));
}
