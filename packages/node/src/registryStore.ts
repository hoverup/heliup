// SPDX-License-Identifier: GPL-3.0-only

/**
 * The fleet registry as one JSON file, written atomically.
 *
 * `RegistryStore` is two methods for a reason: `Registry` loads the whole
 * document once and saves the whole document after every mutation, so a store
 * only has to answer "what was there" and "this is what there is now". The
 * browser answers with one IndexedDB key; a host with a filesystem answers with
 * one file, which has the pleasant property that an operator can read it, copy
 * it to another machine, or put it in a git repository.
 *
 * Two rules, and both of them are about not losing a fleet.
 *
 * **The write is atomic.** A temporary file in the SAME directory, then
 * `rename`, which is atomic on every filesystem heliup can reasonably expect.
 * A registry holds settings snapshots — years of swashplate geometry that exist
 * nowhere else, because their source of truth is the device — so a half-written
 * `registry.json` from a power cut mid-save is the exact data loss heliup is
 * built to prevent. The old document survives until the new one is complete.
 *
 * **An unreadable document is an ERROR, never an empty fleet.** A store that
 * shrugged and returned `null` on a parse failure would hand `Registry` a blank
 * document, and the very next mutation would save it over the file — turning a
 * recoverable "somebody's editor mangled the JSON" into an unrecoverable "your
 * snapshots are gone". Missing is not the same as unreadable, and only the
 * first one is `null`.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { RegistryDoc, RegistryStore } from '@heliup/core';
import { registryPath } from './home.js';

export class RegistryFileUnreadableError extends Error {
  constructor(file: string, cause: string) {
    super(
      `${file} exists but heliup cannot read it as a registry (${cause}). ` +
        'Nothing has been changed. Move that file aside to start a fresh fleet — it holds ' +
        'every settings snapshot heliup has taken, so copy it somewhere first.',
    );
    this.name = 'RegistryFileUnreadableError';
  }
}

export class JsonFileRegistryStore implements RegistryStore {
  readonly file: string;

  constructor(home: string) {
    this.file = registryPath(home);
  }

  async load(): Promise<RegistryDoc | null> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new RegistryFileUnreadableError(
        this.file,
        error instanceof Error ? error.message : String(error),
      );
    }
    // Shape-checked only as far as `Registry.open` needs to not crash on it.
    // Deeper validation belongs to the registry, which owns the schema; what
    // this must not do is quietly substitute an empty fleet for a real one.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RegistryFileUnreadableError(this.file, 'the file is not a JSON object');
    }
    return parsed as RegistryDoc;
  }

  async save(doc: RegistryDoc): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    // Same directory, so the rename is a rename and not a cross-device copy —
    // which would not be atomic and would defeat the whole point.
    const temporary = join(dirname(this.file), `.registry.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
