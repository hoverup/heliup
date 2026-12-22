// SPDX-License-Identifier: GPL-3.0-only

/**
 * The engine driving the hardware — the thing heliup has had the parts for
 * since M0 and has never once done.
 *
 * These tests are `applyPlan` over the real adapters and the mock devices: a
 * plan built by `planUpgrade` moving an aircraft onto a baseline as a unit, and a
 * plan built by `planRollback` taking it back. What they pin is the behaviour
 * that only exists at this level — that a failed FC flash never cascades into
 * a passthrough flash against a dead FC, and that a rollback replays the
 * snapshot exactly once.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockDfuTransport,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  adapterFor,
  applyPlan,
  loadManifest,
  planRollback,
  planUpgrade,
  type ActionResult,
  type ApplyHooks,
  type ArtifactRef,
  type FlatImage,
  type Plan,
  type PlanAction,
} from '@heliup/core';
import { MockFourWayDevice } from '@heliup/upstream';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { LinkSession } from '../state/session.js';
import { MockOwnedLink, seedEscFlash } from './mockLink.js';
import { heliupAdapters } from './index.js';
import { MemoryEscBackupStore } from '../testing/memoryStores.js';

const manifest = loadManifest(manifestJson);
const FAST_CLI = { timeoutMs: 500, settleMs: 10 };
const FAST_MSP = { timeoutMs: 500 };
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const IMAGE: FlatImage = { startAddress: 0x08000000, image: Uint8Array.of(1, 2, 3, 4) };

const DUMP = [
  '# version',
  'batch start',
  'board_name GOOSKY_F4MINI',
  'mcu_id aaaaaaaaaaaaaaaaaaaaaaaa',
  'set gov_headspeed = 4400',
  'aux 0 0 0 1950 2050 0 0',
  'batch end',
].join('\n');


interface BenchOptions {
  /** What the FC reports once it has come back from a flash. */
  readonly versionAfterFlash?: string;
  readonly acquireDfu?: () => Promise<MockDfuTransport>;
  readonly hardwareTarget?: string;
}

async function bench(options: BenchOptions = {}) {
  const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 17 });
  const device = new MockFcDevice(deviceEnd, {
    fcVersion: '4.5.1',
    cliDiffAll: DUMP,
    escCount: 1,
    // The ESC action's pack gate reads this over MSP on the live link, in the
    // same breath as entering passthrough. There is no stub to hand it an
    // answer with any more.
    battery: { cellCount: 6, capacity: 5000, voltage: 24.6, amps: 0 },
    // The ESC on the far side of the hand-over. The FC relays to whatever is
    // wired to its motor outputs and knows nothing about it, so the test
    // supplies it rather than describing it to the FC.
    fourWayDevice: (transport, onExit) =>
      new MockFourWayDevice(transport, {
        escCount: 1,
        version: '2.20',
        name: 'GOOSKY_3S_F421',
        onExit,
      }),
  });
  seedEscFlash(device);
  const registry = await Registry.open(new MemoryRegistryStore());
  const aircraft = await registry.upsertAircraft({
    stm32Uid: 'a'.repeat(24),
    hardwareTarget: options.hardwareTarget ?? 'STM32F405',
  });
  const session = new LinkSession<MockOwnedLink>();
  await session.adopt(new MockOwnedLink(hostEnd), 'RTFL 4.5.1');

  const dfu = new MockDfuTransport();
  const backups = new MemoryEscBackupStore();
  const logs: string[] = [];
  const progress: number[] = [];
  const reacquireSerial = async (): Promise<void> => {
    if (options.versionAfterFlash !== undefined) device.fcVersion = options.versionAfterFlash;
    await session.adopt(new MockOwnedLink(hostEnd), `RTFL ${device.fcVersion}`);
  };

  return {
    device,
    registry,
    session,
    dfu,
    backups,
    logs,
    progress,
    aircraftId: aircraft.id,
    adapterOptions: {
      fc: {
        session,
        registry,
        aircraftId: aircraft.id,
        acquireDfu: options.acquireDfu ?? (async () => dfu),
        reacquireSerial,
        prepareImage: async () => IMAGE,
        locateArtifact: (ref: ArtifactRef) => `artifacts/${ref.sha256}.hex`,
        cli: FAST_CLI,
        msp: FAST_MSP,
        onLog: (message: string) => logs.push(message),
        onProgress: (fraction: number) => progress.push(fraction),
      },
      esc: {
        session,
        reacquireSerial,
        aircraftId: aircraft.id,
        escIndex: 0,
        image: Uint8Array.from({ length: 4096 }, (_, i) => (i * 11) & 0xff),
        imageVersion: '2.20',
        backups,
        confirm: async () => true,
        msp: FAST_MSP,
        fourWay: { timeoutMs: 500 },
        settleMs: 0,
        onLog: (message: string) => logs.push(message),
      },
    },
  };
}

