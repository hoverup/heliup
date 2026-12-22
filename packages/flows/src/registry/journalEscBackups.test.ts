// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryByteStore,
  MemoryRegistryStore,
  Registry,
  sha256Hex,
} from '@heliup/core';
import { MemoryEscBackupStore } from '../testing/memoryStores.js';
import { EscBackupJournalError, JournalEscBackupStore } from './journalEscBackups.js';
import type { StoredEscBackup } from './escBackups.js';

async function bench() {
  const store = new MemoryRegistryStore();
  const registry = await Registry.open(store);
  const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
  const bytes = new MemoryByteStore();
  const legacy = new MemoryEscBackupStore();
  const backups = new JournalEscBackupStore({ registry, bytes, legacy });
  return { store, registry, aircraft, bytes, legacy, backups };
}

async function aBackup(
  aircraftId: string,
  overrides: Partial<StoredEscBackup> = {},
): Promise<StoredEscBackup> {
  const application = overrides.application ?? new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  return {
    id: 'esc0-2026-08-07T10-00-00-000Z',
    aircraftId,
    escIndex: 0,
    takenAt: '2026-08-07T10:00:00.000Z',
    startAddress: 0x1000,
    signature: 0x1f06,
    mcu: 'F421',
    escName: 'GOOSKY_3S_F421',
    version: '2.20',
    sha256: await sha256Hex(application),
    application,
    settings: new Uint8Array(1024).fill(0x55),
    nameBlock: new Uint8Array(32).fill(0x41),
    ...overrides,
  };
}

