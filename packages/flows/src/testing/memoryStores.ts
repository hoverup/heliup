// SPDX-License-Identifier: GPL-3.0-only

/**
 * In-memory stores for tests, mirroring `@heliup/core`'s `MemoryRegistryStore`.
 *
 * The browser's stores are IndexedDB and stay in `app/src/registry/`; this
 * package has no DOM, so a flow test that needs somewhere to put a backup needs
 * a store that is nothing but a Map. Deliberately faithful about the two
 * behaviours the flows actually depend on — newest-first ordering, and copying
 * the buffers on the way in so a subarray does not keep its whole backing
 * buffer alive.
 *
 * Excluded from the build, like core's `src/testing/`.
 */

import type { EscBackupStore, StoredEscBackup } from '../registry/escBackups.js';

export class MemoryEscBackupStore implements EscBackupStore {
  private readonly backups = new Map<string, StoredEscBackup>();

  async put(backup: StoredEscBackup): Promise<void> {
    this.backups.set(backup.id, {
      ...backup,
      application: backup.application.slice(),
      settings: backup.settings.slice(),
      nameBlock: backup.nameBlock.slice(),
    });
  }

  async list(aircraftId: string): Promise<StoredEscBackup[]> {
    return [...this.backups.values()]
      .filter((backup) => backup.aircraftId === aircraftId)
      .sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1));
  }

  async get(id: string): Promise<StoredEscBackup | undefined> {
    return this.backups.get(id);
  }
}
