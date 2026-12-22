// SPDX-License-Identifier: GPL-3.0-only

import type { RegistryDoc } from './types.js';

/**
 * Whole-document persistence for the registry. Browser builds implement this
 * over IndexedDB, the desktop build over plain JSON files; the registry only
 * ever loads once and saves after each mutation.
 */
export interface RegistryStore {
  load(): Promise<RegistryDoc | null>;
  save(doc: RegistryDoc): Promise<void>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryRegistryStore implements RegistryStore {
  private doc: RegistryDoc | null = null;

  async load(): Promise<RegistryDoc | null> {
    return this.doc === null ? null : clone(this.doc);
  }

  async save(doc: RegistryDoc): Promise<void> {
    this.doc = clone(doc);
  }
}
