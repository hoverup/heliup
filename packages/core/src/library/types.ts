// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE LIBRARY: every image heliup can write, in one classed index.
 *
 * `docs/data-model.md` §2 names firmware's homelessness as one of the seven
 * faults: manifest artifacts resolved through baselines, operator files lived
 * in a folder handle, ESC backups lived in a third store, and the "Firmware
 * files" zone was the UI faithfully rendering that. The library is the home —
 * ONE index, keyed by DEVICE CLASS, with three entry provenances behind one
 * shape:
 *
 *  - **manifest artifacts** — hash-pinned refs. NEVER STORED in the index:
 *    upstream SOT means the manifest is the copy, so they are a live VIEW
 *    derived from the manifest on demand ({@link manifestLibraryEntries}).
 *    Persisting them would be a cache of the knowledge base that goes stale
 *    the moment the manifest moves.
 *  - **operator files** — hash computed on import, class detected from the
 *    image where possible, else asked. The bytes go into the host's
 *    content-addressed `ByteStore` (the journal's store — the library and the
 *    journal share it by design).
 *  - **promoted backups** — a journal firmware entry promoted into the
 *    library. The bytes are already in the byte store, so promotion is an
 *    INDEX ENTRY, not a copy: the entry points at the same hash.
 *
 * ## The identity is the hash
 *
 * Entries are content-addressed like everything else around the journal:
 * `sha256` of the image bytes is the entry's identity, and the index holds one
 * entry per hash. Importing a file whose hash is already indexed is the same
 * entry observed twice, and the API says so (`existed: true`) rather than
 * storing a duplicate.
 *
 * ## The class key
 *
 * `(component, targetKey)` — and the target key is NOT an MCU by definition,
 * it is whatever names the thing being written, per the artifact rule:
 * `rotorflight` keys on the MCU (`STM32F405`), `am32` on the ESC's OWN
 * firmware name (`GOOSKY_3S_F421`), `elrs` on the receiver target. The class
 * is knowledge for matching an image to a device, never a verdict: a flash
 * still goes through the same gates (`applyBoardConfig`, `planAm32Flash`)
 * whatever the index says.
 */

import type { ComponentId, DeviceId } from '../devices.js';

/**
 * The device class an image is for: which component's firmware, and which
 * concrete target of it — see the module note for what a target key names.
 */
export interface LibraryClass {
  readonly component: ComponentId;
  readonly targetKey: string;
}

/** The class as one string, for display and for keyed lookups: `am32/GOOSKY_3S_F421`. */
export function libraryClassKey(deviceClass: LibraryClass): string {
  return `${deviceClass.component}/${deviceClass.targetKey}`;
}

export function sameLibraryClass(a: LibraryClass, b: LibraryClass): boolean {
  return a.component === b.component && a.targetKey === b.targetKey;
}

/**
 * How an entry's bytes came to heliup — and, implicitly, where they live now.
 *
 * `manifest` entries are refs (re-fetchable, upstream SOT — never persisted in
 * the index, see the module note); the other two have their bytes in the
 * host's `ByteStore` under the entry's own hash.
 */
export type LibraryProvenance =
  | { readonly kind: 'manifest'; readonly url?: string }
  | { readonly kind: 'operator-file'; readonly fileName: string }
  | {
      readonly kind: 'promoted-backup';
      /** The machine whose journal the promoted entry lives in. */
      readonly machineId: string;
      /** The device the bytes were read off. */
      readonly device: DeviceId;
      /** The journal entry this promotion points at — promotion is an index entry, not a copy. */
      readonly journalEntryId: string;
    };

export interface LibraryEntry {
  readonly id: string;
  readonly deviceClass: LibraryClass;
  /** sha256 of the image bytes — THE entry's identity. The index dedupes on it. */
  readonly sha256: string;
  readonly bytes: number;
  /**
   * Where the image says it belongs (Intel HEX carries one; a raw `.bin` does
   * not, and no address is invented for it — the flash flow that consumes it
   * decides, exactly as it does for a file the operator names directly).
   */
  readonly startAddress?: number;
  /**
   * When the entry joined the index. Absent on manifest VIEW entries — the
   * manifest is knowledge, not a record of an import, and inventing a moment
   * for it would dress the view up as a stored fact.
   */
  readonly addedAt?: string;
  /** Operator-facing name: a filename, an artifact filename, a backup's label. */
  readonly label: string;
  /**
   * The version this image installs, WHERE ONE IS TRUSTWORTHY. A manifest
   * entry's comes from the pin; an imported file's comes from its filename
   * (stated, not measured); a local build carries none, because a build
   * reports whatever its source tree says.
   */
  readonly version?: string;
  readonly note?: string;
  readonly provenance: LibraryProvenance;
}

/** The library index as persisted on the registry document. */
export interface LibraryDoc {
  entries: LibraryEntry[];
}

export function emptyLibraryDoc(): LibraryDoc {
  return { entries: [] };
}
