// SPDX-License-Identifier: GPL-3.0-only

/**
 * Pure queries over the library — the same shape as `journal/journal.ts`:
 * mutation lives on `Registry` (the one owner of the persisted document), and
 * these are functions any surface can call over data it already holds.
 */

import type { ComponentId } from '../devices.js';
import type { ResolvedManifest } from '../manifest/resolve.js';
import {
  sameLibraryClass,
  type LibraryClass,
  type LibraryDoc,
  type LibraryEntry,
} from './types.js';

export interface LibraryFilter {
  readonly component?: ComponentId;
  readonly targetKey?: string;
}

/** Stored entries, newest first, optionally narrowed by class. */
export function libraryEntriesOf(
  library: LibraryDoc | undefined,
  filter: LibraryFilter = {},
): readonly LibraryEntry[] {
  if (library === undefined) return [];
  return library.entries
    .filter(
      (entry) =>
        (filter.component === undefined || entry.deviceClass.component === filter.component) &&
        (filter.targetKey === undefined || entry.deviceClass.targetKey === filter.targetKey),
    )
    .slice()
    .reverse();
}

/** The entry holding this hash, or undefined — the dedupe lookup. */
export function libraryEntryByHash(
  library: LibraryDoc | undefined,
  sha256: string,
): LibraryEntry | undefined {
  const key = sha256.toLowerCase();
  return library?.entries.find((entry) => entry.sha256 === key);
}

/**
 * The manifest's artifacts AS LIBRARY ENTRIES — a live VIEW, derived on
 * demand and never persisted.
 *
 * The manifest stays the knowledge base: these entries are hash-pinned refs
 * whose bytes heliup can always re-fetch and verify (upstream SOT — the ref is
 * enough), so storing them in the index would only create a copy that goes
 * stale when the manifest moves. Two baselines pinning the same artifact yield
 * ONE entry (content-addressing again), annotated with the first baseline
 * seen — the entry is about the bytes, not about who pins them.
 *
 * Board configs are deliberately NOT in the view: they are the second artifact
 * dimension on a component — text spliced INTO an image, never an image
 * anything flashes on its own — so listing them as writable firmware would
 * offer an operation that does not exist.
 */
export function manifestLibraryEntries(manifest: ResolvedManifest): readonly LibraryEntry[] {
  const entries: LibraryEntry[] = [];
  const byHash = new Map<string, LibraryEntry>();
  for (const baseline of manifest.baselines) {
    const artifacts = baseline.def.artifacts;
    if (artifacts === undefined) continue;
    for (const [component, componentArtifacts] of Object.entries(artifacts) as [
      ComponentId,
      { targets: Readonly<Record<string, { sha256: string; url?: string }>> },
    ][]) {
      for (const [targetKey, ref] of Object.entries(componentArtifacts.targets)) {
        const sha256 = ref.sha256.toLowerCase();
        if (byHash.has(sha256)) continue;
        const version = baseline.installTarget(component);
        const entry: LibraryEntry = {
          id: `manifest:${baseline.id}:${component}/${targetKey}`,
          deviceClass: { component, targetKey },
          sha256,
          bytes: (ref as { sizeBytes?: number }).sizeBytes ?? 0,
          label: fileNameOf(ref.url) ?? `${component} ${targetKey}`,
          ...(version !== undefined ? { version } : {}),
          note: `pinned by ${baseline.id}`,
          provenance: { kind: 'manifest', ...(ref.url !== undefined ? { url: ref.url } : {}) },
        };
        byHash.set(sha256, entry);
        entries.push(entry);
      }
    }
  }
  return entries;
}

/**
 * The whole library one surface should show: the manifest view first (the
 * versions heliup would install), then everything stored. A stored entry whose
 * hash matches a manifest pin is the same bytes and is folded into the
 * manifest entry — the view says where the bytes are ALSO held rather than
 * listing one image twice.
 */
export function libraryView(
  manifest: ResolvedManifest,
  library: LibraryDoc | undefined,
): readonly LibraryEntry[] {
  const view = [...manifestLibraryEntries(manifest)];
  const pinned = new Set(view.map((entry) => entry.sha256));
  for (const entry of libraryEntriesOf(library)) {
    if (!pinned.has(entry.sha256)) view.push(entry);
  }
  return view;
}

/** Entries usable for one class, view and stored alike. */
export function libraryEntriesForClass(
  manifest: ResolvedManifest,
  library: LibraryDoc | undefined,
  deviceClass: LibraryClass,
): readonly LibraryEntry[] {
  return libraryView(manifest, library).filter((entry) =>
    sameLibraryClass(entry.deviceClass, deviceClass),
  );
}

function fileNameOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const tail = url.split('/').at(-1);
  return tail === undefined || tail === '' ? undefined : decodeURIComponent(tail);
}
