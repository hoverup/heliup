// SPDX-License-Identifier: GPL-3.0-only

/**
 * The job runner, which is now the ONLY implementation of "confirm this plan
 * and apply it" in the product.
 *
 * `app/src/flows/jobPanel.test.ts` tests the same sequence through the browser
 * panel and `packages/cmd/src/write.test.ts` tests it through the binary. What
 * is tested HERE is the part neither host may re-decide: the empty-selection
 * refusal, the pull-in that must be agreed to before anything runs, and — new,
 * because a second host made it real — that a host with no DFU transport is
 * refused BEFORE step 1 rather than at the bootloader with the board erased.
 */

import { describe, expect, it } from 'vitest';
import {
  escRestoreAction,
  MemoryRegistryStore,
  MockDfuTransport,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  type ArtifactRef,
  loadManifest,
  type EscReading,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import migrationsJson from '@heliup/manifest/data/migrations.json';
import { parseMigrationRules } from '@heliup/upstream';
import { AircraftSession } from '../state/aircraftSession.js';
import { LinkSession } from '../state/session.js';
import { MockOwnedLink } from '../adapters/mockLink.js';
import { MemoryEscBackupStore } from '../testing/memoryStores.js';
import { detectAircraft } from '../detect.js';
import { createJobRunner, NO_DFU_ON_THIS_HOST } from './jobRunner.js';
import type { JobRunnerOptions, RejectionRequest } from './jobRunner.js';
import type { AppLink } from '../adapters/types.js';
import { sha256Hex } from '../flash/artifacts.js';
import type { BoardChoiceRequest } from '../flash/boardChoice.js';

const manifest = loadManifest(manifestJson);
const FAST_MSP = { timeoutMs: 500 };

const DUMP = ['# version', 'board_name GOOSKY_F4MINI', 'mcu_id cafe0123beef4567deadd00d'].join(
  '\n',
);

async function build(
  overrides: Partial<JobRunnerOptions<MockOwnedLink>> = {},
  options: { readonly escs?: boolean } = {},
) {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 17 });
  new MockFcDevice(device, {
    fcVersion: '4.5.1',
    uid: 'cafe0123beef4567deadd00d',
    cliDiffAll: DUMP,
  });
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const detect = await detectAircraft({ transport: host, registry, msp: FAST_MSP });
  // The rf-2.3 template, applied — the intents every plan below derives from.
  await registry.applyAircraftTemplate(detect.aircraft.id, manifest.baseline('rf-2.3'));
  const session = new LinkSession<MockOwnedLink>();
  await session.adopt(new MockOwnedLink(host), 'RTFL 4.5.1');

  const logs: string[] = [];
  const runner = createJobRunner<MockOwnedLink>({
    session,
    registry,
    manifest,
    escBackups: new MemoryEscBackupStore(),
    locateArtifact: (ref) => `artifacts/${ref.sha256}.hex`,
    reacquireSerial: async () => {
      await session.adopt(new MockOwnedLink(host), 'RTFL 4.5.1');
    },
    confirm: async () => true,
    onLog: (message) => logs.push(message),
    ...(options.escs === true
      ? {
          chooseEscImage: async () => ({ escIndex: 0, image: Uint8Array.of(1, 2, 3, 4) }),
        }
      : {}),
    ...overrides,
  });

  const aircraft = AircraftSession.begin(detect);
  if (options.escs === true) {
    aircraft.observe(
      { escs: [{ index: 0, info: { version: '1.99' } as EscReading['info'] }] },
      new Date().toISOString(),
    );
  }
  return { runner, aircraft, logs, session, registry };
}

