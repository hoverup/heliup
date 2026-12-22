// SPDX-License-Identifier: GPL-3.0-only

/**
 * Persisted ESC firmware backups — what one IS, and what a store of them has
 * to be able to do.
 *
 * Deliberately its own store rather than a field on the registry document. A
 * settings snapshot is text an operator might read; an ESC backup is 27 KB of
 * binary per ESC that exists for exactly one purpose — putting an ESC back the
 * way it was. Keeping them apart means the registry stays small enough to load
 * on every page view, and a backup can be deleted without touching fleet state.
 *
 * The store is what stands between "the flash went wrong" and "the flash went
 * wrong and I have no way back", so a write that fails must be loud:
 * `updateEscFirmware` treats a failed save as a reason not to flash at all.
 *
 * **AN INTERFACE, NOT AN IMPLEMENTATION.** The one implementation heliup ships
 * is IndexedDB (`app/src/registry/escBackups.ts`) and it cannot leave the
 * browser, while every flow that takes a backup is host-free. So the flows take
 * this shape and the browser supplies it; a CLI writes files.
 */

export interface StoredEscBackup {
  readonly id: string;
  readonly aircraftId: string;
  readonly escIndex: number;
  readonly takenAt: string;
  readonly startAddress: number;
  readonly signature: number;
  readonly mcu?: string;
  /** The ESC's own firmware name, when it was readable. */
  readonly escName?: string;
  readonly version?: string;
  /** sha256 of `application`, so a restore can be checked against the log. */
  readonly sha256: string;
  readonly application: Uint8Array;
  readonly settings: Uint8Array;
  readonly nameBlock: Uint8Array;
}

export interface EscBackupStore {
  put(backup: StoredEscBackup): Promise<void>;
  /** Every backup for one aircraft, newest first. */
  list(aircraftId: string): Promise<StoredEscBackup[]>;
  get(id: string): Promise<StoredEscBackup | undefined>;
}
