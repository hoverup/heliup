// SPDX-License-Identifier: GPL-3.0-only

/**
 * Full user-data backup flow for a mounted radio SD card.
 *
 * Collects `/RADIO/`, `/MODELS/`, `/IMAGES/`, `/THEMES/`, and `/WIDGETS/`,
 * computes a deterministic SHA-256 fingerprint over the sorted file list, and
 * appends a `user-data` journal entry to the transmitter's history.
 */

import {
  collectRadioBackup,
  fingerprintRadioUserData,
  formatBytes,
  type Fingerprint,
  type JournalEntry,
  type RadioBackupCollection,
  type Registry,
} from '@heliup/core';
import type { RadioMount } from './radio.js';

export interface BackupRadioSdCardInput {
  readonly mount: RadioMount;
  readonly registry: Registry;
  readonly dirs?: readonly string[];
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (filesRead: number) => void;
  readonly now?: () => Date;
}

export interface RadioSdBackupResult extends RadioBackupCollection {
  readonly sha256: string;
  readonly fingerprint: Fingerprint;
  readonly entry: JournalEntry;
}

export async function backupRadioSdCard(
  input: BackupRadioSdCardInput,
): Promise<RadioSdBackupResult> {
  const log = input.onLog ?? ((): void => undefined);
  const collection = await collectRadioBackup(input.mount.volume, {
    ...(input.dirs !== undefined ? { dirs: input.dirs } : {}),
    ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
  });
  const fingerprint = await fingerprintRadioUserData(collection.files);
  const fileCountLabel = `${collection.files.length} file${collection.files.length === 1 ? '' : 's'}`;
  const sizeLabel = formatBytes(collection.totalBytes);
  const dirsSummary =
    collection.includedDirs.length > 0
      ? collection.includedDirs.map((dir) => `/${dir}/`).join(', ')
      : 'no user-data folders found';
  const note = `SD backup (${fileCountLabel} · ${sizeLabel})`;

  const entry = await input.registry.appendJournal(input.mount.radio.id, {
    device: 'sd',
    facet: 'user-data',
    cause: 'capture',
    provenance: `read off the radio SD card (${dirsSummary})`,
    fingerprint,
    content: { kind: 'none' },
    note,
    ...(input.now !== undefined ? { when: input.now().toISOString() } : {}),
  });

  log(
    `backed up ${fileCountLabel} (${sizeLabel}) from ${dirsSummary} [${fingerprint.hex.slice(0, 12)}]`,
  );
  for (const bad of collection.unreadable) {
    log(`could not read ${bad.path}: ${bad.detail}`);
  }

  return {
    ...collection,
    sha256: fingerprint.hex,
    fingerprint,
    entry,
  };
}