describe('createJobRunner', () => {
  // The whole reason `acquireDfu` became optional. Without this the FC step
  // fails at the moment the bootloader is asked for, which is AFTER the board
  // has been sent to it — a helicopter in DFU with nothing written.
  it('refuses a flight-controller flash before step 1 on a host with no DFU transport', async () => {
    const { runner, aircraft } = await build();
    const phase = runner.plan(aircraft);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    const blockers = runner.blockers(phase.job.plan);
    expect(blockers.map((blocker) => blocker.device)).toContain('fc');
    expect(blockers[0]?.message).toContain('DFU bootloader');

    const ended = await runner.start();
    // Still the plan. Nothing ran, so there is nothing to report — a refusal
    // is not an outcome. And it is refused HERE rather than by `runJob`, which
    // sees an FC adapter and cannot see that it has no bootloader to reach.
    expect(ended.kind).toBe('planned');
  });

  it('drives the flight controller when the host CAN reach a bootloader', async () => {
    const { runner, aircraft } = await build({
      acquireDfu: async () => {
        throw new Error('not reached in this test');
      },
    });
    const phase = runner.plan(aircraft);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    expect(runner.blockers(phase.job.plan)).toEqual([]);
  });

  it('refreshes stale AircraftSession from Registry when planning', async () => {
    const { runner, aircraft, registry } = await build(
      {
        acquireDfu: async () => {
          throw new Error('not reached in this test');
        },
      },
      { escs: true },
    );
    // Freeze a stale AircraftSession copy (snapshot of aircraft before ESC 0 update).
    const staleSession = aircraft.withAircraft(
      JSON.parse(JSON.stringify(aircraft.detect.aircraft)),
    );
    const target = manifest.baseline('rf-2.3').installTarget('am32') ?? '2.20';

    // Update Registry directly without calling staleSession.withAircraft(...).
    await registry.recordAircraftDetection(staleSession.aircraftId, [
      { device: 'esc-0', version: target, source: 'msp' },
    ]);

    const phase = runner.plan(staleSession);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    const esc0 = phase.job.plan.actions.find((a) => a.id === 'esc-0');
    expect(esc0?.current).toBe(target);
    expect(esc0?.kind).toBe('noop');
  });

  // Nothing ticked never means everything: an empty selection widened to a
  // full plan is a mass erase.
  it('refuses an empty selection rather than widening it', async () => {
    const { runner, aircraft, logs } = await build({ acquireDfu: async () => ({}) as never });
    runner.plan(aircraft);
    const ended = await runner.start([]);
    expect(ended.kind).toBe('planned');
    expect(logs.join('\n')).toContain('will not read an empty selection as "everything"');
  });

  // `subsetPlan`'s `pulledIn` must be agreed to before anything is written. A
  // host with no way to ask gets the SAFE answer, which is no.
  it('refuses a run that would pull something in when nobody can be asked', async () => {
    const { runner, aircraft, logs } = await build(
      { acquireDfu: async () => ({}) as never },
      { escs: true },
    );
    const phase = runner.plan(aircraft);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    const escStep = phase.job.plan.actions.find((action) => action.device === 'esc');
    expect(escStep).toBeDefined();
    const ended = await runner.start([escStep!.id]);
    expect(ended.kind).toBe('planned');
    expect(logs.join('\n')).toContain('were not agreed to');
  });

  it('shows the closure and runs it once it is agreed to', async () => {
    const asked: string[][] = [];
    const { runner, aircraft } = await build(
      {
        acquireDfu: async () => ({}) as never,
        confirmPulledIn: async (lines) => {
          asked.push([...lines]);
          return true;
        },
        // No yes for the job itself, so nothing is written — this test is about
        // the closure being SHOWN, not about the flash.
        confirm: async () => false,
      },
      { escs: true },
    );
    const phase = runner.plan(aircraft);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    const escStep = phase.job.plan.actions.find((action) => action.device === 'esc')!;
    await runner.start([escStep.id]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.join(' ')).toMatch(/fc/i);
  });

  /**
   * A RESTORE IS A PLAN STEP, and the runner must be able to take one.
   *
   * `Restore firmware…` and `Restore settings…` were buttons on the ESC card,
   * each with its own image choice, its own confirmation, its own pack gate and
   * no `applyPlan` at all — the third-door shape. They are steps now, so they
   * go through this object, and two things about that have to hold: a restore
   * carries a BACKUP rather than a target version, and it needs no image
   * question, so a host with no `chooseEscImage` must not be refused for one.
   */
  it('takes a staged ESC restore as an ordinary step, with no image question', async () => {
    const { runner, aircraft } = await build({ acquireDfu: async () => ({}) as never });
    const phase = runner.plan(aircraft, [
      escRestoreAction({
        escIndex: 1,
        backupId: 'esc1-2026-08-06T20-32-20Z',
        takenAt: '2026-08-06T20:32:20Z',
        version: '2.19',
        what: 'firmware',
      }),
    ]);
    if (phase.kind !== 'planned') throw new Error('expected a plan');
    const step = phase.job.plan.actions.find((action) => action.id === 'esc-1-restore-firmware');
    expect(step?.kind).toBe('restore-image');
    expect(step?.backupId).toBe('esc1-2026-08-06T20-32-20Z');
    // NO TARGET, so `applyPlan` reads nothing back — which is the honest
    // outcome: an AM32 ESC reports its version out of the settings page, and
    // the restored application only rewrites that after a power cycle.
    expect(step?.target).toBeUndefined();
    // ...and it is not blocked for want of an image question it does not ask.
    expect(
      runner.blockers(phase.job.plan).filter((blocker) => blocker.device === 'esc'),
    ).toEqual([]);
  });

  describe('an FC that does not name its board (older Goosky factory build)', () => {
    const PIN_DUMP = [
      '# Rotorflight / STM32F405 (S405) 4.5.0 Jun  2 2025 / 21:14:34 (e77d192) MSP API: 12.8',
      'manufacturer_id GOOSK',
      'resource MOTOR 1 C08',
      'resource SERVO 1 B04',
      'resource LED_STRIP 1 C09',
    ].join('\n');
    const CONFIG = [
      '# Rotorflight / STM32F405 (S405) 4.5.1',
      'board_name GOOSKY_F4MINI',
      'manufacturer_id GSKY',
      'resource MOTOR 1 C08',
      'resource SERVO 1 B04',
    ].join('\n');
    const WRONG = ['# Rotorflight / STM32F405 (S405) 4.6.0', 'board_name OTHER', 'resource MOTOR 1 B06'].join('\n');

    async function unnamed(overrides: Partial<JobRunnerOptions<MockOwnedLink>> = {}, withSnapshot = true) {
      const files = new Map<string, Uint8Array>();
      const candidates: { key: string; artifact: ArtifactRef }[] = [];
      for (const [key, text] of [
        ['GSKY-GOOSKY_F4MINI', CONFIG],
        ['OTHR-OTHER', WRONG],
      ] as const) {
        const bytes = new TextEncoder().encode(text);
        const sha256 = await sha256Hex(bytes);
        files.set(`artifacts/${sha256}.config`, bytes);
        candidates.push({ key, artifact: { url: `https://example.test/${key}`, sha256, redistributable: true as const } });
      }
      const built = await build({
        acquireDfu: async () => {
          throw new Error('not reached: the image is refused before the backup');
        },
        locateArtifact: (ref) => `artifacts/${ref.sha256}.config`,
        fetchImpl: async (path) => {
          const bytes = files.get(path);
          return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes.slice().buffer);
        },
        boardConfigFor: () => ({
          key: 'GOOSK-(no board name)',
          header: { config: 'unnamed', board: 'unnamed', make: 'GOOSK' },
          unnamed: { manufacturerId: 'GOOSK', targetName: 'STM32F405', candidates },
        }),
        // Stop before the backup: the run is only here to show which board
        // config the adapter is handed.
        prepareImage: async () => {
          throw new Error('stop after the board question');
        },
        ...overrides,
      });
      if (withSnapshot) {
        const record = built.registry.listAircraft()[0]!;
        await built.registry.addSnapshot(record.id, { versions: { rotorflight: '4.5.0' }, settingsDump: PIN_DUMP });
      }
      return built;
    }

    it('REFUSES before anything runs when the host cannot ask', async () => {
      const { runner, aircraft, logs } = await unnamed();
      runner.plan(aircraft);
      const ended = await runner.start();
      expect(ended.kind).toBe('planned');
      expect(logs.join('\n')).toContain('does not name its board, and this host cannot ask');
    });

    it('REFUSES when there is no snapshot to read the pin map from', async () => {
      const { runner, aircraft, logs } = await unnamed({ chooseBoardConfig: async () => 'GSKY-GOOSKY_F4MINI' }, false);
      runner.plan(aircraft);
      expect((await runner.start()).kind).toBe('planned');
      expect(logs.join('\n')).toContain('no settings snapshot to read its pin map from');
    });

    it('offers ONLY the full match, and a run starts only on an offered key', async () => {
      const asked: BoardChoiceRequest[] = [];
      const { runner, aircraft, logs } = await unnamed({
        chooseBoardConfig: async (request) => {
          asked.push(request);
          return 'GSKY-GOOSKY_F4MINI';
        },
      });
      runner.plan(aircraft);
      await runner.start();
      expect(asked).toHaveLength(1);
      expect(asked[0]!.manufacturerId).toBe('GOOSK');
      expect(asked[0]!.offered.map((candidate) => candidate.key)).toEqual(['GSKY-GOOSKY_F4MINI']);
      expect(asked[0]!.ruledOut.map((candidate) => [candidate.key, candidate.reason])).toEqual([
        ['OTHR-OTHER', '1 of 1 pins differ (MOTOR 1)'],
      ]);
      expect(logs.join('\n')).toContain('board confirmed: GSKY-GOOSKY_F4MINI (2 of 2 pins agree');
    });

    it('treats a ruled-out key, or no answer, as stop', async () => {
      for (const answer of ['OTHR-OTHER', undefined]) {
        const { runner, aircraft, logs } = await unnamed({ chooseBoardConfig: async () => answer });
        runner.plan(aircraft);
        expect((await runner.start()).kind).toBe('planned');
        expect(logs.join('\n')).toContain('no board was confirmed');
      }
    });
  });

  describe('settling a restore inside the run (a Goosky factory config onto 4.6)', () => {
    // Every Goosky factory config carries `gov_mode = MODE1`, which 4.6 no
    // longer accepts, so every first flash of a stock S2 ends unable to arm.
    // The terminal used to stop there and send the operator to the web app.
    const FACTORY_DUMP = [
      '# version',
      '# Rotorflight / STM32F405 (S405) 4.5.1 Jun  2 2025 / 21:14:34 (e77d192) MSP API: 12.8',
      'board_name GOOSKY_F4MINI',
      'mcu_id cafe0123beef4567deadd00d',
      'set gov_mode = MODE1',
      'set gov_headspeed = 4400',
      'aux 0 0 0 1645 2090 0 0',
    ].join('\n');

    async function flashBench(
      overrides: Partial<JobRunnerOptions<MockOwnedLink>> = {},
      reject: readonly string[] = ['set gov_mode = MODE1'],
    ) {
      const [host, deviceEnd] = MockSerialTransport.pair({ chunkSize: 17 });
      const device = new MockFcDevice(deviceEnd, {
        fcVersion: '4.5.1',
        uid: 'cafe0123beef4567deadd00d',
        cliDiffAll: FACTORY_DUMP,
        rejectCommands: reject,
      });
      const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
      const detect = await detectAircraft({ transport: host, registry, msp: FAST_MSP });
      await registry.applyAircraftTemplate(detect.aircraft.id, manifest.baseline('rf-2.3'));
      const session = new LinkSession<MockOwnedLink>();
      await session.adopt(new MockOwnedLink(host), 'RTFL 4.5.1');
      const logs: string[] = [];
      const completed: unknown[] = [];
      const runner = createJobRunner<MockOwnedLink>({
        session,
        registry,
        manifest,
        escBackups: new MemoryEscBackupStore(),
        locateArtifact: (ref) => `artifacts/${ref.sha256}.hex`,
        acquireDfu: async () => new MockDfuTransport(),
        prepareImage: async () => ({ startAddress: 0x08000000, image: Uint8Array.of(1, 2, 3, 4) }),
        reacquireSerial: async () => {
          device.fcVersion = '4.6.0';
          await session.adopt(new MockOwnedLink(host), 'RTFL 4.6.0');
        },
        confirm: async () => true,
        migrationRules: parseMigrationRules(migrationsJson),
        onRestoreCompleted: (report) => completed.push(report),
        onLog: (message) => logs.push(message),
        cli: { timeoutMs: 500, settleMs: 10 },
        msp: FAST_MSP,
        ...overrides,
      });
      const aircraft = AircraftSession.begin(detect);
      return { runner, aircraft, device, logs, completed };
    }

    it('asks about the unverified governor rule, applies it, and re-enables arming', async () => {
      const asked: RejectionRequest[] = [];
      const { runner, aircraft, device, completed } = await flashBench({
        settleRejection: async (request) => {
          asked.push(request);
          return 'apply';
        },
      });
      runner.plan(aircraft);
      const ended = await runner.start();
      expect(ended.kind).toBe('finished');

      expect(asked.map((request) => request.resolution.line)).toEqual(['set gov_mode = MODE1']);
      expect(asked[0]?.resolution.status).toBe('proposed');
      expect(asked[0]?.resolution.replacement).toBe('set gov_mode = ELECTRIC');
      expect(asked[0]?.fromVersion).toBe('4.5.1');
      // The fix and THEN the withheld arm line, replayed by the completion.
      const sent = device.restoredCommands;
      expect(sent).toContain('set gov_mode = ELECTRIC');
      expect(sent.indexOf('aux 0 0 0 1645 2090 0 0')).toBeGreaterThan(
        sent.indexOf('set gov_mode = ELECTRIC'),
      );
      expect(completed).toHaveLength(1);
      if (ended.kind !== 'finished') throw new Error('unreachable');
      const notes = ended.job.notes.map((note) => note.message).join('\n');
      expect(notes).toContain('arming was re-enabled');
      expect(notes).not.toContain('cannot arm');
    }, 30_000);

    it('leaves the aircraft unable to arm when the operator does not decide', async () => {
      const { runner, aircraft, device, completed, logs } = await flashBench({
        settleRejection: async () => undefined,
      });
      runner.plan(aircraft);
      const ended = await runner.start();
      if (ended.kind !== 'finished') throw new Error('expected a finished job');

      expect(device.restoredCommands).not.toContain('aux 0 0 0 1645 2090 0 0');
      expect(device.restoredCommands).not.toContain('set gov_mode = ELECTRIC');
      expect(completed).toHaveLength(0);
      expect(logs.join('\n')).toContain('gov_mode left unsettled');
      expect(ended.job.notes.map((note) => note.message).join('\n')).toContain('cannot arm');
    }, 30_000);

    it('completes on its own when nothing was rejected — the gate\'s green path', async () => {
      const asked: RejectionRequest[] = [];
      const { runner, aircraft, device, completed } = await flashBench(
        {
          settleRejection: async (request) => {
            asked.push(request);
            return 'apply';
          },
        },
        [],
      );
      runner.plan(aircraft);
      expect((await runner.start()).kind).toBe('finished');
      expect(asked).toHaveLength(0);
      expect(device.restoredCommands).toContain('aux 0 0 0 1645 2090 0 0');
      expect(completed).toHaveLength(1);
    }, 30_000);

    it('completes on its own when nothing was rejected even without settleRejection or migrationRules', async () => {
      const { runner, aircraft, device, completed } = await flashBench(
        {
          settleRejection: undefined,
          migrationRules: undefined,
        },
        [],
      );
      runner.plan(aircraft);
      const ended = await runner.start();
      expect(ended.kind).toBe('finished');
      expect(device.restoredCommands).toContain('aux 0 0 0 1645 2090 0 0');
      expect(completed).toHaveLength(1);
      if (ended.kind !== 'finished') throw new Error('unreachable');
      const notes = ended.job.notes.map((note) => note.message).join('\n');
      expect(notes).toContain('arming was re-enabled');
      expect(notes).not.toContain('cannot arm');
    }, 30_000);

    it('without a host that can ask, leaves the gate exactly as before', async () => {
      const { runner, aircraft, device, completed } = await flashBench();
      runner.plan(aircraft);
      const ended = await runner.start();
      if (ended.kind !== 'finished') throw new Error('expected a finished job');
      expect(device.restoredCommands).not.toContain('aux 0 0 0 1645 2090 0 0');
      expect(completed).toHaveLength(0);
      expect(ended.job.notes.map((note) => note.message).join('\n')).toContain('cannot arm');
    }, 30_000);
  });

  it('exports the host-facing reason as one string, so both surfaces say it identically', () => {
    expect(NO_DFU_ON_THIS_HOST).toContain('DFU bootloader');
  });
});

