// SPDX-License-Identifier: GPL-3.0-only

/**
 * ESC firmware backups AS JOURNAL ENTRIES — the read-through shim that absorbs
 * the per-host backup stores into the registry's journal.
 *
 * A backup was always two facts about one device at one moment: the
 * application region (the `esc-N` firmware facet) and the settings page (its
 * settings facet). This store records exactly that — two entries per backup,
 * the sidecar riding the firmware entry verbatim so one entry reconstructs
 * the whole `StoredEscBackup` — with the bytes in the host's content-addressed
 * {@link ByteStore}, stored once however many backups share them.
 *
 * ## The old store stays readable, and migrates itself
 *
 * Backups taken before the journal existed sit in the host's legacy store
 * (IndexedDB in the browser, `<home>/esc-backups/` in a process). On first
 * use this store adopts them — same id, same time, same bytes — and the id
 * check makes that idempotent. Until (and in case) migration has run, `list`
 * and `get` still consult the legacy store, so no backup is ever invisible
 * merely because it is old.
 *
 * ## Loud, like everything between a flash and "no way back"
 *
 * `updateEscFirmware` treats a failed save as a reason not to flash at all,
 * and this store keeps that promise transitive: a byte-store put that cannot
 * be read back, a hash that does not match the sidecar's, a journal append
 * that fails — every one of them throws before the flash may start.
 */

import {
  escApplicationFingerprint,
  fingerprintEscSettings,
  type ByteStore,
  type JournalEntry,
  type JournalEscBackupMeta,
  type Registry,
} from '@heliup/core';
import type { EscBackupStore, StoredEscBackup } from './escBackups.js';

export class EscBackupJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EscBackupJournalError';
  }
}

export interface JournalEscBackupStoreOptions {
  /**
   * The registry, possibly not open yet — a browser wires its stores at module
   * scope while the registry opens asynchronously, so a provider is accepted
   * and resolved at first use.
   */
  readonly registry: Registry | (() => Promise<Registry>);
  readonly bytes: ByteStore;
  /** The host's pre-journal store, read for old backups and migrated from. */
  readonly legacy?: EscBackupStore;
  /**
   * ALSO write every backup here, before the journal sees it. This is not a
   * second record — it is the operator-recoverable EXPORT copy: node's
   * plain-file store lays a backup out as `application.bin` + sidecar so an
   * operator whose heliup install is gone can still write it back with the
   * AM32 configurator, and a recovery path that needs heliup to work is not
   * much of a recovery path. Content-addressed objects cannot serve that. A
   * mirrored copy the journal failed to record is adopted by the next
   * migration pass, so the two cannot drift apart.
   */
  readonly mirror?: EscBackupStore;
  /** Optional diagnostic sink for non-fatal legacy migration warnings. */
  readonly onLog?: (message: string) => void;
}

export class JournalEscBackupStore implements EscBackupStore {
  private migrated: Promise<void> | undefined;

  constructor(private readonly options: JournalEscBackupStoreOptions) {}

  async put(backup: StoredEscBackup): Promise<void> {
    const registry = await this.registry();
    await this.tryMigrate(registry);
    // Export copy first: if the journal append then fails, the flash is still
    // refused (this throw propagates), and the copy that DID land is adopted
    // by the next migration pass rather than lost.
    await this.options.mirror?.put(backup);
    await this.append(registry, backup);
  }

