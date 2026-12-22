// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHICH WAY A WRITE GOES — forwards onto a newer version, or BACKWARDS onto an
 * older one.
 *
 * ## Why this is its own fact
 *
 * heliup will legitimately write an older version. Pinning a helicopter to an
 * older baseline and moving it onto that baseline is what a baseline IS, and the
 * whole rollback path depends on being able to write a version that is behind
 * the one fitted. So a downgrade is never a refusal.
 *
 * What it must never be is INVISIBLE. On the bench aircraft the flight
 * controller read 4.6.0 while the aircraft was pinned to `rf-2.2-stable`, whose
 * `rotorflight` spec is `{compatible: '4.5.x', recommended: '4.5.1'}` — so
 * `judge` returned `update`, `actionForDevice` emitted a FLASH step targeting
 * 4.5.1, and the rail drew `4.6.0 → 4.5.1` with an amber dot and a `Stage 4.5.1`
 * control. A full-chip erase and a settings restore that move the aircraft
 * backwards, rendered identically to every routine upgrade on the screen.
 *
 * Both `judge` (`view/devices.ts`) and `actionForDevice` (`plan/planner.ts`)
 * carried a comment saying heliup does not propose a downgrade because a
 * baseline pins an older build — and both only covered the ahead-but-still-
 * COMPATIBLE case. Ahead AND outside `compatible` fell straight through.
 *
 * ## Derived, never stored
 *
 * There is no `PlanAction.downgrade` flag. The direction is a function of two
 * fields the action already carries (`current` and `target`), and a flag beside
 * them is a second copy of one fact free to disagree with the versions printed
 * next to it. Every surface — the row, the queue item, the commit verb, the
 * confirmation, the terminal — asks this one function.
 *
 * ## `unknown` is not `forward`
 *
 * A version heliup cannot parse yields `unknown`, and callers must render that
 * as "heliup cannot say which way this goes" rather than folding it into an
 * upgrade. `satisfies` already returns false for anything unparseable, and the
 * lesson from that (`tryParseVersion` returns **null**) is the same one here: a
 * comparison heliup could not make must not be reported as one it did.
 */

import { compareVersions, parseVersion, tryParseVersion } from '../version/version.js';
import type { Plan, PlanAction } from './types.js';

export type WriteDirection =
  /** The target is newer than what is fitted — an ordinary update. */
  | 'forward'
  /** The target is OLDER than what is fitted. Legitimate, and it must be said. */
  | 'backward'
  /** Same version, or heliup cannot compare the two. Never a synonym for forward. */
  | 'unknown';

/**
 * Compare two version strings the way the planner does.
 *
 * `unknown` covers three genuinely different silences — no reading, no target,
 * a version `tryParseVersion` refuses — and they share an answer because the
 * only thing a caller can do with any of them is decline to claim a direction.
 */
export function versionDirection(
  from: string | undefined,
  to: string | undefined,
): WriteDirection {
  if (from === undefined || to === undefined) return 'unknown';
  if (tryParseVersion(from) === null || tryParseVersion(to) === null) return 'unknown';
  const order = compareVersions(parseVersion(to), parseVersion(from));
  if (order < 0) return 'backward';
  if (order > 0) return 'forward';
  return 'unknown';
}

/**
 * Which way this STEP moves its device.
 *
 * A `noop` writes nothing, so it has no direction however its versions read —
 * and `planUpgrade` sets a noop's `target` to the version already there, which
 * would compare equal anyway. Saying so explicitly keeps a caller that forgets
 * the noop rule from ever seeing `backward` on a step that touches nothing.
 */
export function actionDirection(action: PlanAction): WriteDirection {
  if (action.kind === 'noop') return 'unknown';
  return versionDirection(action.current, action.target);
}

/** Does this plan move any device backwards? */
export function planGoesBackwards(plan: Plan): boolean {
  return plan.actions.some((action) => actionDirection(action) === 'backward');
}
