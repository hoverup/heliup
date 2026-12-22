// SPDX-License-Identifier: GPL-3.0-only

/**
 * An advisory lock over a heliup home, held for the length of any command that
 * writes to it.
 *
 * ## Why a browser did not need one and a CLI does
 *
 * `Registry` loads the whole document once and saves the whole document after
 * every mutation. In the browser that is safe by construction: IndexedDB gives
 * one transaction at a time and there is one tab holding one registry. A CLI
 * has neither guarantee. Two invocations against one home — a `detect` in one
 * terminal, a `scan esc` in another, or the same command run twice from a
 * script — each load the document, each mutate their own copy, and the second
 * `save` writes a whole document that never saw the first one's aircraft. The
 * write is atomic (see `JsonFileRegistryStore`), so nothing is corrupted; an
 * aircraft, or a snapshot, is simply gone. That is the worst kind of data loss
 * heliup can suffer quietly.
 *
 * So the whole load/mutate/save span is serialised, not the save.
 *
 * ## It is advisory, and it says so
 *
 * `O_EXCL` file creation is the portable primitive that works on every
 * filesystem heliup might find a home on, including ones where `flock` is a
 * no-op. It protects heliup from heliup. It does not protect the file from
 * anything else, and nothing here pretends otherwise.
 *
 * **A held lock is a REFUSAL, never a wait-forever and never an override.** The
 * caller gets an error naming the file and the process holding it, and exits 3
 * — nothing was written. There is no flag to ignore it: the whole argument for
 * the lock is the one case where ignoring it loses an aircraft.
 */

import { open, readFile, rm } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class HomeLockedError extends Error {
  constructor(
    readonly lockFile: string,
    detail: string,
  ) {
    super(
      `another heliup command is using ${lockFile.replace(/\/\.lock$/, '')} (${detail}). ` +
        'Nothing was written. Wait for it to finish and run this again — if that process is ' +
        `gone, delete ${lockFile}.`,
    );
    this.name = 'HomeLockedError';
  }
}

interface LockRecord {
  readonly pid: number;
  readonly at: string;
  readonly command: string;
}

export function lockPath(home: string): string {
  return join(home, '.lock');
}

/** Is the process that wrote this lock still running? */
function stillRunning(pid: number): boolean {
  try {
    // Signal 0 does not deliver anything; it only asks whether the process
    // exists and is signallable. EPERM means it exists and is not ours, which
    // still counts as running.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function describeHolder(file: string): Promise<string> {
  try {
    const record = JSON.parse(await readFile(file, 'utf8')) as Partial<LockRecord>;
    const pid = typeof record.pid === 'number' ? record.pid : undefined;
    const parts = [
      pid !== undefined ? `pid ${pid}` : 'unknown pid',
      typeof record.command === 'string' ? `heliup ${record.command}` : undefined,
      typeof record.at === 'string' ? `since ${record.at}` : undefined,
    ].filter((part): part is string => part !== undefined);
    return parts.join(', ');
  } catch {
    // An unreadable or half-written lock file is still a lock file.
    return 'the lock file is unreadable';
  }
}

export interface LockOptions {
  /** What the lock file records as the holder, for the message the loser sees. */
  readonly command?: string;
  /** How long to keep trying before refusing. */
  readonly waitMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Long enough that a quick command finishing does not make the next one fail,
 * short enough that an operator is told rather than left watching a cursor.
 * Waiting out a `snapshot capture` is explicitly NOT the goal — that takes half
 * a minute, and a refusal naming the holder is a better answer than a hang.
 */
const DEFAULT_WAIT_MS = 2_000;
const POLL_MS = 50;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Run `body` holding the home's lock, releasing it however `body` ends.
 *
 * A lock left behind by a process that has since died is reclaimed ONCE, and
 * only after confirming the recorded pid is not running. Pid reuse makes that
 * imperfect, which is why it is not the primary mechanism: it exists so a
 * crashed command does not require the operator to delete a file before heliup
 * works again.
 */
export async function withHomeLock<T>(
  home: string,
  body: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  mkdirSync(home, { recursive: true });
  const file = lockPath(home);
  const sleep = options.sleep ?? wait;
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  let reclaimed = false;

  for (;;) {
    try {
      const handle = await open(file, 'wx');
      const record: LockRecord = {
        pid: process.pid,
        at: new Date().toISOString(),
        command: options.command ?? 'unknown',
      };
      await handle.writeFile(JSON.stringify(record));
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!reclaimed) {
        reclaimed = true;
        const holder = await readHolderPid(file);
        if (holder !== undefined && !stillRunning(holder)) {
          await rm(file, { force: true });
          continue;
        }
      }
      if (Date.now() >= deadline) throw new HomeLockedError(file, await describeHolder(file));
      await sleep(POLL_MS);
    }
  }

  try {
    return await body();
  } finally {
    await rm(file, { force: true });
  }
}

async function readHolderPid(file: string): Promise<number | undefined> {
  try {
    const record = JSON.parse(await readFile(file, 'utf8')) as Partial<LockRecord>;
    return typeof record.pid === 'number' ? record.pid : undefined;
  } catch {
    return undefined;
  }
}
