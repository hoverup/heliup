// SPDX-License-Identifier: GPL-3.0-only

/**
 * Import-time classification: the bytes decide where they can, the operator is
 * asked where they cannot, and a positive contradiction is refused whoever
 * asserts it.
 *
 * The sniffs are judged against REALISTIC shapes: the AM32 case is the
 * official release binary's own two-segment layout (code + 32-byte name block
 * ending at the settings page), the Rotorflight case is the custom-defaults
 * pointer pair the shipped 4.6.0 publishes — both read by the same code the
 * flash paths use, which is the point.
 */

import { describe, expect, it } from 'vitest';
import { MemoryByteStore, MemoryRegistryStore, Registry } from '@heliup/core';
import {
  classContradiction,
  sniffFirmwareImage,
  versionFromImageFileName,
} from './classify.js';
import { LibraryImportRefusedError, importFirmwareFile } from './importFile.js';

// ---- hex builders ----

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

const EOF = ':00000001FF';

/** A plausible Cortex-M vector table: SP 0x20008000, reset 0x08002901 (Thumb). */
const VECTORS = [0x00, 0x80, 0x00, 0x20, 0x01, 0x29, 0x00, 0x08];

/**
 * The official AM32 release shape: exactly two segments — application code at
 * 0x08001000 and the 32-byte name block ending at the STM32F051 settings page
 * (0x08007C00).
 */
