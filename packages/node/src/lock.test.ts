// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '@heliup/core';
import { HomeLockedError, lockPath, withHomeLock } from './lock.js';
import { JsonFileRegistryStore } from './registryStore.js';

const homes: string[] = [];

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'heliup-lock-'));
  homes.push(home);
  return home;
}

afterEach(async () => {
  while (homes.length > 0) await rm(homes.pop()!, { recursive: true, force: true });
});

describe('withHomeLock', () => {
  it('creates the home, holds the lock for the body, and releases it after', async () => {
    const home = join(await tempHome(), 'nested');
    const seen = await withHomeLock(home, async () => existsSync(lockPath(home)));
    expect(seen).toBe(true);
    expect(existsSync(lockPath(home))).toBe(false);
  });

  it('releases the lock when the body throws', async () => {
    const home = await tempHome();
    await expect(
      withHomeLock(home, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(existsSync(lockPath(home))).toBe(false);
  });

  it('records who holds it, so the loser gets a message it can act on', async () => {
    const home = await tempHome();
    await withHomeLock(
      home,
      async () => {
        const record = JSON.parse(await readFile(lockPath(home), 'utf8')) as Record<string, unknown>;
        expect(record['pid']).toBe(process.pid);
        expect(record['command']).toBe('detect');
      },
      { command: 'detect' },
    );
  });

  // A REFUSAL, not a wait-forever and not an override: nothing was written, so
  // the caller exits 3.
  it('refuses when another live process holds the lock', async () => {
    const home = await tempHome();
    await writeFile(
      lockPath(home),
      JSON.stringify({ pid: process.pid, at: '2026-08-06T00:00:00Z', command: 'scan esc' }),
    );
    const error = await withHomeLock(home, async () => 'ran', { waitMs: 0 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HomeLockedError);
    expect((error as Error).message).toContain('Nothing was written');
    expect((error as Error).message).toContain('scan esc');
  });

  // So a crashed command does not leave heliup unusable until somebody finds
  // and deletes a dotfile.
  it('reclaims a lock left by a process that is gone', async () => {
    const home = await tempHome();
    // Pid 0x7fffffff is above every default pid_max; nothing can be running there.
    await writeFile(lockPath(home), JSON.stringify({ pid: 2147483647, at: 'then', command: 'x' }));
    expect(await withHomeLock(home, async () => 'ran', { waitMs: 0 })).toBe('ran');
  });

  // The bug the lock exists for: two invocations each load the whole document,
  // each mutate their own copy, and the second save loses the first's aircraft.
  it('serialises load/mutate/save, so a concurrent invocation cannot lose an aircraft', async () => {
    const home = await tempHome();
    const add = (uid: string): Promise<void> =>
      withHomeLock(home, async () => {
        const registry = await Registry.open(new JsonFileRegistryStore(home));
        await registry.upsertAircraft({ stm32Uid: uid });
      });

    await Promise.all([add('aaaa0000aaaa0000aaaa0000'), add('bbbb1111bbbb1111bbbb1111')]);

    const registry = await Registry.open(new JsonFileRegistryStore(home));
    expect(registry.listAircraft().map((a) => a.stm32Uid).sort()).toEqual([
      'aaaa0000aaaa0000aaaa0000',
      'bbbb1111bbbb1111bbbb1111',
    ]);
  });
});
