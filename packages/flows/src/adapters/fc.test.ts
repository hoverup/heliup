// SPDX-License-Identifier: GPL-3.0-only

/**
 * The flight controller adapter, driven the way `applyPlan` drives it.
 *
 * Every test here is about an ordering that costs a helicopter if it is wrong:
 * the image is verified before the board is touched, the dump is taken before
 * the erase, the link is walked away from rather than closed when the device
 * is rebooting, and a save the firmware refused is a failure rather than a
 * quiet success.
 */

import { describe, expect, it } from 'vitest';
import {
  accCalibrationKey,
  MemoryRegistryStore,
  MockDfuTransport,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  type ArtifactRef,
  type FlatImage,
  type PlanAction,
  type RestoreReport,
} from '@heliup/core';
import { LinkSession } from '../state/session.js';
import { MockOwnedLink } from './mockLink.js';
import { FcDeviceAdapter, planRestoresFcSettings, type FcAdapterOptions } from './fc.js';

const FAST_CLI = { timeoutMs: 500, settleMs: 10 };
const FAST_MSP = { timeoutMs: 500 };
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const IMAGE: FlatImage = { startAddress: 0x08000000, image: Uint8Array.of(1, 2, 3, 4) };
const ARTIFACT: ArtifactRef = {
  sha256: 'c1495535a6ed22ec249457ee786d2c409ab032dcf0dff88601c65617381bcb3e',
  redistributable: true,
  url: 'https://example.com/rotorflight_4.6.0_STM32F405.hex',
};

/** A dump with an arm switch in it, so the arming gate has something to hold. */
const DUMP = [
  '# version',
  '# Rotorflight / STM32F405 (S405) 4.5.1 Jul 25 2025 / 09:00:00 (e69823a) MSP API: 12.8',
  'batch start',
  'board_name GOOSKY_F4MINI',
  'mcu_id aaaaaaaaaaaaaaaaaaaaaaaa',
  'set gov_headspeed = 4400',
  'aux 0 0 0 1950 2050 0 0',
  'batch end',
].join('\n');

function flashAction(over: Partial<PlanAction> = {}): PlanAction {
  return {
    id: 'fc',
    device: 'fc',
    component: 'rotorflight',
    kind: 'flash',
    current: '4.5.1',
    target: '4.6.0',
    artifact: ARTIFACT,
    reason: '4.5.1 does not satisfy 4.6.x; flash 4.6.0',
    dependsOn: [],
    requiresBackup: true,
    ...over,
  };
}

interface BenchOptions {
  readonly cliDiffAll?: string;
  readonly prepareImage?: () => Promise<FlatImage>;
  readonly restoreAfterFlash?: boolean;
  /** Version the FC reports once it has come back from the flash. */
  readonly versionAfterFlash?: string;
  readonly boardConfigFor?: FcAdapterOptions<MockOwnedLink>['boardConfigFor'];
}

async function bench(options: BenchOptions = {}) {
  const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 7 });
  const device = new MockFcDevice(deviceEnd, {
    fcVersion: '4.5.1',
    cliDiffAll: options.cliDiffAll ?? DUMP,
  });
  const registry = await Registry.open(new MemoryRegistryStore());
  const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
  const session = new LinkSession<MockOwnedLink>();
  const links: MockOwnedLink[] = [new MockOwnedLink(hostEnd)];
  await session.adopt(links[0]!, 'RTFL 4.5.1');

  const dfu = new MockDfuTransport();
  const logs: string[] = [];
  const reconnects: string[] = [];
  const restoreReports: RestoreReport[] = [];
  /** Session phase changes and adapter callbacks, interleaved in real order. */
  const events: string[] = [];
  session.subscribe((state) => events.push(`phase:${state.phase}`));
  const adapter = new FcDeviceAdapter<MockOwnedLink>({
    session,
    registry,
    aircraftId: aircraft.id,
    acquireDfu: async () => dfu,
    reacquireSerial: async (reason) => {
      reconnects.push(reason);
      // A board that has re-enumerated is a NEW port object, and it is running
      // whatever was just written to it.
      device.fcVersion = options.versionAfterFlash ?? '4.6.0';
      const link = new MockOwnedLink(hostEnd);
      links.push(link);
      await session.adopt(link, `RTFL ${device.fcVersion}`);
    },
    prepareImage: options.prepareImage ?? (async () => IMAGE),
    ...(options.boardConfigFor !== undefined ? { boardConfigFor: options.boardConfigFor } : {}),
    // Never reached — `prepareImage` is always supplied here — but required,
    // because an adapter must never guess where firmware comes from.
    locateArtifact: (ref) => `artifacts/${ref.sha256}.hex`,
    ...(options.restoreAfterFlash !== undefined
      ? { restoreAfterFlash: options.restoreAfterFlash }
      : {}),
    cli: FAST_CLI,
    msp: FAST_MSP,
    onLog: (message) => logs.push(message),
    onRestoreReport: (report) => {
      events.push('restore-report');
      restoreReports.push(report);
    },
  });

  return {
    adapter,
    session,
    device,
    registry,
    aircraftId: aircraft.id,
    dfu,
    logs,
    reconnects,
    restoreReports,
    events,
    links,
    /** No port whose device is rebooting may ever be closed. */
    closes: () => links.reduce((total, link) => total + link.closes, 0),
  };
}