describe('JournalEscBackupStore', () => {
  it('put appends a firmware entry and a settings entry, and round-trips byte-exact', async () => {
    const { registry, aircraft, backups } = await bench();
    const backup = await aBackup(aircraft.id);
    await backups.put(backup);

    const firmware = registry.journalEntries(aircraft.id, {
      device: 'esc-0',
      facet: 'firmware',
    });
    const settings = registry.journalEntries(aircraft.id, {
      device: 'esc-0',
      facet: 'settings',
    });
    expect(firmware).toHaveLength(1);
    expect(settings).toHaveLength(1);
    expect(firmware[0]?.cause).toBe('capture');
    expect(firmware[0]?.when).toBe(backup.takenAt);
    expect(firmware[0]?.fingerprint.subject).toBe('esc-application');
    expect(firmware[0]?.fingerprint.evidence).toBe('read-back');
    expect(firmware[0]?.escBackup?.id).toBe(backup.id);
    expect(firmware[0]?.version).toBe('2.20');
    expect(settings[0]?.fingerprint.subject).toBe('esc-settings');

    const got = await backups.get(backup.id);
    expect(got).toBeDefined();
    expect(got?.application).toEqual(backup.application);
    expect(got?.settings).toEqual(backup.settings);
    expect(got?.nameBlock).toEqual(backup.nameBlock);
    expect(got?.escName).toBe('GOOSKY_3S_F421');
    expect(got?.takenAt).toBe(backup.takenAt);
    expect(got?.startAddress).toBe(0x1000);
    expect(got?.signature).toBe(0x1f06);

    const listed = await backups.list(aircraft.id);
    expect(listed.map((entry) => entry.id)).toEqual([backup.id]);
  });

  it('content-addresses: two backups of an unchanged ESC store the bytes once', async () => {
    const { aircraft, backups, bytes } = await bench();
    await backups.put(await aBackup(aircraft.id));
    await backups.put(
      await aBackup(aircraft.id, {
        id: 'esc0-2026-08-07T11-00-00-000Z',
        takenAt: '2026-08-07T11:00:00.000Z',
      }),
    );
    // application + settings + name block — one object each, not two.
    expect(bytes.size).toBe(3);
    expect((await backups.list(aircraft.id)).map((entry) => entry.id)).toEqual([
      'esc0-2026-08-07T11-00-00-000Z',
      'esc0-2026-08-07T10-00-00-000Z',
    ]);
  });

  it('refuses a backup whose bytes contradict its own recorded hash', async () => {
    const { aircraft, backups, registry } = await bench();
    const backup = await aBackup(aircraft.id, { sha256: 'f'.repeat(64) });
    await expect(backups.put(backup)).rejects.toThrow(EscBackupJournalError);
    // Nothing half-recorded: a refused put journals no entries at all.
    expect(registry.journalEntries(aircraft.id)).toHaveLength(0);
  });

  it('adopts legacy backups on first use — same id, same time, same bytes — idempotently', async () => {
    const { store, registry, aircraft, bytes, legacy } = await bench();
    const old = await aBackup(aircraft.id, { id: 'esc1-2026-08-01T09-00-00-000Z', escIndex: 1 });
    await legacy.put(old);

    const backups = new JournalEscBackupStore({ registry, bytes, legacy });
    const listed = await backups.list(aircraft.id);
    expect(listed.map((entry) => entry.id)).toEqual([old.id]);
    expect(
      registry.journalEntries(aircraft.id, { device: 'esc-1', facet: 'firmware' }),
    ).toHaveLength(1);

    // A second store over the same registry adopts nothing twice.
    const again = new JournalEscBackupStore({
      registry: await Registry.open(store),
      bytes,
      legacy,
    });
    await again.list(aircraft.id);
    expect(
      registry.journalEntries(aircraft.id, { device: 'esc-1', facet: 'firmware' }),
    ).toHaveLength(1);
  });

  it('falls back to the legacy store when the byte store lost the payload', async () => {
    const { registry, aircraft, legacy } = await bench();
    const backup = await aBackup(aircraft.id);
    await legacy.put(backup);
    // A byte store that holds nothing — the entries adopt, the bytes do not.
    const empty = {
      put: async (data: Uint8Array) => sha256Hex(data),
      get: async () => undefined,
      has: async () => false,
    };
    const backups = new JournalEscBackupStore({ registry, bytes: empty, legacy });
    const got = await backups.get(backup.id);
    expect(got?.application).toEqual(backup.application);
  });

  it('mirrors every put to the export store, before the journal sees it', async () => {
    const { registry, aircraft, bytes } = await bench();
    const mirror = new MemoryEscBackupStore();
    const backups = new JournalEscBackupStore({ registry, bytes, mirror });
    const backup = await aBackup(aircraft.id);
    await backups.put(backup);
    // The plain copy an operator can hand to another tool exists…
    expect((await mirror.get(backup.id))?.application).toEqual(backup.application);
    // …and reads come from the journal, so it is a mirror, not a source.
    expect((await backups.get(backup.id))?.application).toEqual(backup.application);
  });

  it('accepts the registry as a provider, resolved at first use', async () => {
    const store = new MemoryRegistryStore();
    const registry = await Registry.open(store);
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    const backups = new JournalEscBackupStore({
      registry: async () => registry,
      bytes: new MemoryByteStore(),
    });
    const backup = await aBackup(aircraft.id);
    await backups.put(backup);
    expect((await backups.get(backup.id))?.application).toEqual(backup.application);
  });

  it('logs legacy migration failures via onLog instead of swallowing them silently, and retries', async () => {
    const { registry, aircraft, bytes } = await bench();
    let calls = 0;
    const logs: string[] = [];
    const failingLegacy = {
      put: async () => undefined,
      get: async () => undefined,
      list: async () => {
        calls += 1;
        if (calls === 1) throw new Error('corrupt legacy index');
        return [];
      },
    };
    const backups = new JournalEscBackupStore({
      registry,
      bytes,
      legacy: failingLegacy,
      onLog: (m) => logs.push(m),
    });
    const backup = await aBackup(aircraft.id);
    await backups.put(backup);
    expect(logs).toEqual(['ESC backup legacy migration failed: corrupt legacy index']);
    // Next call retries migration rather than caching the failure forever.
    expect((await backups.list(aircraft.id)).map((entry) => entry.id)).toEqual([backup.id]);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});
