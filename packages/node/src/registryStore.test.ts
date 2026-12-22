// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryRegistryStore, Registry, emptyRegistryDoc } from '@heliup/core';
import { JsonFileRegistryStore, RegistryFileUnreadableError } from './registryStore.js';
import { resolveHome } from './home.js';

const homes: string[] = [];

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'heliup-registry-'));
  homes.push(home);
  return home;
}

afterEach(async () => {
  while (homes.length > 0) await rm(homes.pop()!, { recursive: true, force: true });
});

describe('JsonFileRegistryStore', () => {
  it('reports a home it has never written as empty, not as broken', async () => {
    const store = new JsonFileRegistryStore(await tempHome());
    expect(await store.load()).toBeNull();
  });

  it('round-trips a document through the file', async () => {
    const home = await tempHome();
    const store = new JsonFileRegistryStore(home);
    const registry = await Registry.open(store);
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'cafe0123beef4567deadd00d' });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: '4.5.1', source: 'msp' },
    ]);

    const reopened = await Registry.open(new JsonFileRegistryStore(home));
    const found = reopened.findAircraftByUid('cafe0123beef4567deadd00d');
    expect(found?.devices['fc']?.version).toBe('4.5.1');
  });

  it('behaves the same as the in-memory store the rest of heliup is tested against', async () => {
    const home = await tempHome();
    const disk = new JsonFileRegistryStore(home);
    const memory = new MemoryRegistryStore();
    const doc = emptyRegistryDoc();
    await disk.save(doc);
    await memory.save(doc);
    expect(await disk.load()).toEqual(await memory.load());
  });

  it('leaves no temporary file behind, and writes JSON a human can read', async () => {
    const home = await tempHome();
    const store = new JsonFileRegistryStore(home);
    await store.save(emptyRegistryDoc());
    const entries = await readdir(home);
    expect(entries).toEqual(['registry.json']);
    expect(await readFile(join(home, 'registry.json'), 'utf8')).toMatch(/\n {2}"/);
  });

  // The rule that keeps a mangled file from becoming a deleted fleet: an
  // unreadable document must never be handed to Registry as an empty one,
  // because the next mutation would save the empty one over it.
  it('refuses an unreadable registry rather than substituting an empty fleet', async () => {
    const home = await tempHome();
    await writeFile(join(home, 'registry.json'), '{ this is not json');
    const store = new JsonFileRegistryStore(home);
    await expect(store.load()).rejects.toBeInstanceOf(RegistryFileUnreadableError);
    // ...and the file is still there for the operator to rescue.
    expect(await readFile(join(home, 'registry.json'), 'utf8')).toBe('{ this is not json');
  });

  it('refuses a JSON file that is not an object', async () => {
    const home = await tempHome();
    await writeFile(join(home, 'registry.json'), '["aircraft"]');
    await expect(new JsonFileRegistryStore(home).load()).rejects.toBeInstanceOf(
      RegistryFileUnreadableError,
    );
  });
});

describe('resolveHome', () => {
  it('prefers an explicit --home over everything', () => {
    expect(resolveHome('/tmp/somewhere', { HELIUP_HOME: '/env', XDG_STATE_HOME: '/xdg' })).toBe(
      '/tmp/somewhere',
    );
  });

  it('then HELIUP_HOME, then XDG_STATE_HOME/heliup, then ~/.heliup', () => {
    expect(resolveHome(undefined, { HELIUP_HOME: '/env', XDG_STATE_HOME: '/xdg' })).toBe('/env');
    expect(resolveHome(undefined, { XDG_STATE_HOME: '/xdg' })).toBe('/xdg/heliup');
    expect(resolveHome(undefined, {}, () => '/home/pilot')).toBe('/home/pilot/.heliup');
  });

  // A state directory that moves with the shell's cwd is a fleet that appears
  // empty for no visible reason.
  it('ignores a relative XDG_STATE_HOME rather than resolving it against cwd', () => {
    expect(resolveHome(undefined, { XDG_STATE_HOME: 'state' }, () => '/home/pilot')).toBe(
      '/home/pilot/.heliup',
    );
  });
});