describe('FcDeviceAdapter.backup', () => {
  it('verifies the image BEFORE the FC is touched, so a bad artifact costs nothing', async () => {
    // The executor turns a thrown backup into "backup failed, device
    // untouched". That is only true if everything that can refuse happens
    // before the CLI session — a board sitting in DFU with nothing to write is
    // a worse place to discover a hash mismatch.
    const b = await bench({
      prepareImage: async () => {
        throw new Error('sha256 mismatch — manifest pins c149…, fetched 0000…');
      },
    });
    b.adapter.beginAction(flashAction());

    await expect(b.adapter.backup()).rejects.toThrow(/sha256 mismatch/);

    expect(b.device.cliCommands).toEqual([]);
    expect(b.device.inDfuMode).toBe(false);
    expect(b.device.rebootCount).toBe(0);
    expect(b.dfu.connected).toBe(false);
    expect(b.session.canOperate).toBe(true);
  });

  it('takes the dump and drops to the bootloader in ONE CLI session', async () => {
    const b = await bench();
    b.adapter.beginAction(flashAction());

    const artifact = await b.adapter.backup();
    await tick();

    // No window at all between the snapshot and the erase path opening.
    expect(b.device.cliCommands).toEqual(['diff all', 'dfu']);
    expect(b.device.inDfuMode).toBe(true);
    expect(b.registry.listSnapshots(b.aircraftId)).toHaveLength(1);
    expect(artifact?.data).toContain('board_name GOOSKY_F4MINI');
    expect(artifact?.device).toBe('fc');
  });

  it('walks away from the rebooting port instead of closing it', async () => {
    // close()/cancel() against a device mid-re-enumeration wedges Chrome on
    // macOS; `abandon` exists so that path is expressible at all.
    const b = await bench();
    b.adapter.beginAction(flashAction());
    await b.adapter.backup();
    await tick();

    expect(b.closes()).toBe(0);
    expect(b.links[0]!.abandons).toBe(1);
    expect(b.session.link.phase).toBe('handed-over');
    // A hand-over is what permits the reconnect that step two depends on.
    expect(b.session.mayAutoReconnect).toBe(true);
  });

  it('lets an action for another device clear the expectation', async () => {
    // onActionStart fires for EVERY action, and an expectation that outlives
    // its own action is the one way this adapter could send a flight
    // controller to its bootloader when the caller asked for a settings
    // backup. So anything else clears it, and the safe backup is what runs.
    const b = await bench();
    b.adapter.beginAction(flashAction());
    b.adapter.beginAction({
      ...flashAction(),
      id: 'esc',
      device: 'esc',
      component: 'am32',
      target: '2.20',
    });

    await b.adapter.backup();
    await tick();

    expect(b.device.inDfuMode).toBe(false);
    expect(b.device.cliCommands).toEqual(['diff all', 'exit']);
  });
});

