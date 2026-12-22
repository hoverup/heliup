// SPDX-License-Identifier: GPL-3.0-only

/**
 * Where the BROWSER keeps its artifacts.
 *
 * The deploy pipeline mirrors every redistributable artifact into
 * `artifacts/<sha256><ext>` next to the app — same origin, so no CORS is
 * involved — after verifying its hash against the manifest. That layout exists
 * because a browser cannot fetch a GitHub release from a page it did not come
 * from; it is a workaround for this host, not a fact about the artifact, so it
 * stays here while the integrity claim lives in `@heliup/flows` and is made
 * once for every host.
 */

import { isBrowserFetchable, type ArtifactRef } from '@heliup/core';
import type { ArtifactLocator } from '@heliup/flows';

/**
 * Where to fetch an artifact: its publisher when a browser may read it there,
 * otherwise the app-relative path it is vendored at.
 */
export const vendoredArtifactPath: ArtifactLocator = Object.assign(
  (ref: ArtifactRef): string | undefined => {
    if (ref.url === undefined) return undefined;
    if (isBrowserFetchable(ref.url)) return ref.url;
    const pathname = new URL(ref.url).pathname;
    const dot = pathname.lastIndexOf('.');
    const ext = dot === -1 ? '' : pathname.slice(dot);
    return `artifacts/${ref.sha256.toLowerCase()}${ext}`;
  },
  {
    // The sentence that used to be hard-coded inside `ArtifactMissingError`,
    // returned to the host that can actually say it. `pnpm run dev` does not
    // vendor, and a dev server answers any path under a missing
    // `public/artifacts/` with the app's own index.html and HTTP 200 — which is
    // the exact situation this text is for.
    missingRemedy:
      'The vendored copy has not been built. Run `pnpm --filter @heliup/app run vendor` ' +
      '(or start the bench server with `pnpm --filter @heliup/app run bench`, which does it).',
  },
);