// A compile-time check that a real serial transport satisfies what the runner
// wants of a link. `NodeSerialTransport` is checked against `AppLink` in
// `@heliup/node`; this pins the mock, which is what every test above rides on.
const _link: AppLink = undefined as unknown as MockOwnedLink;
void _link;

describe('the settings that go with an ESC image', () => {
  /** A 2.22 image whose name block says GOOSKY_3S_F421, as the official hex does. */
  const imageNamed = (name: string): Uint8Array => {
    const image = new Uint8Array(0x7c00 - 0x1000).fill(0x5a);
    image.fill(0, image.length - 32);
    image.set(new TextEncoder().encode(name), image.length - 32);
    return image;
  };

  async function onCandidate(escIndex: number, name: string) {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 17 });
    new MockFcDevice(device, { fcVersion: '4.6.0', uid: 'cafe0123beef4567deadd00d', cliDiffAll: DUMP });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const detect = await detectAircraft({ transport: host, registry, msp: FAST_MSP });
    await registry.applyAircraftTemplate(detect.aircraft.id, manifest.baseline('rf-2.3.1'));
    const session = new LinkSession<MockOwnedLink>();
    await session.adopt(new MockOwnedLink(host), 'RTFL 4.6.0');
    const logs: string[] = [];
    const runner = createJobRunner<MockOwnedLink>({
      session,
      registry,
      manifest,
      escBackups: new MemoryEscBackupStore(),
      locateArtifact: (ref) => `artifacts/${ref.sha256}.hex`,
      reacquireSerial: async () => {
        await session.adopt(new MockOwnedLink(host), 'RTFL 4.6.0');
      },
      // Stop at the job's own yes: the bundle is resolved before that, and
      // nothing below it may run in this test.
      confirm: async () => false,
      onLog: (message) => logs.push(message),
      chooseEscImage: async () => ({ escIndex, image: imageNamed(name), version: '2.22' }),
    });
    const aircraft = AircraftSession.begin(detect);
    aircraft.observe(
      { escs: [{ index: escIndex, info: { version: '2.20' } as EscReading['info'] }] },
      new Date().toISOString(),
    );
    runner.plan(aircraft);
    await runner.start();
    return logs.join('\n');
  }

  it('resolves the shipped rf-2.3.1 bundle for the main ESC from the image’s own name', async () => {
    const log = await onCandidate(0, 'GOOSKY_3S_F421');
    expect(log).toContain('ESC 0: settings go with this image — BRAKE_ON_ZERO_THROTTLE = 1');
  });

  it('gives the tail nothing, and an image of another name nothing', async () => {
    expect(await onCandidate(1, 'GOOSKY_3S_F421')).not.toContain('settings go with this image');
    expect(await onCandidate(0, 'GSK_3S_F421')).not.toContain('settings go with this image');
  });
});