describe('FcDeviceAdapter.apply', () => {
  it('refuses to erase when no pre-flash snapshot was captured', async () => {
    // requiresBackup could be false, or a caller could skip backup(). Neither
    // may reach a mass erase: it wipes the config sectors, board identity
    // included, and the dump is the only way back.
    const b = await bench();

    await expect(b.adapter.apply({ action: flashAction() })).rejects.toThrow(
      /no pre-flash settings snapshot/,
    );

    expect(b.dfu.connected).toBe(false);
    expect(b.dfu.flashed).toHaveLength(0);
  });

  it('completes the whole re-enumeration cycle in one call', async () => {
    // The reason this layer did not exist: apply() destroys and recreates its
    // own transport. Serial → DFU → serial → restore → reboot, one await.
    const b = await bench();
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();

    await b.adapter.apply({ action });
    await tick();

    expect([...(b.dfu.flashed[0] ?? [])]).toEqual([1, 2, 3, 4]);
    expect(b.dfu.leftDfu).toBe(true);
    expect(b.reconnects).toHaveLength(1);
    expect(b.device.restoredCommands).toContain('board_name GOOSKY_F4MINI');
    expect(b.device.restoredCommands).toContain('set gov_headspeed = 4400');
    // The link went away twice (dfu, then the save) and was never closed.
    expect(b.closes()).toBe(0);
    expect(b.session.link.phase).toBe('handed-over');
  }, 20_000);

  it('does NOT replay the old board identity over a config the operator confirmed', async () => {
    // The older Goosky factory FC named no board; the operator confirmed
    // GSKY-GOOSKY_F4MINI and that config was spliced in. Replaying the old
    // dump's identity lines would put `manufacturer_id GOOSK` back over it and
    // leave a board whose next flash keys on a config nobody pins. Everything
    // else in the dump is the operator's and still replays.
    const b = await bench({
      boardConfigFor: () => ({
        key: 'GSKY-GOOSKY_F4MINI',
        artifact: ARTIFACT,
        header: { config: 'GOOSKY_F4MINI', board: 'GOOSKY_F4MINI', make: 'GSKY' },
        confirmed: true,
      }),
    });
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    expect(b.device.restoredCommands).not.toContain('board_name GOOSKY_F4MINI');
    expect(b.device.restoredCommands).toContain('set gov_headspeed = 4400');
    expect(b.logs.join('\n')).toContain('not replaying the old board identity over the confirmed config: board_name GOOSKY_F4MINI');
  }, 20_000);

  it('re-marks the accelerometer calibration for 4.6, so the aircraft can arm (ACC CALIB)', async () => {
    // The field-day bug: a 4.5 dump's `…,1` restored verbatim onto 4.6, which
    // requires a key derived from the board's uid. The line was accepted, so
    // nothing was rejected — and the aircraft could never arm.
    const b = await bench({
      cliDiffAll: DUMP.replace('set gov_headspeed = 4400', 'set gov_headspeed = 4400\nset acc_calibration = -1,91,-40,1'),
    });
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    const key = accCalibrationKey('a'.repeat(24));
    expect(b.device.restoredCommands).toContain(`set acc_calibration = -1,91,-40,${key}`);
    expect(b.device.restoredCommands).not.toContain('set acc_calibration = -1,91,-40,1');
    expect(b.logs.join('\n')).toContain('re-marking the accelerometer calibration');
  }, 20_000);

  it('withholds the arming mapping so a restore cannot leave a flyable unknown', async () => {
    const b = await bench();
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    const report = b.restoreReports[0];
    expect(report?.saved).toBe(true);
    expect(report?.heldBack).toEqual(['aux 0 0 0 1950 2050 0 0']);
    // Withheld means NOT sent: the FC cannot arm until the restore is finished.
    expect(b.device.restoredCommands).not.toContain('aux 0 0 0 1950 2050 0 0');
  }, 20_000);

  it('treats a save the firmware refused as a failure, not a warning', async () => {
    // The worst outcome this flow has: the config sectors are erased and
    // NOTHING was written back. Betaflight-lineage `save` writes nothing while
    // a batch is active and has errored, and answers with a prompt instead of
    // rebooting.
    const b = await bench({
      cliDiffAll: [...DUMP.split('\n'), 'gov_mode MODE1'].join('\n'),
    });
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    // An FC left inside a command batch by a previous tool.
    b.device.batchActive = true;

    await expect(b.adapter.apply({ action })).rejects.toThrow(/REFUSED to save/);
    await tick();

    expect(b.device.refusedSaves).toBe(1);
    // The report still reaches the caller — the operator has to be told what
    // the firmware said, not just that something failed.
    expect(b.restoreReports[0]?.saved).toBe(false);
  }, 20_000);

  it('drops the link BEFORE the restore report, so the report has the last word', async () => {
    // There is one status string and a phase change replaces it. A flow that
    // speaks first and drops second buries "3 settings need a decision" under
    // "FC rebooting" — two shipped bugs came from getting this backwards.
    const b = await bench();
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    const handOver = b.events.lastIndexOf('phase:handed-over');
    const report = b.events.indexOf('restore-report');
    expect(report).toBeGreaterThan(-1);
    expect(handOver).toBeLessThan(report);
    expect(b.session.link.detail).toBe('FC rebooting after the save');
  }, 20_000);

  it('will not erase a second time on a snapshot it has already used', async () => {
    // The snapshot describes the board as it was BEFORE the erase. Once it has
    // been replayed it no longer describes anything, and a flash without a
    // fresh one is a flash with no way back.
    const b = await bench();
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    await expect(b.adapter.apply({ action })).rejects.toThrow(/no pre-flash settings snapshot/);
    expect(b.dfu.flashed).toHaveLength(1);
  }, 20_000);

  it('leaves the restore to the plan when the plan owns it', async () => {
    const b = await bench({ restoreAfterFlash: false });
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();

    await b.adapter.apply({ action });

    expect(b.dfu.flashed).toHaveLength(1);
    expect(b.device.restoredCommands).toEqual([]);
    // Still connected: nothing rebooted it after the manifestation.
    expect(b.session.canOperate).toBe(true);
  }, 20_000);

  it('drops to the bootloader itself when nothing told it the action was a flash', async () => {
    // Bare use: no hooks wired, so backup() took the safe snapshot and left
    // the board flying. It must still not flash without one — and it must not
    // simply give up either.
    const b = await bench();
    const action = flashAction();

    const artifact = await b.adapter.backup(); // no beginAction
    await tick();
    expect(b.device.inDfuMode).toBe(false);
    expect(artifact?.data).toContain('board_name GOOSKY_F4MINI');

    await b.adapter.apply({ action });
    await tick();

    expect(b.device.inDfuMode).toBe(true);
    expect(b.dfu.flashed).toHaveLength(1);
    // Two reconnects: one to send `dfu`, one after the manifestation.
    expect(b.reconnects).toHaveLength(2);
  }, 20_000);
});

