// SPDX-License-Identifier: GPL-3.0-only

/**
 * The library is UNDER the local-build flash, and it changes no gate.
 *
 * Two properties, both boundary ones. The rewired flow (file → library →
 * flash) indexes the build with its bytes BEFORE anything is erased, so a
 * flash that dies at the bootloader leaves the exact image on this machine
 * where the recovery door can reach it. And an image SOURCED from the library
 * goes through the SAME `applyBoardConfig` gate as one the operator named
 * directly — where the bytes came from is provenance, and whether the area
 * needs filling is a fact about the board. There is no library-shaped third
 * way to `flashImage`.
 */

import { describe, expect, it } from 'vitest';
import { MemoryByteStore, MemoryRegistryStore, Registry } from '@heliup/core';
import { flashLocalBuild, readLocalBuild } from '../flows/localBuild.js';
import { importFirmwareFile } from './importFile.js';
import type { LinkSession } from '../state/session.js';
import type { AppLink } from '../adapters/types.js';

// ---- hex builders (the same shapes classify.test.ts uses) ----

function ela(upper: number): string {
  const body = [0x02, 0x00, 0x00, 0x04, (upper >> 8) & 0xff, upper & 0xff];
  const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
  return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

function rec(addr: number, data: readonly number[]): string {
  const body = [data.length, (addr >> 8) & 0xff, addr & 0xff, 0, ...data];
  const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
  return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

/** A big plain image at 0x08000000 — no custom-defaults region, past 64 KiB. */
function plainHexText(): string {
  const lines = [ela(0x0800)];
  for (let offset = 0; offset < 0x100; offset += 16) {
    lines.push(rec(offset, new Array<number>(16).fill(0x11)));
  }
  lines.push(ela(0x0801), rec(0x0000, [9, 9, 9, 9]));
  lines.push(':00000001FF');
  return lines.join('\n');
}

/** A UNIFIED image: reserved, blank custom-defaults area (the 4.6.0/F405 bounds). */
function unifiedHexText(): string {
  const lines = [
    ela(0x0800),
    rec(0x0000, [0x00, 0x80, 0x00, 0x20, 0x01, 0x29, 0x00, 0x08]),
    rec(0x2800, [0x08, 0x28, 0x00, 0x08, 0x00, 0x40, 0x00, 0x08]),
    rec(0x4000, [9, 9, 9, 9]),
    ela(0x0801),
    rec(0x0000, [7, 7, 7, 7]),
    ':00000001FF',
  ];
  return lines.join('\n');
}

function fileOf(name: string, text: string) {
  return {
    name,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
}

/** A session that throws if anything asks for the live link — see localBuild.test.ts. */
const untouchableSession = (): LinkSession<AppLink> =>
  ({
    requireLive: () => {
      throw new Error('THE FC WAS TOUCHED');
    },
    abandon: () => undefined,
  }) as unknown as LinkSession<AppLink>;

async function anAircraft(): Promise<{ registry: Registry; aircraftId: string }> {
  const registry = await Registry.open(new MemoryRegistryStore());
  const aircraft = await registry.upsertAircraft({ stm32Uid: 'd'.repeat(24) });
  return { registry, aircraftId: aircraft.id };
}

describe('the local-build flash indexes the build in the library', () => {
  it('records bytes + entry BEFORE the board is touched, and after the board-config gate', async () => {
    const { registry, aircraftId } = await anAircraft();
    const store = new MemoryByteStore();
    const build = await readLocalBuild(fileOf('mybuild.hex', plainHexText()));
    await expect(
      flashLocalBuild({
        session: untouchableSession(),
        registry,
        aircraftId,
        build,
        library: { store, targetKey: 'STM32F405' },
        acquireDfu: async () => {
          throw new Error('should never be reached');
        },
        reacquireSerial: async () => undefined,
        confirm: async () => true,
        locate: (ref) => `artifacts/${ref.sha256}.hex`,
      }),
      // The stub session stops it at the snapshot — AFTER the library record.
    ).rejects.toThrow(/THE FC WAS TOUCHED/);
    const entries = registry.libraryEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.deviceClass).toEqual({ component: 'rotorflight', targetKey: 'STM32F405' });
    expect(entries[0]?.label).toBe('mybuild.hex');
    // No version: a build reports whatever its source tree says.
    expect(entries[0]?.version).toBeUndefined();
    expect(await store.has(build.sha256)).toBe(true);
  });

  it('a REFUSED flash records nothing — a unified image with no pinned config stops first', async () => {
    const { registry, aircraftId } = await anAircraft();
    const store = new MemoryByteStore();
    const build = await readLocalBuild(fileOf('rotorflight_STM32F405.hex', unifiedHexText()));
    await expect(
      flashLocalBuild({
        session: untouchableSession(),
        registry,
        aircraftId,
        build,
        library: { store, targetKey: 'STM32F405' },
        boardConfig: {
          key: 'GSKY-GOOSKY_F4MINI',
          header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        },
        acquireDfu: async () => {
          throw new Error('should never be reached');
        },
        reacquireSerial: async () => undefined,
        confirm: async () => true,
        locate: (ref) => `artifacts/${ref.sha256}.hex`,
      }),
    ).rejects.toThrow(/GSKY-GOOSKY_F4MINI/);
    // Refused means refused: no library entry, no stored bytes.
    expect(registry.libraryEntries()).toHaveLength(0);
    expect(store.size).toBe(0);
  });
});

describe('a library-sourced flash goes through the SAME applyBoardConfig gate', () => {
  it('a unified image out of the library is refused exactly as a picked file is', async () => {
    const { registry, aircraftId } = await anAircraft();
    const store = new MemoryByteStore();
    // file → library, classed and hashed…
    const imported = await importFirmwareFile({
      fileName: 'rotorflight_STM32F405.hex',
      bytes: new TextEncoder().encode(unifiedHexText()),
      registry,
      store,
    });
    // …then the flash is composed FROM the entry: bytes out of the byte
    // store, address off the entry. Same flow, same gate — there is no
    // library-shaped third way to flashImage.
    const image = await store.get(imported.entry.sha256);
    expect(image).toBeDefined();
    let dfuAsked = false;
    await expect(
      flashLocalBuild({
        session: untouchableSession(),
        registry,
        aircraftId,
        build: {
          fileName: imported.entry.label,
          sha256: imported.entry.sha256,
          startAddress: imported.entry.startAddress ?? 0x08000000,
          image: image!,
        },
        boardConfig: {
          key: 'GSKY-GOOSKY_F4MINI',
          header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        },
        acquireDfu: async () => {
          dfuAsked = true;
          throw new Error('should never be reached');
        },
        reacquireSerial: async () => undefined,
        confirm: async () => true,
        locate: (ref) => `artifacts/${ref.sha256}.hex`,
      }),
    ).rejects.toThrow(/GSKY-GOOSKY_F4MINI/);
    expect(dfuAsked).toBe(false);
  });
});
