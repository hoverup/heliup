// SPDX-License-Identifier: GPL-3.0-only

/**
 * The settings that go with an AM32 image, for one ESC position.
 *
 * Looked up the same way the image is: through the baseline that INSTALLS the
 * version being written (`baselineInstalling`, so the wrong-template artifact
 * bug has no route here either), then by the ESC's own firmware name — the
 * artifact key, which a flash reads off the image's name block — then by
 * motor output. Anything that does not match exactly returns undefined: a
 * setting is a change to how a motor behaves, so it is never borrowed from a
 * neighbouring version, name or position.
 */

import type { ResolvedManifest } from './resolve.js';
import type { EscSettingsBundle } from './types.js';

export function escSettingsFor(
  manifest: ResolvedManifest,
  query: {
    /** The AM32 version being written. */
    readonly version: string;
    /** The image's own firmware name, e.g. `GOOSKY_3S_F421`. */
    readonly target: string;
    readonly escIndex: number;
    /** The template the intent came from, to order the search. */
    readonly hintId?: string;
  },
): EscSettingsBundle | undefined {
  const artifact = manifest.artifactForVersion('am32', query.version, query.target, query.hintId);
  return artifact?.escSettings?.find((bundle) => bundle.escIndex === query.escIndex);
}