/**
 * The plan engine's hooks, with the adapters' own wiring composed in.
 *
 * A caller that supplies hooks MUST call through to the ones `heliupAdapters`
 * built: `onActionStart` is how the FC adapter learns whether the backup it is
 * about to take precedes an erase or a restore.
 */
const desired = (version: string) =>
  ({ kind: 'desired', version, templateId: 'rf-2.3', appliedAt: '2026-08-01T00:00:00Z' }) as const;

function recordingHooks(base: ApplyHooks, events: string[]): ApplyHooks {
  return {
    onActionStart: (action: PlanAction) => {
      events.push(`start:${action.id}`);
      base.onActionStart?.(action);
    },
    onBackup: (action: PlanAction) => events.push(`backup:${action.id}`),
    onActionResult: (action: PlanAction, result: ActionResult) =>
      events.push(`${result.status}:${action.id}`),
  };
}

describe('applyPlan over the app adapters', () => {
  it('moves an aircraft onto a baseline as a unit', async () => {
    const b = await bench({ versionAfterFlash: '4.6.0' });
    const plan = planUpgrade({
      manifest,
      aircraft: {
        id: b.aircraftId,
        hardwareTarget: 'STM32F405',
        devices: {
          fc: { version: '4.5.1', intent: desired('4.6.0') },
          esc: { version: '1.99', intent: desired('2.20') },
        },
      },
    });
    expect(plan.actions.map((action) => `${action.id}:${action.kind}`)).toEqual([
      'fc:flash',
      'esc:flash',
    ]);

    const built = heliupAdapters({ plan, ...b.adapterOptions });
    const events: string[] = [];
    const report = await applyPlan(plan, {
      adapters: built.adapters,
      hooks: recordingHooks(built.hooks, events),
    });
    await tick();

    // `ok` alone is the smaller claim — nothing failed. `completed` is the one
    // that says the aircraft actually moved.
    expect(report.ok).toBe(true);
    expect(report.completed).toBe(true);
    expect(events).toEqual([
      'start:fc',
      'backup:fc',
      'done:fc',
      'start:esc',
      'backup:esc',
      'done:esc',
    ]);
    // The FC went serial → DFU → serial → restored, inside one apply().
    expect(b.dfu.flashed).toHaveLength(1);
    expect(b.device.restoredCommands).toContain('set gov_headspeed = 4400');
    // …and the arming mapping is still withheld, so it cannot fly yet.
    expect(b.device.restoredCommands).not.toContain('aux 0 0 0 1950 2050 0 0');
    // The ESC was flashed through the FC that had just been flashed.
    expect(await b.backups.list(b.aircraftId)).toHaveLength(1);
    // Progress has to be wired at construction: `applyPlan` builds its own
    // ApplyContext and never passes `onProgress` through.
    expect(b.progress.length).toBeGreaterThan(0);
  }, 60_000);

  it('never cascades a failed FC flash into a flash through that FC', async () => {
    // The reason the ESC action depends on the FC action at all. A passthrough
    // flash needs a working FC on the other end of the cable, and an FC whose
    // own flash just failed is the last thing to run one through.
    const b = await bench({
      acquireDfu: async () => {
        throw new Error('no DFU device appeared on USB');
      },
    });
    const plan = planUpgrade({
      manifest,
      aircraft: {
        id: b.aircraftId,
        hardwareTarget: 'STM32F405',
        devices: {
          fc: { version: '4.5.1', intent: desired('4.6.0') },
          esc: { version: '1.99', intent: desired('2.20') },
        },
      },
    });

    const built = heliupAdapters({ plan, ...b.adapterOptions });
    const events: string[] = [];
    const report = await applyPlan(plan, {
      adapters: built.adapters,
      hooks: recordingHooks(built.hooks, events),
    });

    expect(report.ok).toBe(false);
    expect(report.completed).toBe(false);
    expect(report.results.map((result) => `${result.actionId}:${result.status}`)).toEqual([
      'fc:failed',
      'esc:skipped',
    ]);
    expect(report.results[1]?.error).toContain('dependency "fc" did not complete');
    // Nothing at all reached the ESC: passthrough was never even entered.
    expect(b.device.fourway).toBeUndefined();
    // And the way back exists — the snapshot was taken before the erase.
    expect(b.registry.listSnapshots(b.aircraftId)).toHaveLength(1);
    expect(report.results[0]?.backup?.data).toContain('board_name GOOSKY_F4MINI');
  }, 30_000);

  it('takes an aircraft back to a snapshot, replaying it exactly once', async () => {
    // "And back" is half the product. The rollback plan carries its own
    // restore action, so the flash must NOT restore as well — replaying a
    // 300-line dump twice is two reboots and two chances to go wrong.
    const b = await bench({ versionAfterFlash: '4.6.0' });
    const snapshot = await b.registry.addSnapshot(b.aircraftId, {
      baselineId: 'rf-2.2-stable',
      versions: { rotorflight: '4.6.0' },
      settingsDump: DUMP,
      note: 'known good',
    });
    const plan = planRollback({
      snapshot,
      aircraft: {
        id: b.aircraftId,
        hardwareTarget: 'STM32F405',
        devices: { fc: { version: '4.5.1' } },
      },
      manifest,
    });
    expect(plan.actions.map((action) => `${action.id}:${action.kind}`)).toEqual([
      'fc:flash',
      'fc-settings:restore-settings',
    ]);

    const built = heliupAdapters({ plan, ...b.adapterOptions });
    const events: string[] = [];
    const report = await applyPlan(plan, {
      adapters: built.adapters,
      hooks: recordingHooks(built.hooks, events),
    });
    await tick();

    expect(report.ok).toBe(true);
    expect(events).toEqual([
      'start:fc',
      'backup:fc',
      'done:fc',
      'start:fc-settings',
      'backup:fc-settings',
      'done:fc-settings',
    ]);
    const replays = b.device.restoredCommands.filter(
      (command) => command === 'set gov_headspeed = 4400',
    );
    expect(replays).toHaveLength(1);
    // Two snapshots now: the one being rolled back to, and the state it was
    // rolled back FROM — a rollback that cannot itself be undone is a trap.
    expect(b.registry.listSnapshots(b.aircraftId).length).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('refuses to erase when the planner resolved no image', async () => {
    // A real find rather than a hypothetical: `planUpgrade` looks artifacts up
    // by `aircraft.hardwareTarget`, and `detectAircraft` fills that from the
    // FC's BOARD name (GOOSKY_F4MINI) while the manifest keys images by MCU
    // TARGET name (STM32F405). So a plan built from a detected aircraft today
    // carries an `artifact-missing` warning and no image at all.
    const b = await bench({ hardwareTarget: 'GOOSKY_F4MINI' });
    const plan = planUpgrade({
      manifest,
      aircraft: {
        id: b.aircraftId,
        hardwareTarget: 'GOOSKY_F4MINI',
        devices: { fc: { version: '4.5.1', intent: desired('4.6.0') } },
      },
    });
    expect(plan.warnings.map((warning) => warning.code)).toContain('artifact-missing');
    expect(plan.actions[0]?.artifact).toBeUndefined();

    const built = heliupAdapters({ plan, ...b.adapterOptions });
    const report = await applyPlan(plan, { adapters: built.adapters, hooks: built.hooks });

    expect(report.results[0]?.status).toBe('failed');
    expect(report.results[0]?.error).toContain('backup failed, device untouched');
    // Refused with the board still flying: no CLI session, no `dfu`.
    expect(b.device.cliCommands).toEqual([]);
    expect(b.device.inDfuMode).toBe(false);
  }, 30_000);
});

describe('a helicopter with two ESCs', () => {
  /** A plan shaped like the one a real ESC sweep produces: a step each. */
  const twoEscPlan = (): Plan => ({
    id: 'plan-1',
    createdAt: '2026-08-05T12:00:00.000Z',
    targetBaselineId: 'rf-2.3',
    actions: [
      {
        id: 'esc-0',
        device: 'esc',
        escIndex: 0,
        component: 'am32',
        kind: 'flash',
        target: '2.20',
        reason: 'out of date',
        dependsOn: [],
        requiresBackup: true,
      },
      {
        id: 'esc-1',
        device: 'esc',
        escIndex: 1,
        component: 'am32',
        kind: 'flash',
        target: '2.20',
        reason: 'out of date',
        dependsOn: [],
        requiresBackup: true,
      },
    ],
    warnings: [],
  });

  it('builds a DIFFERENT adapter for each ESC step', async () => {
    // `EscDeviceAdapter` fixes its `escIndex` at construction, so one shared
    // instance would back up, write and verify the SAME ESC twice while the
    // report claimed two were done — a tail motor left on old firmware and a
    // report saying otherwise.
    const b = await bench();
    const plan = twoEscPlan();
    const built = heliupAdapters({ plan, ...b.adapterOptions });
    const [first, second] = plan.actions.map((action) => adapterFor(built.adapters, action));
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
  });

  it('still resolves ONE adapter for a plan that names no index', async () => {
    // A plan built from a remembered detection has a single `esc` step and no
    // `escIndex`; it falls back to the index the caller chose, which is the
    // behaviour that existed before per-ESC steps.
    const b = await bench();
    const plan: Plan = {
      ...twoEscPlan(),
      actions: [
        {
          id: 'esc',
          device: 'esc',
          component: 'am32',
          kind: 'flash',
          target: '2.20',
          reason: 'out of date',
          dependsOn: [],
          requiresBackup: true,
        },
      ],
    };
    const built = heliupAdapters({ plan, ...b.adapterOptions });
    expect(adapterFor(built.adapters, plan.actions[0]!)).toBe(built.esc);
  });
});
