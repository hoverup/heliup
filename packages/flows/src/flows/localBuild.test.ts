// SPDX-License-Identifier: GPL-3.0-only

/**
 * Flashing firmware the operator built themselves.
 *
 * The interesting property is not that the bytes reach the board — that path is
 * the same `snapshotAndEnterBootloader` → `flashImage` → `restoreSettings` the
 * plan flow already has hardware time on. It is that heliup STOPS CLAIMING TO
 * KNOW what is running.
 *
 * A local build reports whatever version its source tree says, so a fork of
 * 4.6.0 announces itself over MSP as "4.6.0" and is, by version alone,
 * indistinguishable from the release. Left unmarked, `baselineDescribing` maps it to
 * the baseline that installs the official 4.6.0, the next snapshot claims to be a
 * stock 4.6.0 — and a rollback to that snapshot resolves the OFFICIAL image and
 * silently replaces the build the operator was testing, with every version
 * number in the system agreeing that nothing was wrong.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  loadManifest,
  baselineDescribing,
  baselineDescribingAircraft,
  type Aircraft,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import {
  LocalBuildError,
  MIN_FIRMWARE_BYTES,
  STM32_FLASH_BASE,
  describeLocalBuild,
  flashLocalBuild,
  readLocalBuild,
} from './localBuild.js';
import type { LinkSession } from '../state/session.js';
import type { AppLink } from '../adapters/types.js';

const manifest = loadManifest(manifestJson);

/** A `File` stand-in — the flow takes only what it actually calls. */
function fileOf(name: string, text: string) {
  return {
    name,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
}

/** An Intel HEX image of `bytes` bytes at 0x08000000, in 16-byte records. */
function hexImage(bytes: number, base = 0x0800): string {
  const lines = [`:02000004${base.toString(16).toUpperCase().padStart(4, '0')}`];
  // Extended linear address record needs its own checksum.
  lines.length = 0;
  const upper = base;
  const sum = (0x02 + 0x00 + 0x00 + 0x04 + (upper >> 8) + (upper & 0xff)) & 0xff;
  lines.push(
    `:02000004${upper.toString(16).toUpperCase().padStart(4, '0')}${(((~sum + 1) & 0xff) | 0)
      .toString(16)
      .toUpperCase()
      .padStart(2, '0')}`,
  );
  for (let offset = 0; offset < bytes; offset += 16) {
    const length = Math.min(16, bytes - offset);
    const data: number[] = [];
    for (let i = 0; i < length; i++) data.push((offset + i) & 0xff);
    const head = [length, (offset >> 8) & 0xff, offset & 0xff, 0x00];
    const all = [...head, ...data];
    const check = (~all.reduce((a, b) => a + b, 0) + 1) & 0xff;
    lines.push(
      ':' +
        [...all, check].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(''),
    );
  }
  lines.push(':00000001FF');
  return lines.join('\n');
}

describe('reading the operator’s file, before anything is erased', () => {
  it('parses a real Intel HEX image and hashes it', async () => {
    const build = await readLocalBuild(fileOf('rotorflight.hex', hexImage(MIN_FIRMWARE_BYTES)));
    expect(build.image).toHaveLength(MIN_FIRMWARE_BYTES);
    expect(build.startAddress).toBe(STM32_FLASH_BASE);
    expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(build.fileName).toBe('rotorflight.hex');
  });

  it('REFUSES a file too small to be firmware', async () => {
    // The next step after accepting a file is a mass erase, so the cheap shape
    // checks are worth having even though they are weak: an .elf, a .map or a
    // half-finished download all land here.
    await expect(readLocalBuild(fileOf('rotorflight.hex', hexImage(2048)))).rejects.toThrow(
      LocalBuildError,
    );
    await expect(readLocalBuild(fileOf('rotorflight.hex', hexImage(2048)))).rejects.toThrow(
      /too small to be a Rotorflight image/,
    );
  });

  it('REFUSES text that is not Intel HEX at all', async () => {
    await expect(
      readLocalBuild(fileOf('notes.hex', 'this is not a hex file\n')),
    ).rejects.toThrow(/not a valid Intel HEX image/);
  });

  it('REFUSES an image that starts below STM32 flash', async () => {
    // A hex with no extended-address record starts at 0x0000, which is not
    // flash — writing it would put the vector table nowhere useful.
    await expect(
      readLocalBuild(fileOf('wrong.hex', hexImage(MIN_FIRMWARE_BYTES, 0x0000))),
    ).rejects.toThrow(/not in STM32 flash/);
  });

  it('takes a raw .bin at the flash base, and says so rather than guessing', async () => {
    const bin = {
      name: 'rotorflight.bin',
      text: async () => '',
      arrayBuffer: async () => new Uint8Array(MIN_FIRMWARE_BYTES).buffer,
    };
    const build = await readLocalBuild(bin);
    expect(build.startAddress).toBe(STM32_FLASH_BASE);
    expect(build.image).toHaveLength(MIN_FIRMWARE_BYTES);
  });
});

describe('what the operator is shown before it starts', () => {
  it('states plainly that heliup cannot verify the image', async () => {
    const build = await readLocalBuild(fileOf('mine.hex', hexImage(MIN_FIRMWARE_BYTES)));
    const lines = describeLocalBuild(build, '4.5.1').join('\n');
    expect(lines).toContain('cannot verify');
    expect(lines).toContain(build.sha256);
    // The way back has to be on the same screen as the warning.
    expect(lines).toContain('one rollback away');
    expect(lines).toContain('4.5.1');
  });
});

describe('a local build stops heliup naming the firmware', () => {
  async function aircraftOn(version: string): Promise<{ registry: Registry; aircraft: Aircraft }> {
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version, source: 'msp' },
      { device: 'esc', version: '2.20', source: 'msp' },
    ]);
    return { registry, aircraft: registry.getAircraft(aircraft.id) };
  }

  /** A version some shipped baseline actually installs — the dangerous case. */
  function aReleasedVersion(): string {
    const version = manifest.baselines
      .map((baseline) => baseline.installTarget('rotorflight'))
      .find((v): v is string => v !== undefined);
    expect(version).toBeDefined();
    return version!;
  }

  it('the trap: without the marker, a fork resolves the OFFICIAL baseline', async () => {
    // Not a test of heliup's behaviour so much as of the hazard's reality. If
    // this ever stops holding, the marker below is no longer load-bearing.
    const version = aReleasedVersion();
    const { aircraft } = await aircraftOn(version);
    expect(baselineDescribing(manifest, { rotorflight: version, am32: '2.20' })).toBeDefined();
    expect(baselineDescribingAircraft(manifest, aircraft)).toBeDefined();
  });

  it('with the marker set, no baseline describes the aircraft', async () => {
    const version = aReleasedVersion();
    const { registry, aircraft } = await aircraftOn(version);
    await registry.recordLocalBuild(aircraft.id, {
      flashedAt: '2026-08-05T12:00:00.000Z',
      fileName: 'rotorflight-mine.hex',
      sha256: 'f'.repeat(64),
      sizeBytes: 500_000,
      reportedVersion: version,
      gitRevision: 'deadbee',
    });
    // The version still matches a baseline exactly — that is the whole problem, and
    // the marker is what makes the difference.
    expect(baselineDescribing(manifest, { rotorflight: version, am32: '2.20' })).toBeDefined();
    expect(baselineDescribingAircraft(manifest, registry.getAircraft(aircraft.id))).toBeUndefined();
  });

  it('clearing the marker restores the baseline, so a real flash recovers', async () => {
    const version = aReleasedVersion();
    const { registry, aircraft } = await aircraftOn(version);
    await registry.recordLocalBuild(aircraft.id, {
      flashedAt: '2026-08-05T12:00:00.000Z',
      fileName: 'mine.hex',
      sha256: 'f'.repeat(64),
      sizeBytes: 500_000,
    });
    await registry.recordLocalBuild(aircraft.id, undefined);
    expect(registry.getAircraft(aircraft.id).localBuild).toBeUndefined();
    expect(baselineDescribingAircraft(manifest, registry.getAircraft(aircraft.id))).toBeDefined();
  });

  it('survives a reload, because a flashed board does', async () => {
    // The marker describes hardware, not a UI session. Closing the tab does not
    // put the official firmware back.
    const store = new MemoryRegistryStore();
    const first = await Registry.open(store);
    const aircraft = await first.upsertAircraft({ stm32Uid: 'b'.repeat(24) });
    await first.recordLocalBuild(aircraft.id, {
      flashedAt: '2026-08-05T12:00:00.000Z',
      fileName: 'mine.hex',
      sha256: 'a'.repeat(64),
      sizeBytes: 500_000,
    });
    const reopened = await Registry.open(store);
    expect(reopened.getAircraft(aircraft.id).localBuild?.fileName).toBe('mine.hex');
  });
});

