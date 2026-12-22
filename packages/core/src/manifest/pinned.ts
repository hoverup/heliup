// SPDX-License-Identifier: GPL-3.0-only

/**
 * The artifact a baseline pins for a device, GUARDED against version drift.
 *
 * `ResolvedBaseline.artifactFor` has no version dimension: it answers "this
 * baseline's image for this target", so asking a baseline for an artifact never
 * checks that the baseline installs the version you wanted. Comparing against
 * `installTarget` is what stops a mismatched pin quietly handing over the wrong
 * build — the same guard `planRollback` applies to a firmware artifact, for the
 * same reason.
 */

import type { ArtifactRef } from './types.js';
import type { ResolvedBaseline } from './resolve.js';

/** A pinned build: the bytes to fetch, and the version they are claimed to be. */
export interface PinnedArtifact {
  readonly artifact: ArtifactRef;
  readonly version: string;
}

/**
 * The AM32 build the given baseline pins for this ESC, if there is one.
 *
 * On an ESC the wrong build is a solder station, because there is no
 * passthrough recovery for an ESC whose application will not run.
 *
 * Returns nothing rather than guessing when the ESC did not report a name: the
 * name IS the artifact key, so without it heliup has no idea which build this
 * hardware wants. Returns nothing too when the baseline has an artifact but no
 * `am32` install target, or the other way round — an artifact heliup cannot
 * name a version for is one it cannot check afterwards.
 */
export function pinnedAm32For(
  baseline: ResolvedBaseline | undefined,
  escName: string | undefined,
): PinnedArtifact | undefined {
  if (escName === undefined) return undefined;
  if (baseline === undefined) return undefined;
  const version = baseline.installTarget('am32');
  if (version === undefined) return undefined;
  const artifact = baseline.artifactFor('am32', escName);
  if (artifact === undefined) return undefined;
  return { artifact, version };
}
