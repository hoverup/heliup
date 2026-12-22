// SPDX-License-Identifier: GPL-3.0-only

/**
 * Minimal filesystem view of a radio SD card, implementable over the File
 * System Access API (browser) or plain fs (Tauri/node). Paths are
 * '/'-separated and relative to the volume root.
 */

export interface SdEntry {
  readonly name: string;
  readonly kind: 'file' | 'dir';
}

export interface SdVolume {
  list(path: string): Promise<SdEntry[]>;
  read(path: string): Promise<Uint8Array>;
  /** Creates missing parent directories. */
  write(path: string, data: Uint8Array): Promise<void>;
  mkdirp(path: string): Promise<void>;
  /** Removes a file, or a directory recursively. */
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}