  /** Every backup for one aircraft, newest first. */
  async list(aircraftId: string): Promise<StoredEscBackup[]> {
    const registry = await this.registry();
    await this.tryMigrate(registry);
    const backups: StoredEscBackup[] = [];
    const seen = new Set<string>();
    for (const entry of registry.journalEntries(aircraftId)) {
      const meta = entry.escBackup;
      if (meta === undefined || seen.has(meta.id)) continue;
      seen.add(meta.id);
      const backup = await this.reconstruct(aircraftId, entry, meta);
      if (backup !== undefined) backups.push(backup);
    }
    // Belt and braces for a legacy store the migration could not fully adopt:
    // an old backup must never be invisible merely because it is old.
    for (const backup of (await this.options.legacy?.list(aircraftId)) ?? []) {
      if (!seen.has(backup.id)) backups.push(backup);
    }
    return backups.sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1));
  }

  async get(id: string): Promise<StoredEscBackup | undefined> {
    const registry = await this.registry();
    await this.tryMigrate(registry);
    for (const aircraft of registry.listAircraft()) {
      for (const entry of registry.journalEntries(aircraft.id)) {
        const meta = entry.escBackup;
        if (meta?.id !== id) continue;
        const backup = await this.reconstruct(aircraft.id, entry, meta);
        if (backup !== undefined) return backup;
      }
    }
    return this.options.legacy?.get(id);
  }

  /**
   * Adopt every legacy backup for machines the registry knows. Runs once per
   * instance, idempotent across instances (matched by backup id), and safe to
   * call again after failure. Exposed so a host can migrate eagerly at
   * startup rather than on first use.
   */
  async migrateLegacy(): Promise<number> {
    const registry = await this.registry();
    let adopted = 0;
    const legacy = this.options.legacy;
    if (legacy === undefined) return 0;
    for (const aircraft of registry.listAircraft()) {
      const journalled = new Set(
        registry
          .journalEntries(aircraft.id)
          .map((entry) => entry.escBackup?.id)
          .filter((id): id is string => id !== undefined),
      );
      for (const backup of await legacy.list(aircraft.id)) {
        if (journalled.has(backup.id)) continue;
        await this.append(registry, backup);
        adopted += 1;
      }
    }
    return adopted;
  }

  private async registry(): Promise<Registry> {
    const source = this.options.registry;
    return typeof source === 'function' ? source() : source;
  }

  private async tryMigrate(registry: Registry): Promise<void> {
    try {
      await this.migrate(registry);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.onLog?.(`ESC backup legacy migration failed: ${detail}`);
    }
  }

  private migrate(_registry: Registry): Promise<void> {
    this.migrated ??= this.migrateLegacy().then(
      () => undefined,
      (error) => {
        // Next call retries rather than caching a failure forever.
        this.migrated = undefined;
        throw error;
      },
    );
    return this.migrated;
  }

  private async append(registry: Registry, backup: StoredEscBackup): Promise<void> {
    const applicationSha = await this.options.bytes.put(backup.application);
    if (applicationSha !== backup.sha256.toLowerCase()) {
      throw new EscBackupJournalError(
        `the application bytes hash to ${applicationSha.slice(0, 12)}… but the backup records ` +
          `${backup.sha256.slice(0, 12)}… — refusing to store a copy that contradicts itself`,
      );
    }
    const settingsSha = await this.options.bytes.put(backup.settings);
    const nameBlockSha = await this.options.bytes.put(backup.nameBlock);
    const meta: JournalEscBackupMeta = {
      id: backup.id,
      escIndex: backup.escIndex,
      startAddress: backup.startAddress,
      signature: backup.signature,
      ...(backup.mcu !== undefined ? { mcu: backup.mcu } : {}),
      ...(backup.escName !== undefined ? { escName: backup.escName } : {}),
      ...(backup.version !== undefined ? { version: backup.version } : {}),
      sha256: applicationSha,
      settingsSha256: settingsSha,
      nameBlockSha256: nameBlockSha,
    };
    const device = `esc-${backup.escIndex}` as const;
    await registry.appendJournal(backup.aircraftId, {
      device,
      facet: 'firmware',
      cause: 'capture',
      provenance:
        'the application region read back off the ESC over the 4-way interface, before a write',
      fingerprint: escApplicationFingerprint({
        sha256: applicationSha,
        bytes: backup.application.length,
        startAddress: backup.startAddress,
      }),
      content: { kind: 'bytes', sha256: applicationSha, bytes: backup.application.length },
      ...(backup.version !== undefined ? { version: backup.version } : {}),
      escBackup: meta,
      when: backup.takenAt,
    });
    await registry.appendJournal(backup.aircraftId, {
      device,
      facet: 'settings',
      cause: 'capture',
      provenance: 'the settings page read back off the ESC, before a write',
      fingerprint: await fingerprintEscSettings(backup.settings),
      content: { kind: 'bytes', sha256: settingsSha, bytes: backup.settings.length },
      note: `taken with firmware backup ${backup.id}`,
      when: backup.takenAt,
    });
  }

  private async reconstruct(
    aircraftId: string,
    entry: JournalEntry,
    meta: JournalEscBackupMeta,
  ): Promise<StoredEscBackup | undefined> {
    const application = await this.options.bytes.get(meta.sha256);
    const settings = await this.options.bytes.get(meta.settingsSha256);
    const nameBlock = await this.options.bytes.get(meta.nameBlockSha256);
    if (application === undefined || settings === undefined || nameBlock === undefined) {
      // The entry survives (append-only); the bytes may still be in the
      // legacy store this journal adopted the record from.
      return this.options.legacy?.get(meta.id);
    }
    return {
      id: meta.id,
      aircraftId,
      escIndex: meta.escIndex,
      takenAt: entry.when,
      startAddress: meta.startAddress,
      signature: meta.signature,
      ...(meta.mcu !== undefined ? { mcu: meta.mcu } : {}),
      ...(meta.escName !== undefined ? { escName: meta.escName } : {}),
      ...(meta.version !== undefined ? { version: meta.version } : {}),
      sha256: meta.sha256,
      application,
      settings,
      nameBlock,
    };
  }
}