function am32Hex(name = 'GOOSKY_3S_F421'): Uint8Array {
  const block = new Uint8Array(32);
  for (let i = 0; i < name.length; i++) block[i] = name.charCodeAt(i);
  const lines = [
    ela(0x0800),
    rec(0x1000, VECTORS),
    rec(0x1008, [1, 2, 3, 4, 5, 6, 7, 8]),
    rec(0x7be0, [...block.subarray(0, 16)]),
    rec(0x7bf0, [...block.subarray(16)]),
    EOF,
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

/**
 * A Rotorflight unified image: vector table at the base, the custom-defaults
 * pointer pair at 0x08002800 (0x08002808..0x08004000, the shipped 4.6.0/F405
 * values), and data past 0x08004000 so the published region is inside the
 * image, as it is in the real hex.
 */
function rotorflightHex(): Uint8Array {
  const lines = [
    ela(0x0800),
    rec(0x0000, VECTORS),
    rec(0x2800, [0x08, 0x28, 0x00, 0x08, 0x00, 0x40, 0x00, 0x08]),
    rec(0x4000, [9, 9, 9, 9]),
    EOF,
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

/** An Intel HEX in STM32 flash that is positively neither of the above. */
function plainStm32Hex(): Uint8Array {
  return new TextEncoder().encode([ela(0x0800), rec(0x0000, [1, 2, 3, 4]), EOF].join('\n'));
}

// ---- the sniffs ----

describe('the AM32 two-segment sniff', () => {
  it('names the target off the image’s own name block', async () => {
    const sniff = await sniffFirmwareImage({
      fileName: 'AM32_GOOSKY_3S_F421_2.20.hex',
      bytes: am32Hex(),
    });
    expect(sniff.deviceClass).toEqual({ component: 'am32', targetKey: 'GOOSKY_3S_F421' });
    expect(sniff.classEvidence).toBe('bytes');
    expect(sniff.version).toBe('2.20');
    expect(sniff.evidence.join(' ')).toContain('GOOSKY_3S_F421');
  });

  it('does not fire for a plain STM32 hex — four conditions, not a heuristic', async () => {
    const sniff = await sniffFirmwareImage({ fileName: 'mystery.hex', bytes: plainStm32Hex() });
    expect(sniff.deviceClass).toBeUndefined();
    expect(sniff.positiveComponent).toBeUndefined();
  });
});

describe('the Rotorflight pointer-pair sniff', () => {
  it('positively names the component; the MCU key comes off the filename', async () => {
    const sniff = await sniffFirmwareImage({
      fileName: 'rotorflight_4.6.0_STM32F405.hex',
      bytes: rotorflightHex(),
    });
    expect(sniff.deviceClass).toEqual({ component: 'rotorflight', targetKey: 'STM32F405' });
    expect(sniff.classEvidence).toBe('filename');
    expect(sniff.positiveComponent).toBe('rotorflight');
    expect(sniff.version).toBe('4.6.0');
  });

  it('with no MCU in the filename, the component is positive and the class is open', async () => {
    const sniff = await sniffFirmwareImage({ fileName: 'myfork.hex', bytes: rotorflightHex() });
    expect(sniff.deviceClass).toBeUndefined();
    expect(sniff.positiveComponent).toBe('rotorflight');
  });
});

describe('versionFromImageFileName', () => {
  it('reads exactly one delimited token, and refuses to choose between two', () => {
    expect(versionFromImageFileName('AM32_GOOSKY_3S_F421_2.20.hex')).toBe('2.20');
    expect(versionFromImageFileName('rotorflight_4.6.0_STM32F405.hex')).toBe('4.6.0');
    expect(versionFromImageFileName('BFPV Nano 2G4RX 4.1.0.bin')).toBe('4.1.0');
    expect(versionFromImageFileName('firmware.hex')).toBeUndefined();
    expect(versionFromImageFileName('rf_4.6.0_backup-of-4.5.1.hex')).toBeUndefined();
  });
});

describe('contradictions — the answer never wins over positive evidence', () => {
  it('an AM32 name block cannot be called anything else', async () => {
    const sniff = await sniffFirmwareImage({ fileName: 'a.hex', bytes: am32Hex() });
    expect(
      classContradiction(sniff, { component: 'elrs', targetKey: 'BFPV_Nano' }),
    ).toMatch(/name.*am32\/GOOSKY_3S_F421/);
    expect(
      classContradiction(sniff, { component: 'am32', targetKey: 'GOOSKY_3S_F421' }),
    ).toBeUndefined();
  });

  it('an "FC image" with no plausible vector table is refused', async () => {
    const sniff = await sniffFirmwareImage({
      fileName: 'junk.bin',
      bytes: new Uint8Array(64),
    });
    expect(
      classContradiction(sniff, { component: 'rotorflight', targetKey: 'STM32F405' }),
    ).toMatch(/vector table/);
  });

  it('a raw bin WITH a vector table may be called an FC image — a failed sniff loses to the answer', async () => {
    const sniff = await sniffFirmwareImage({
      fileName: 'mybuild.bin',
      bytes: new Uint8Array([...VECTORS, ...new Array<number>(56).fill(0)]),
    });
    expect(
      classContradiction(sniff, { component: 'rotorflight', targetKey: 'STM32F405' }),
    ).toBeUndefined();
  });

  it('an STM32-addressed hex is not an ELRS receiver build', async () => {
    const sniff = await sniffFirmwareImage({ fileName: 'a.hex', bytes: plainStm32Hex() });
    expect(classContradiction(sniff, { component: 'elrs', targetKey: 'X' })).toMatch(/ESP8285/);
  });
});

// ---- the import flow ----

describe('importing a file into the library', () => {
  async function freshRegistry(): Promise<Registry> {
    return Registry.open(new MemoryRegistryStore());
  }

  it('a positively-classified image is imported without asking anybody', async () => {
    const registry = await freshRegistry();
    const store = new MemoryByteStore();
    let asked = false;
    const result = await importFirmwareFile({
      fileName: 'AM32_GOOSKY_3S_F421_2.20.hex',
      bytes: am32Hex(),
      registry,
      store,
      askClass: async () => {
        asked = true;
        return undefined;
      },
    });
    expect(asked).toBe(false);
    expect(result.existed).toBe(false);
    expect(result.entry.deviceClass).toEqual({ component: 'am32', targetKey: 'GOOSKY_3S_F421' });
    expect(result.entry.version).toBe('2.20');
    expect(result.entry.provenance).toEqual({
      kind: 'operator-file',
      fileName: 'AM32_GOOSKY_3S_F421_2.20.hex',
    });
    // The bytes landed in the store under the entry's own hash.
    expect(await store.has(result.entry.sha256)).toBe(true);
  });

  it('an ambiguous image is ASKED about, with the evidence in front of the person', async () => {
    const registry = await freshRegistry();
    const questions: string[] = [];
    const result = await importFirmwareFile({
      fileName: 'BFPV Nano 2G4RX 4.1.0.bin',
      bytes: new Uint8Array([0xe9, 1, 2, 3]),
      registry,
      store: new MemoryByteStore(),
      askClass: async (question) => {
        questions.push(question.evidence.join(' '));
        return { component: 'elrs', targetKey: 'BFPV Nano 2G4RX' };
      },
    });
    expect(questions[0]).toContain('ESP firmware image magic');
    expect(result.entry.deviceClass).toEqual({ component: 'elrs', targetKey: 'BFPV Nano 2G4RX' });
    expect(result.entry.version).toBe('4.1.0');
    // A raw bin carries no address, and none is invented for it.
    expect(result.entry.startAddress).toBeUndefined();
  });

  it('REFUSES when the bytes do not decide and there is no way to ask', async () => {
    const registry = await freshRegistry();
    await expect(
      importFirmwareFile({
        fileName: 'mystery.bin',
        bytes: new Uint8Array(64),
        registry,
        store: new MemoryByteStore(),
      }),
    ).rejects.toThrow(LibraryImportRefusedError);
    expect(registry.libraryEntries()).toHaveLength(0);
  });

  it('REFUSES a cancelled ask rather than guessing', async () => {
    const registry = await freshRegistry();
    await expect(
      importFirmwareFile({
        fileName: 'mystery.bin',
        bytes: new Uint8Array(64),
        registry,
        store: new MemoryByteStore(),
        askClass: async () => undefined,
      }),
    ).rejects.toThrow(/cancelled/);
  });

  it('REFUSES an answer the bytes contradict — the component is positive', async () => {
    const registry = await freshRegistry();
    await expect(
      importFirmwareFile({
        fileName: 'myfork.hex',
        bytes: rotorflightHex(),
        registry,
        store: new MemoryByteStore(),
        askClass: async () => ({ component: 'am32', targetKey: 'GOOSKY_3S_F421' }),
      }),
    ).rejects.toThrow(/positively identify a rotorflight image/);
    expect(registry.libraryEntries()).toHaveLength(0);
  });

  it('dedupes: the same bytes imported twice are one entry and one stored object', async () => {
    const registry = await freshRegistry();
    const store = new MemoryByteStore();
    const first = await importFirmwareFile({
      fileName: 'AM32_GOOSKY_3S_F421_2.20.hex',
      bytes: am32Hex(),
      registry,
      store,
    });
    const second = await importFirmwareFile({
      fileName: 'a-renamed-copy.hex',
      bytes: am32Hex(),
      registry,
      store,
    });
    expect(first.existed).toBe(false);
    expect(second.existed).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    expect(registry.libraryEntries()).toHaveLength(1);
    expect(store.size).toBe(1);
  });
});
