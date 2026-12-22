// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockDfuTransport,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { sha256Hex, type ArtifactFetch } from './artifacts.js';
import {
  completeRestore,
  flashImage,
  planRestoreMigrations,
  prepareArtifact,
  restoreSettings,
  snapshotAndEnterBootloader,
} from './flashFlow.js';
import { customDefaultsPresent, parseMigrationRules } from '@heliup/upstream';
import migrationsJson from '@heliup/manifest/data/migrations.json';
import { detectAircraft } from '../detect.js';

const manifest = loadManifest(manifestJson);
const FAST_MSP = { timeoutMs: 500 };
const FAST_CLI = { timeoutMs: 500, settleMs: 10 };

/**
 * The host's locator, standing in for the browser's `vendoredArtifactPath`.
 * Keyed on the digest because that is what the vendored layout is keyed on, and
 * one test routes two artifacts on it.
 */
const vendored = (ref: { sha256: string; url?: string }): string | undefined =>
  ref.url === undefined ? undefined : `artifacts/${ref.sha256.toLowerCase()}.hex`;

// A tiny valid Intel HEX image at the STM32 flash base.
const TINY_HEX = [':020000040800F2', ':0400000001020304F2', ':00000001FF'].join('\n');

describe('prepareArtifact', () => {
  it('fetches, verifies, parses, and flattens the image', async () => {
    const bytes = new TextEncoder().encode(TINY_HEX);
    const hash = await sha256Hex(bytes);
    const logs: string[] = [];
    const flat = await prepareArtifact(
      { sha256: hash, redistributable: true, url: 'https://example.com/fw.hex' },
      {
        locate: vendored,
        fetchImpl: async () => new Response(bytes.slice().buffer),
        onLog: (message: string) => {
          logs.push(message);
        },
      },
    );
    expect(logs.some((l) => l.includes('sha256 verified'))).toBe(true);
    expect(flat.startAddress).toBe(0x08000000);
    expect([...flat.image]).toEqual([1, 2, 3, 4]);
  });

  it('handles a raw binary image (non-HEX bytes) directly without parsing Intel HEX', async () => {
    const rawBytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const hash = await sha256Hex(rawBytes);
    const logs: string[] = [];
    const flat = await prepareArtifact(
      { sha256: hash, redistributable: false },
      {
        locate: () => `library:${hash}`,
        fetchImpl: async () => new Response(rawBytes.slice().buffer),
        onLog: (m: string) => logs.push(m),
      },
    );
    expect(logs.some((l) => l.includes('raw binary image'))).toBe(true);
    expect(flat.startAddress).toBe(0x08000000);
    expect([...flat.image]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

/**
 * A unified image: the pointer pair at 0x08002800 publishing a blank
 * board-configuration area, exactly as a real `rotorflight_*_STM32F405.hex`
 * does. The values are the ones read out of the shipped 4.6.0 release.
 */
function unifiedHex(): string {
  const records: string[] = [':020000040800F2'];
  const rec = (addr: number, data: number[]): string => {
    const body = [data.length, (addr >> 8) & 0xff, addr & 0xff, 0, ...data];
    const sum = (256 - (body.reduce((a, b) => a + b, 0) % 256)) % 256;
    return `:${[...body, sum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
  };
  records.push(rec(0x0000, [1, 2, 3, 4]));
  // start = 0x08002808, end = 0x08004000, little-endian.
  records.push(rec(0x2800, [0x08, 0x28, 0x00, 0x08, 0x00, 0x40, 0x00, 0x08]));
  records.push(rec(0x4000, [9, 9, 9, 9]));
  records.push(':00000001FF');
  return records.join('\n');
}

const BOARD_CONFIG = 'board_name GOOSKY_F4MINI\nresource MOTOR 1 C08\nfeature ESC_SENSOR\n';

describe('the board configuration a unified image does not carry', () => {
  /**
   * THE BUG THIS EXISTS FOR. Rotorflight ships one image per MCU; what makes
   * it a particular helicopter is a separate config the Configurator splices
   * in. heliup flashed the release hex unchanged, so aircraft came up with no
   * motor or servo pins, no gyro orientation and no ESC telemetry — and a
   * settings restore does not put those back, because `diff all` is computed
   * against defaults that already include them. Reported from the bench as
   * "flashing the FC is subtly broken, the telemetry doesn't work".
   */
  const serve = async (text: string): Promise<{ artifact: { sha256: string; redistributable: true; url: string }; fetchImpl: ArtifactFetch }> => {
    const bytes = new TextEncoder().encode(text);
    return {
      artifact: { sha256: await sha256Hex(bytes), redistributable: true, url: `https://example.com/${await sha256Hex(bytes)}` },
      fetchImpl: async () => new Response(bytes.slice().buffer),
    };
  };

  it('REFUSES to flash a unified image with no board config pinned', async () => {
    // The whole point. An image with a reserved, blank area is not a generic
    // image heliup may write — it is an incomplete one, and flashing it looks
    // like success right up until the aircraft is asked to do something.
    const image = await serve(unifiedHex());
    await expect(
      prepareArtifact(image.artifact, {
        locate: vendored,
        fetchImpl: image.fetchImpl,
        boardConfig: {
          key: 'GSKY-GOOSKY_F4MINI',
          header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        },
      }),
    ).rejects.toThrow(/GSKY-GOOSKY_F4MINI/);
  });

  it('REFUSES a board that did not name itself, and says the board must be confirmed', async () => {
    // The older Goosky factory FC (maker GOOSK, no board name). Until
    // 2026-12-19 this reached `prepareArtifact` with NO boardConfig at all and
    // the bare image came straight back.
    const image = await serve(unifiedHex());
    await expect(
      prepareArtifact(image.artifact, {
        locate: vendored,
        fetchImpl: image.fetchImpl,
        boardConfig: {
          key: 'GOOSK-(no board name)',
          header: { config: 'unnamed', board: 'unnamed', make: 'GOOSK' },
          unnamed: { manufacturerId: 'GOOSK', targetName: 'STM32F405', candidates: [] },
        },
      }),
    ).rejects.toThrow(/does not name its board.*maker GOOSK.*confirm the board/s);
  });

  it('names what would be lost, not just that something is missing', async () => {
    const image = await serve(unifiedHex());
    await expect(
      prepareArtifact(image.artifact, {
        locate: vendored,
        fetchImpl: image.fetchImpl,
        boardConfig: {
          key: 'GSKY-GOOSKY_F4MINI',
          header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        },
      }),
    ).rejects.toThrow(/gyro orientation|motor and servo pins/);
  });

  it('splices the board config in when it has one', async () => {
    const image = await serve(unifiedHex());
    const config = await serve(BOARD_CONFIG);
    const logs: string[] = [];
    const flat = await prepareArtifact(image.artifact, {
      locate: vendored,
      onLog: (m) => logs.push(m),
      // Routed on the digest, because `fetchVerifiedArtifact` asks for the
      // VENDORED path (`artifacts/<sha256>.<ext>`) rather than the manifest's
      // upstream URL.
      fetchImpl: async (input: string) =>
        input.includes(image.artifact.sha256)
          ? new Response(new TextEncoder().encode(unifiedHex()).slice().buffer)
          : new Response(new TextEncoder().encode(BOARD_CONFIG).slice().buffer),
      boardConfig: {
        key: 'GSKY-GOOSKY_F4MINI',
        artifact: config.artifact,
        header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
      },
    });

    expect(customDefaultsPresent(flat)).toBe(true);
    const at = 0x2808;
    const written = new TextDecoder().decode(flat.image.subarray(at, at + 400));
    expect(written).toContain('## Rotorflight Custom Defaults');
    expect(written).toContain('resource MOTOR 1 C08');
    expect(written).toContain('feature ESC_SENSOR');
    expect(logs.some((l) => l.includes('board configuration written'))).toBe(true);
  });

  it('leaves an image alone when it reserves no area at all', async () => {
    // Firmware built without the feature. Nothing to insert, nothing missing —
    // and the refusal must not fire, or heliup could flash nothing.
    const image = await serve(TINY_HEX);
    const flat = await prepareArtifact(image.artifact, {
      locate: vendored,
      fetchImpl: image.fetchImpl,
      boardConfig: {
        key: 'GSKY-GOOSKY_F4MINI',
        header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
      },
    });
    expect([...flat.image]).toEqual([1, 2, 3, 4]);
  });

  it('does not gate an artifact that is not FC firmware', async () => {
    // An AM32 image also lives at 0x0800_0000 and could hold bytes at the
    // pointer address that read as a plausible pair. The gate is keyed on the
    // CALLER declaring this is a unified FC image, never on the flash contents.
    const image = await serve(unifiedHex());
    const flat = await prepareArtifact(image.artifact, { locate: vendored, fetchImpl: image.fetchImpl });
    expect(flat.startAddress).toBe(0x08000000);
  });
});

describe('snapshotAndEnterBootloader → flashImage → restoreSettings', () => {
  it('runs the full flow against mocks', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 7 });
    const device = new MockFcDevice(deviceEnd, { fcVersion: '4.5.1' });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const detect = await detectAircraft({
      transport: hostEnd,
      registry,
      msp: FAST_MSP,
    });

    // 1 — snapshot + drop to bootloader on one CLI session.
    const { snapshot, dump } = await snapshotAndEnterBootloader({
      transport: hostEnd,
      registry,
      aircraftId: detect.aircraft.id,
      cli: FAST_CLI,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(device.inDfuMode).toBe(true);
    expect(snapshot.note).toBe('pre-flash backup');
    expect(snapshot.settingsDump).toContain('board_name GOOSKY_F4MINI');
    expect(registry.listSnapshots(detect.aircraft.id)).toHaveLength(1);

    // 2 — erase + write + reboot via the DFU transport.
    const dfu = new MockDfuTransport();
    const progress: number[] = [];
    await flashImage({
      dfu,
      flat: { startAddress: 0x08000000, image: Uint8Array.of(1, 2, 3, 4) },
      onProgress: (p) => progress.push(p.bytesTransferred),
    });
    expect(dfu.flashed).toHaveLength(1);
    expect([...dfu.flashed[0]!]).toEqual([1, 2, 3, 4]);
    expect(dfu.leftDfu).toBe(true);
    expect(progress.at(-1)).toBe(4);

    // 3 — the mock keeps the serial link up across its pretend reboots, so
    // restore straight away: replay the dump and commit.
    device.fcVersion = '4.6.0'; // as if the new firmware is now running
    const report = await restoreSettings({ transport: hostEnd, dump, cli: FAST_CLI });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(report.saved).toBe(true);
    expect(report.errors).toEqual([]);
    expect(device.restoredCommands).toContain('board_name GOOSKY_F4MINI');
    expect(device.restoredCommands).toContain('set gov_headspeed = 4400');
  });
});

describe('restore migration gate', () => {
  const report = {
    commandsSent: 308,
    saved: true,
    heldBack: ['aux 0 0 0 1950 2050 0 0'],
    errors: [
      { command: 'set gov_mode = MODE1', response: '###ERROR IN set: INVALID VALUE###' },
      { command: 'set rc_arm_throttle = 1010', response: '###ERROR IN set: INVALID NAME###' },
    ],
  };

  it('auto-applies only the verified rule and leaves the rest unresolved', () => {
    const plan = planRestoreMigrations({
      report,
      rules: parseMigrationRules(migrationsJson),
      fromVersion: '4.5.1',
      toVersion: '4.6.0',
    });
    // rc_arm_throttle is a verified drop → nothing to send, nothing to ask.
    expect(plan.autoFixes).toEqual([]);
    expect(plan.resolved).toBe(false); // gov_mode still needs a human
    expect(plan.resolutions.map((r) => r.status)).toEqual(['proposed', 'auto']);
  });

  it('refuses to re-enable arming while a setting is unresolved', async () => {
    const [host] = MockSerialTransport.pair();
    await expect(
      completeRestore({ transport: host, armingLines: report.heldBack, unresolvedCount: 1 }),
    ).rejects.toThrowError(/refusing to re-enable arming/);
  });

  it('restores arming once everything is settled', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 8 });
    const fc = new MockFcDevice(device);
    const result = await completeRestore({
      transport: host,
      armingLines: report.heldBack,
      fixes: ['set gov_mode = ELECTRIC'],
      unresolvedCount: 0,
      cli: FAST_CLI,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.errors).toEqual([]);
    expect(fc.restoredCommands).toContain('aux 0 0 0 1950 2050 0 0');
  });
});