/**
 * THE OPERATOR'S OWN IMAGE IS NOT EXEMPT FROM THE BOARD CONFIGURATION.
 *
 * A Rotorflight source tree builds UNIFIED targets exactly as the releases do,
 * so `make STM32F405` produces a hex that reserves the custom-defaults area and
 * leaves it blank. Written verbatim it gives a board with no motor or servo
 * pins, no gyro orientation and no ESC telemetry — and the settings restore
 * that follows cannot put them back, because `diff all` is computed against
 * defaults that already include them. The operator sees a flash that succeeded
 * and an aircraft that does not work.
 *
 * This path skipped the gate entirely until 2026-08-06, and it matters more
 * now than it did then: it is the only remaining way to write an image heliup
 * did not resolve, the three-button Advanced flash having been deleted.
 */
describe('a local build goes through the same board-config gate as a planned flash', () => {
  async function anAircraft(): Promise<{ registry: Registry; aircraft: Aircraft }> {
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'c'.repeat(24) });
    return { registry, aircraft: registry.getAircraft(aircraft.id) };
  }

  /**
   * A unified image: the pointer pair at 0x08002800 publishing a reserved,
   * EMPTY board-configuration area, exactly as a real
   * `rotorflight_*_STM32F405.hex` does. The values are the ones read out of the
   * shipped 4.6.0 release.
   *
   * It has to span 64 KiB to clear `MIN_FIRMWARE_BYTES`, which needs a second
   * extended-linear-address record — a real image is half a megabyte and
   * carries several.
   */
  function unifiedHex(): string {
    const ela = (upper: number): string => {
      const body = [0x02, 0x00, 0x00, 0x04, (upper >> 8) & 0xff, upper & 0xff];
      const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
      return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
    };
    const rec = (addr: number, data: number[]): string => {
      const body = [data.length, (addr >> 8) & 0xff, addr & 0xff, 0, ...data];
      const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
      return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
    };
    const records = [ela(0x0800), rec(0x0000, [1, 2, 3, 4])];
    // start = 0x08002808, end = 0x08004000, little-endian.
    records.push(rec(0x2800, [0x08, 0x28, 0x00, 0x08, 0x00, 0x40, 0x00, 0x08]));
    // Past the 64 KiB boundary, so the flattened image is big enough to be
    // firmware at all.
    records.push(ela(0x0801), rec(0x0000, [9, 9, 9, 9]));
    records.push(':00000001FF');
    return records.join('\n');
  }

  /**
   * A session that THROWS if anything asks it for the live link.
   *
   * That is the assertion. `requireLive()` is the first thing
   * `snapshotAndEnterBootloader` needs, and the snapshot is immediately
   * followed by the CLI `dfu` that takes the board off the air. If the gate
   * runs first, this is never reached and the error names the board config; if
   * the gate ran late, the error would name the link — and on real hardware
   * "late" means refusing after the mass erase.
   */
  const untouchableSession = (): LinkSession<AppLink> =>
    ({
      requireLive: () => {
        throw new Error('THE FC WAS TOUCHED');
      },
      abandon: () => undefined,
    }) as unknown as LinkSession<AppLink>;

  it('REFUSES a unified image with no configuration pinned, before anything is erased', async () => {
    const { registry, aircraft } = await anAircraft();
    const build = await readLocalBuild(fileOf('rotorflight_STM32F405.hex', unifiedHex()));
    let dfuAsked = false;
    await expect(
      flashLocalBuild({
        session: untouchableSession(),
        registry,
        aircraftId: aircraft.id,
        build,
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

  it('leaves an image that already carries its own defaults completely alone', async () => {
    // Somebody compiling a board-specific target, or splicing in their own
    // config. heliup was asked to write these bytes; editing them would be
    // heliup deciding it knows better than the person who built the firmware.
    const { registry, aircraft } = await anAircraft();
    const build = await readLocalBuild(fileOf('mine.hex', hexImage(MIN_FIRMWARE_BYTES)));
    await expect(
      flashLocalBuild({
        session: untouchableSession(),
        registry,
        aircraftId: aircraft.id,
        build,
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
      // No custom-defaults region at all in this image, so the gate passes it
      // through and the flash proceeds to the snapshot — which is where the
      // stub session stops it. Reaching THAT error is the pass condition.
    ).rejects.toThrow(/THE FC WAS TOUCHED/);
  });
});

describe('what the confirmation says about the board', () => {
  const build = {
    fileName: 'rotorflight_4.6.0_STM32F405.hex',
    image: new Uint8Array(16),
    startAddress: 0x08000000,
    sha256: 'a'.repeat(64),
  } as Parameters<typeof describeLocalBuild>[0];

  it('names the board configuration that will be spliced in', () => {
    // THIS IS THE ONLY COPY NOW. The Advanced panel used to carry a paragraph
    // about unified images and heliup refusing to write a blank defaults area,
    // and a test asserted the words were on screen. That paragraph is gone —
    // mechanism belongs to the act that needs it — so the claim has to be
    // pinned where it moved to, or deleting the duplicate would have traded it
    // for a coverage hole.
    const lines = describeLocalBuild(build, '4.5.1', 'GSKY-GOOSKY_F4MINI').join('\n');
    expect(lines).toContain('GSKY-GOOSKY_F4MINI');
    expect(lines).toContain('spliced in');
    expect(lines).toContain('Replacing: Rotorflight 4.5.1');
  });

  it('says nothing about a board when nothing is pinned', () => {
    // No invented board key: with none resolved, `applyBoardConfig` refuses
    // before anything is erased, and a confirmation naming a board heliup does
    // not have would be describing a splice that is not going to happen.
    const lines = describeLocalBuild(build).join('\n');
    expect(lines).not.toContain('spliced in');
    expect(lines).toContain('heliup cannot verify it');
  });
});