describe('FcDeviceAdapter.verify', () => {
  it('is false with no evidence at all', async () => {
    const b = await bench();
    expect(await b.adapter.verify('4.6.0')).toBe(false);
  });

  it('reports the version read after manifestation, before the save reboot', async () => {
    const b = await bench();
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    // Read while the link was certainly alive. A read taken here instead would
    // be racing the save's reboot, and a slow reconnect would report a flash
    // that plainly worked as a failure.
    expect(await b.adapter.verify('4.6.0')).toBe(true);
    expect(await b.adapter.verify('4.6.0 (7700f0be)')).toBe(true);
    expect(await b.adapter.verify('4.5.1')).toBe(false);
  }, 20_000);

  it('is false when the FC came back on the wrong version', async () => {
    const b = await bench({ versionAfterFlash: '4.5.1' });
    const action = flashAction();
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    expect(await b.adapter.verify('4.6.0')).toBe(false);
  }, 20_000);

  it('verifies a local library build by its SHA-256 prefix after DFU manifestation', async () => {
    const b = await bench();
    const action = {
      ...flashAction(),
      target: '89e6476a',
      artifact: {
        sha256: '89e6476a0123456789abcdef0123456789abcdef0123456789abcdef01234567',
        url: 'local://rotorflight_4.6.0_STM32F405.hex',
        redistributable: false,
      },
    };
    b.adapter.beginAction(action);
    await b.adapter.backup();
    await tick();
    await b.adapter.apply({ action });
    await tick();

    expect(await b.adapter.verify('89e6476a')).toBe(true);
    expect(await b.adapter.verify('89e6476a (89e6476a)')).toBe(true);
    expect(await b.adapter.verify('deadbeef')).toBe(false);
  }, 20_000);
});

describe('FcDeviceAdapter.apply — restore-settings', () => {
  it('replays a stored snapshot and commits it', async () => {
    const b = await bench();
    const snapshot = await b.registry.addSnapshot(b.aircraftId, {
      versions: { rotorflight: '4.5.1' },
      settingsDump: DUMP,
    });

    await b.adapter.apply({
      action: {
        id: 'fc-settings',
        device: 'fc',
        component: 'rotorflight',
        kind: 'restore-settings',
        snapshotId: snapshot.id,
        reason: `restore settings from snapshot ${snapshot.id}`,
        dependsOn: [],
        requiresBackup: true,
      },
    });
    await tick();

    expect(b.device.restoredCommands).toContain('set gov_headspeed = 4400');
    expect(b.restoreReports[0]?.saved).toBe(true);
    expect(b.dfu.connected).toBe(false); // nothing was flashed
  }, 20_000);

  it('refuses a snapshot with no dump rather than committing nothing', async () => {
    const b = await bench();
    const snapshot = await b.registry.addSnapshot(b.aircraftId, { versions: {} });

    await expect(
      b.adapter.apply({
        action: {
          id: 'fc-settings',
          device: 'fc',
          component: 'rotorflight',
          kind: 'restore-settings',
          snapshotId: snapshot.id,
          reason: 'restore',
          dependsOn: [],
          requiresBackup: true,
        },
      }),
    ).rejects.toThrow(/no settings dump/);
  });
});

describe('planRestoresFcSettings', () => {
  it('is true only when the plan carries its own FC restore action', () => {
    expect(planRestoresFcSettings({ actions: [flashAction()] })).toBe(false);
    expect(
      planRestoresFcSettings({
        actions: [
          flashAction(),
          {
            id: 'fc-settings',
            device: 'fc',
            component: 'rotorflight',
            kind: 'restore-settings',
            reason: 'restore',
            dependsOn: [],
            requiresBackup: true,
          },
        ],
      }),
    ).toBe(true);
    // An ESC action is not an FC restore.
    expect(
      planRestoresFcSettings({
        actions: [{ ...flashAction(), id: 'esc', device: 'esc', component: 'am32' }],
      }),
    ).toBe(false);
  });
});
