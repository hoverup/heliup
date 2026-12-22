// SPDX-License-Identifier: GPL-3.0-only

/**
 * A job is the only thing in heliup that erases a flight controller, and it is
 * the surface where the product's whole claim is either kept or broken. So
 * these tests are not about the planner or the executor — both have their own —
 * but about the claims the flow is allowed to make, and about what an operator
 * loses when it makes one it should not.
 *
 * The mocks are deliberately less agreeable than the code under test. The
 * costliest recurring bug in this project has been a mock that agrees with the
 * implementation instead of with the hardware: an AM32 mock that kept answering
 * after a reset let nine tests encode a bug that reported a good flash as a
 * failure. So the link here goes GONE when it is abandoned, exactly as a
 * re-enumerating board does, and the end-to-end test drives the real adapters
 * against `MockFcDevice` rather than a stand-in that says yes.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockDeviceAdapter,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
  type AdapterSet,
  type ActionResult,
  type ApplyContext,
  type ApplyHooks,
  type ApplyReport,
  type BackupArtifact,
  type DetectedVersion,
  type DeviceAdapter,
  type DeviceKind,
  type Plan,
  type PlanAction,
  type PlanWarning,
  type SettingsSnapshot,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import type { EscReading } from '@heliup/core';
import { detectAircraft } from '../detect.js';
import { AircraftSession } from '../state/aircraftSession.js';
import { LinkSession, type OwnedLink } from '../state/session.js';
import type { JobPhase } from '../state/job.js';
import type { JobProgress } from '../ui/job.js';
import {
  JobBlockedError,
  describeJobReport,
  jobBlockers,
  jobCosts,
  jobCostsFor,
  runJob,
  startAircraftJob,
  startRollbackJob,
  stepEvidence,
} from './job.js';

const manifest = loadManifest(manifestJson);
const FAST_MSP = { timeoutMs: 500 };

/* ------------------------------------------------------------- fixtures */

const action = (over: Partial<PlanAction> = {}): PlanAction => ({
  id: 'fc',
  device: 'fc',
  component: 'rotorflight',
  kind: 'flash',
  current: '4.5.1',
  target: '4.6.0',
  reason: '4.5.1 does not satisfy 4.6.x; flash 4.6.0',
  dependsOn: [],
  requiresBackup: true,
  ...over,
});

const plan = (over: Partial<Plan> = {}): Plan => ({
  id: 'plan-rf-2.3',
  createdAt: '2026-08-05T09:00:00.000Z',
  targetBaselineId: 'rf-2.3',
  aircraftId: 'goosky-s2',
  actions: [action()],
  warnings: [],
  ...over,
});

const planned = (over: Partial<Plan> = {}): JobPhase => ({
  kind: 'planned',
  job: { plan: plan(over), notes: [] },
});

const report = (over: Partial<ApplyReport> = {}): ApplyReport => ({
  planId: 'plan-rf-2.3',
  startedAt: '2026-08-05T09:00:00.000Z',
  finishedAt: '2026-08-05T09:04:00.000Z',
  ok: true,
  completed: false,
  results: [],
  ...over,
});

const result = (actionId: string, status: ActionResult['status']): ActionResult => ({
  actionId,
  status,
});

/**
 * A link that is GONE once it is handed over.
 *
 * `LinkSession` only ever asks these three questions of a transport, and the
 * one that matters is `isOpen`: a real board that has been abandoned is
 * re-enumerating on USB and takes nothing at all, so a mock whose port stays
 * usable would let a job pass a check that hardware fails.
 */
class DeadOnHandOverLink implements OwnedLink {
  private live = true;
  closes = 0;
  abandons = 0;

  get isOpen(): boolean {
    return this.live;
  }

  async close(): Promise<void> {
    this.closes += 1;
    this.live = false;
  }

  abandon(): void {
    this.abandons += 1;
    this.live = false;
  }
}

async function connectedSession(): Promise<{
  session: LinkSession<DeadOnHandOverLink>;
  link: DeadOnHandOverLink;
}> {
  const session = new LinkSession<DeadOnHandOverLink>();
  const link = new DeadOnHandOverLink();
  await session.adopt(link, 'RTFL 4.5.1');
  return { session, link };
}

const adapters = (...devices: readonly DeviceKind[]): AdapterSet =>
  Object.fromEntries(
    devices.map((device) => [
      device,
      new MockDeviceAdapter({
        device,
        component: device === 'esc' ? 'am32' : 'rotorflight',
        version: '4.5.1',
      }),
    ]),
  );

interface RunRecord {
  readonly phases: JobPhase[];
  readonly progress: JobProgress[];
  readonly logs: string[];
}

async function run(
  phase: JobPhase,
  over: {
    readonly set?: AdapterSet;
    readonly hooks?: ApplyHooks;
    readonly confirm?: () => Promise<boolean>;
    readonly onPhase?: (next: JobPhase, progress: JobProgress) => void;
    readonly session?: LinkSession<DeadOnHandOverLink>;
  } = {},
): Promise<{ ended: JobPhase; record: RunRecord; session: LinkSession<DeadOnHandOverLink> }> {
  const session = over.session ?? (await connectedSession()).session;
  const record: RunRecord = { phases: [], progress: [], logs: [] };
  const ended = await runJob(phase, {
    session,
    adapters: over.set ?? adapters('fc'),
    ...(over.hooks !== undefined ? { hooks: over.hooks } : {}),
    confirm: over.confirm ?? (async (): Promise<boolean> => true),
    onPhase: (next, progress) => {
      record.phases.push(next);
      record.progress.push(progress);
      over.onPhase?.(next, progress);
    },
    onLog: (line) => record.logs.push(line),
  });
  return { ended, record, session };
}

/* ---------------------------------------------------------------- costs */

describe('what a job costs, declared before it starts', () => {
  it('prices each device from the hardware fact that baselines the price', () => {
    // Not decoration. A receiver step ends the USB link permanently —
    // `serialPassthrough` is a `while (1)` byte pump with no exit command — so
    // it costs a walk to the aircraft, while an ESC step costs a charged flight
    // pack because `updateEscFirmware` refuses to start below LOW_CELL_VOLTAGE.
    // An operator who learns either of those at step 2, with the heli on the
    // bench and the pack on the charger, has lost the session.
    expect(jobCostsFor(action({ device: 'fc' }))).toEqual(['reboot']);
    expect(jobCostsFor(action({ device: 'esc' }))).toEqual(['flight battery']);
    expect(jobCostsFor(action({ device: 'elrs-rx' }))).toEqual(['replug']);
    // The radio's storage, mounted — which on a modern handset is the radio
    // itself connected by USB, not a card anybody has to take out. "SD card"
    // sent an operator to fetch a screwdriver for a TX15S.
    expect(jobCostsFor(action({ device: 'radio-sd' }))).toEqual(['transmitter storage']);
  });

  it('totals the whole job, so two replugs are known before step 1', () => {
    const totals = jobCosts(
      plan({
        actions: [
          action({ id: 'fc', device: 'fc' }),
          action({ id: 'esc', device: 'esc', component: 'am32' }),
          action({ id: 'elrs-rx', device: 'elrs-rx', component: 'elrs' }),
        ],
      }),
    );
    expect(totals).toEqual([
      { cost: 'reboot', count: 1 },
      { cost: 'flight battery', count: 1 },
      { cost: 'replug', count: 1 },
    ]);
  });

  it('charges nothing for a step that changes nothing, and still charges a manual one', () => {
    // A `noop` device is not touched, so pricing it would inflate the total and
    // teach operators to discount the cost line. A `manual` step is different:
    // the operator still walks to the aircraft and still reboots it.
    expect(jobCosts(plan({ actions: [action({ kind: 'noop' })] }))).toEqual([]);
    expect(jobCosts(plan({ actions: [action({ kind: 'manual' })] }))).toEqual([
      { cost: 'reboot', count: 1 },
    ]);
  });
});

/* -------------------------------------------------------------- blockers */

const missing = (device: DeviceKind): PlanWarning => ({
  code: 'artifact-missing',
  device,
  component: device === 'esc' ? 'am32' : 'rotorflight',
  message: `no artifact for ${device}`,
});

describe('refusing before step 1 rather than discovering it at step 2', () => {
  it('blocks a job whose firmware file heliup does not hold', () => {
    // `artifact-missing` is not a risk to weigh up: there is no file, so the
    // step cannot run. Starting anyway means erasing a flight controller and
    // only then finding there is nothing to write.
    const blockers = jobBlockers(plan({ warnings: [missing('fc')] }), ['fc']);
    expect(blockers.map((blocker) => blocker.code)).toEqual(['artifact-missing']);
  });

  it('blocks a device heliup cannot drive, before anything earlier is flashed', () => {
    // There is no receiver adapter — `heliupAdapters` builds `fc` and `esc`.
    // Without this check `applyPlan` flashes the FC, then records
    // `no adapter registered for device "elrs-rx"`, leaving the aircraft part
    // way onto a baseline with the operator holding a failure they cannot act on.
    const blockers = jobBlockers(
      plan({
        actions: [action({ id: 'fc' }), action({ id: 'elrs-rx', device: 'elrs-rx', component: 'elrs' })],
      }),
      ['fc'],
    );
    expect(blockers.map((blocker) => `${blocker.code}:${blocker.device}`)).toEqual([
      'no-adapter:elrs-rx',
    ]);
  });

  it('does not block a settings restore for want of a firmware image', () => {
    // A restore replays a dump heliup already holds. Refusing it because no
    // image was published would strand an aircraft that needs only its config
    // back — which is exactly the case after a failed flash.
    const restore = action({
      id: 'fc-settings',
      kind: 'restore-settings',
      snapshotId: 'snap-1',
      current: undefined,
      target: undefined,
    });
    expect(jobBlockers(plan({ actions: [restore], warnings: [missing('fc')] }), ['fc'])).toEqual([]);
  });

  it('reads the planner’s warning, never an absent artifact', () => {
    // The planner resolves an artifact ONLY for the FC (`planner.ts` does the
    // lookup inside `if (device === 'fc')`), so every ESC step has
    // `artifact: undefined`. Inferring a blocker from that would mark every ESC
    // job unrunnable. Reading the warning also means this list and the warning
    // list on screen are the same fact read once, and cannot disagree.
    const escOnly = plan({
      actions: [action({ id: 'esc', device: 'esc', component: 'am32', artifact: undefined })],
    });
    expect(jobBlockers(escOnly, ['esc'])).toEqual([]);
  });

  it('refuses to run a blocked job even if something bypasses the button', async () => {
    const { session } = await connectedSession();
    await expect(
      runJob(planned({ warnings: [missing('fc')] }), {
        session,
        adapters: adapters('fc'),
        confirm: async () => true,
      }),
    ).rejects.toBeInstanceOf(JobBlockedError);
    // Nothing was asked of the operator and nothing was marked busy: refusing
    // is free, which is the whole reason the check is here and not later.
    expect(session.canOperate).toBe(true);
  });
});

/* ------------------------------------------------- plan tense vs report */

describe('a plan is the future and a report is the past', () => {
  it('returns the SAME planned phase when the operator says no', async () => {
    // A refusal is not an outcome. Manufacturing a report for it would put a
    // past tense on something that never happened, and the job view would then
    // show status dots — which are verdicts — over steps nobody ran.
    const phase = planned();
    const { ended, record } = await run(phase, { confirm: async () => false });
    expect(ended).toBe(phase);
    expect(record.phases).toEqual([]);
  });

  it('refuses a plan that writes nothing rather than reporting it as completed', async () => {
    // `ApplyReport.completed` counts `noop`s, so an all-noop plan comes back
    // `ok: true, completed: true` having touched no device. Rendering that as
    // "Result — every step completed" is the exact lie this flow exists to
    // prevent, so the job never starts.
    const { session } = await connectedSession();
    await expect(
      runJob(planned({ actions: [action({ kind: 'noop' })] }), {
        session,
        adapters: adapters('fc'),
        confirm: async () => true,
      }),
    ).rejects.toThrow(/writes nothing/);
  });

  it('walks planned → running → finished, naming the step that is live', async () => {
    // `JobPhase.running` holds results but cannot say WHICH step is in flight,
    // and `renderApplyProgress` needs that to draw "working…". Without it every
    // unresolved step reads "not started" while a flight controller is being
    // erased — the one moment an operator most needs to be told not to unplug.
    const { ended, record } = await run(
      planned({ actions: [action({ id: 'fc' }), action({ id: 'esc', device: 'esc', component: 'am32' })] }),
      { set: adapters('fc', 'esc') },
    );
    expect(record.phases.map((phase) => phase.kind)).toEqual([
      'running',
      'running',
      'running',
      'running',
      'running',
      'finished',
    ]);
    const live = record.progress
      .map((progress) => progress.runningActionId)
      .filter((id) => id !== undefined);
    expect(live).toEqual(['fc', 'esc']);
    expect(ended.kind).toBe('finished');
  });

  it('will not start a second job while one is running', async () => {
    // The executor is sequential and assumes it owns every device in the plan.
    // Two jobs on one cable means two things driving one FC.
    const { session } = await connectedSession();
    const running: JobPhase = {
      kind: 'running',
      job: { plan: plan(), notes: [] },
      results: new Map(),
    };
    await expect(
      runJob(running, { session, adapters: adapters('fc'), confirm: async () => true }),
    ).rejects.toThrow(/already running/);
  });

  it('finishes with a truncated report when it loses track, never back to a plan', async () => {
    // `applyPlan` records failures rather than throwing, so a throw escaping it
    // means heliup does not know what it did — the executor calls its hooks
    // unguarded, which is one real way out. Steps DID run, so the phase cannot
    // go back to `planned`; the view renders the missing ones as "no result
    // recorded" rather than as untouched, which is the honest hole.
    let started = 0;
    const { ended, record } = await run(
      planned({ actions: [action({ id: 'fc' }), action({ id: 'esc', device: 'esc', component: 'am32' })] }),
      {
        set: adapters('fc', 'esc'),
        hooks: {
          onActionStart: () => {
            started += 1;
            if (started === 2) throw new Error('hook exploded');
          },
        },
      },
    );
    expect(ended.kind).toBe('finished');
    if (ended.kind !== 'finished') throw new Error('unreachable');
    expect(ended.report.ok).toBe(false);
    expect(ended.report.completed).toBe(false);
    expect(ended.report.planId).toBe('plan-rf-2.3');
    expect(ended.report.results.map((entry) => entry.actionId)).toEqual(['fc']);
    expect(ended.job.notes.map((note) => note.message).join('\n')).toMatch(/lost track of this job/);
    expect(record.logs.join('\n')).toMatch(/hook exploded/);
  });

  it('never lets a rendering failure abort a job that is already writing', async () => {
    // The worst thing this codebase can do is leave a device half written. A
    // DOM exception is not a reason to do it, so every emission is guarded and
    // the run carries on to its own end.
    const { ended, record } = await run(planned(), {
      onPhase: () => {
        throw new Error('render blew up');
      },
    });
    expect(ended.kind).toBe('finished');
    if (ended.kind !== 'finished') throw new Error('unreachable');
    expect(ended.report.results.map((entry) => entry.status)).toEqual(['done']);
    expect(record.logs.join('\n')).toMatch(/job view failed to render/);
  });
});

/* --------------------------------------------------------- report claims */

describe('what a report is allowed to claim', () => {
  it('never reads success off `ok`', () => {
    // `ok` means "no action FAILED". An all-skipped job satisfies it having
    // written to nothing: a failed FC flash skips the passthrough steps that
    // depend on it, and reporting that as a success sends an operator flying on
    // firmware nobody changed.
    const said = describeJobReport(
      report({
        ok: true,
        completed: false,
        results: [result('fc', 'manual'), result('esc', 'skipped')],
      }),
    );
    expect(said).toMatch(/not finished/);
    expect(said).not.toMatch(/every step/i);
  });

  it('does not claim the aircraft moved when every step was a no-op', () => {
    // `completed` is true for `done` OR `noop`, so a plan of nothing but noops
    // reports as completed while heliup wrote to no device at all.
    const said = describeJobReport({
      ...report({ ok: true, completed: true, results: [result('fc', 'noop')] }),
    });
    expect(said).toMatch(/wrote to nothing/);
  });

  it('says heliup ran its steps, and still asks for a re-detect', () => {
    // What the helicopter is running afterwards is knowable only by reading it
    // again. A report says what heliup DID; anything more is a guess dressed as
    // a result.
    const said = describeJobReport(
      report({ ok: true, completed: true, results: [result('fc', 'done')] }),
    );
    expect(said).toMatch(/ran every step/);
    expect(said).toMatch(/Re-detect/);
    expect(describeJobReport(report({ results: [result('fc', 'failed')], ok: false }))).toMatch(
      /Re-detect/,
    );
  });
});

/* -------------------------------------------------------------- evidence */

/**
 * WRITTEN AND READ BACK ARE TWO FACTS.
 *
 * A flash that checks its own work has proved the transfer, not the contents —
 * the AM32 proof in `docs/m5-hardware-validation.md` §5 was a SEPARATE read
 * three minutes later hashing byte-identical to the official build. So these
 * tests are mostly about what heliup is NOT allowed to say.
 */
describe('what was written, and separately what was read back', () => {
  it('says both, and never folds them into one claim', () => {
    const evidence = stepEvidence(action(), result('fc', 'done'));
    expect(evidence?.checked).toBe(true);
    expect(evidence?.written).toContain('4.6.0');
    // The FC's read-back is a running board naming itself over MSP. It compares
    // no bytes, and the sentence says so rather than letting "verified" carry a
    // claim the check does not support.
    expect(evidence?.readBack).toContain('reported 4.6.0 over MSP');
    expect(evidence?.readBack).toMatch(/not a comparison of the bytes/);
  });

  it('calls the ESC read-back what it is: the flash checking its own work', () => {
    const evidence = stepEvidence(
      action({ id: 'esc-1', device: 'esc', component: 'am32', current: '2.19', target: '2.20' }),
      result('esc-1', 'done'),
    );
    expect(evidence?.readBack).toMatch(/inside the same 4-way session/);
    expect(evidence?.readBack).toMatch(/only a separate read/);
    // And the version was NOT re-read: it lives in the settings page a flash
    // deliberately never writes, and only the new firmware stamps it — after a
    // power cycle. Asking the ESC between the two produces a confident wrong
    // answer, which is why `EscDeviceAdapter.verify` does not ask.
    expect(evidence?.written).toMatch(/wrote nothing to its settings page/);
  });

  it('SAYS SO when heliup wrote and checked nothing', () => {
    // `applyPlan` calls `verify()` only when the action names a target, so a
    // settings restore is written and never read back. Rendering that the same
    // as a checked write is the report claiming a check nobody performed.
    const evidence = stepEvidence(
      action({ kind: 'restore-settings', snapshotId: 'snap-7', current: undefined, target: undefined }),
      result('fc', 'done'),
    );
    expect(evidence?.checked).toBe(false);
    expect(evidence?.written).toContain('snap-7');
    expect(evidence?.readBack).toMatch(/no check after writing/);
    expect(evidence?.readBack).toMatch(/Re-detect/);
  });

  it('distinguishes "nothing was written" from "heliup cannot say"', () => {
    // Without parsing `result.error`, which would be a second implementation of
    // the executor's own rule. A failed backup is recorded WITHOUT the backup
    // field and every later failure WITH it, so the absence is the evidence.
    const untouched = stepEvidence(action(), { actionId: 'fc', status: 'failed' });
    expect(untouched?.written).toMatch(/^Nothing\./);
    expect(untouched?.written).toMatch(/could not back up first/);

    const unknown = stepEvidence(action(), {
      actionId: 'fc',
      status: 'failed',
      backup: { device: 'fc', label: 'diff all', takenAt: 'now', data: '# diff' },
    });
    expect(unknown?.written).toMatch(/cannot say/);
    expect(unknown?.readBack).toMatch(/can stand behind/);
  });

  it('says a skipped step was not touched, because that is the point of skipping', () => {
    const evidence = stepEvidence(action({ dependsOn: ['fc'] }), result('fc', 'skipped'));
    expect(evidence?.written).toMatch(/not attempt/);
    expect(evidence?.wrote).toBe(false);
    expect(evidence?.checked).toBe(false);
  });

  it('never claims a write it cannot describe', () => {
    // `wrote` is what the report colours on, and a step that failed after its
    // backup has to come out FALSE on both flags: heliup does not get to claim
    // the write, and it does not get to be reassuring about it either.
    const unknown = stepEvidence(action(), {
      actionId: 'fc',
      status: 'failed',
      backup: { device: 'fc', label: 'diff all', takenAt: 'now', data: '# diff' },
    });
    expect(unknown?.wrote).toBe(false);
    expect(unknown?.checked).toBe(false);
    // ...while a settings restore really was written, and that is the one case
    // the report must draw as unsettled rather than as nothing having happened.
    const restore = stepEvidence(
      action({ kind: 'restore-settings', snapshotId: 'snap-7', current: undefined, target: undefined }),
      result('fc', 'done'),
    );
    expect(restore?.wrote).toBe(true);
    expect(restore?.checked).toBe(false);
  });

  it('gives a step that could never write no evidence lines at all', () => {
    // Their own badge already says it, and a report criticised for being long
    // does not need the same non-event stated twice per step.
    expect(stepEvidence(action({ kind: 'noop' }), result('fc', 'noop'))).toBeUndefined();
    expect(stepEvidence(action({ kind: 'manual' }), result('fc', 'manual'))).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ link */

describe('the link, which has one owner', () => {
  it('will not start on a link that is not free', async () => {
    const { session } = await connectedSession();
    session.handOver('4-way interface');
    await expect(
      runJob(planned(), { session, adapters: adapters('fc'), confirm: async () => true }),
    ).rejects.toThrow(/not ready for a job/);
  });

  it('speaks last, after every hand-over, and does not change the phase', async () => {
    // A phase change replaces the status string, so a flow that speaks BEFORE
    // dropping the link buries the message that matters. Two shipped bugs came
    // from getting this backwards. Here the adapter abandons the link mid-job,
    // exactly as the FC's `save` reboot does, and the closing summary must land
    // on top of it without pretending the link came back.
    const { session, link } = await connectedSession();
    const abandoning: DeviceAdapter = {
      device: 'fc',
      async detect(): Promise<DetectedVersion | null> {
        return null;
      },
      async backup(): Promise<BackupArtifact | null> {
        return null;
      },
      async apply(_context: ApplyContext): Promise<void> {
        session.abandon('FC rebooting after the save');
      },
      async verify(): Promise<boolean> {
        return true;
      },
    };
    const { ended } = await run(planned({ actions: [action({ target: undefined })] }), {
      session,
      set: { fc: abandoning },
    });

    expect(ended.kind).toBe('finished');
    // The phase still says the link was handed away — `note` only sets detail.
    expect(session.link.phase).toBe('handed-over');
    expect(session.link.detail).toMatch(/Job finished/);
    expect(session.link.detail).toMatch(/Re-detect/);
    // And the port was never closed on a device that is rebooting.
    expect(link.closes).toBe(0);
    expect(link.abandons).toBe(1);
  });

  it('survives a status line that throws, rather than rolling a finished job back', async () => {
    // `LinkSession` calls its listeners unguarded, so a status-bar listener
    // that throws would throw out of the closing note — and a caller's catch
    // would then put a PLAN back on screen over steps that really ran. The job
    // is over; the only question is whether the flow says so honestly.
    const { session } = await connectedSession();
    session.subscribe((state) => {
      if (state.detail.startsWith('Job finished')) throw new Error('status bar blew up');
    });
    const { ended, record } = await run(planned(), { session });
    expect(ended.kind).toBe('finished');
    expect(record.logs.join('\n')).toMatch(/could not update the status line/);
  });
});

/* -------------------------------------------------------------- planning */

async function aircraft(
  fcVersion = '4.5.1',
): Promise<{ aircraft: AircraftSession; registry: Registry }> {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, { fcVersion, uid: 'cafe0123beef4567deadd00d' });
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const detect = await detectAircraft({ transport: host, registry, msp: FAST_MSP });
  // The intents a bench aircraft carries: the rf-2.3 template, applied. The
  // registry mutates the same record `detect.aircraft` holds, so the session
  // sees them without a re-detect — exactly as the app does.
  await registry.applyAircraftTemplate(detect.aircraft.id, manifest.baseline('rf-2.3'));
  return { aircraft: AircraftSession.begin(detect), registry };
}

const reading = (index: number, version: string): EscReading => ({
  index,
  info: { version, name: 'GOOSKY_3S_F421' } as EscReading['info'],
});

describe('planning the aircraft on the cable', () => {
  it('marks remembered ESC versions as remembered, not measured', async () => {
    // `AircraftSession` exists because a reading that outlived its aircraft
    // bypassed a safety gate. A job planned off a four-day-old ESC version is
    // planned off evidence, which is fine — as long as it says so, because the
    // ESC may have been swapped since.
    const { aircraft: session } = await aircraft();
    session.recall({ escs: [reading(0, '2.17')], capturedAt: '2026-08-01T10:00:00.000Z' });
    const phase = startAircraftJob({ aircraft: session, manifest });
    if (phase.kind !== 'planned') throw new Error('unreachable');
    const said = phase.job.notes.map((note) => note.message).join('\n');
    expect(said).toMatch(/REMEMBERED/);
    expect(said).toMatch(/2026-08-01/);
  });

  it('says a job writes ONE ESC when the helicopter has two', async () => {
    // An S2 Ultra has a main and a motorised tail, both AM32, and
    // `PlanAction.id` is the device kind — so a plan carries one `esc` step
    // however many ESCs are fitted. An operator who believes both moved will
    // fly a stale tail motor, which is a crash rather than a cosmetic bug.
    const { aircraft: session } = await aircraft();
    session.observe({ escs: [reading(0, '2.20'), reading(1, '2.17')] }, '2026-08-05T10:00:00.000Z');
    const phase = startAircraftJob({ aircraft: session, manifest });
    if (phase.kind !== 'planned') throw new Error('unreachable');
    const said = phase.job.notes.map((note) => note.message).join('\n');
    expect(said).toMatch(/writes ONE of them/);
    // …and the planner's own note about the split is still there, unedited.
    expect(said).toMatch(/not running the same firmware/);
    // A fresh reading is not announced as remembered.
    expect(said).not.toMatch(/REMEMBERED/);
  });

  it('rolls back to the versions a snapshot recorded, warning through', async () => {
    // The half of the differentiator nothing else on the market does. The
    // imported-identity warning is carried all the way to the moment those
    // settings would be written — they are another helicopter's servo trims.
    const { aircraft: session } = await aircraft('4.6.0');
    const snapshot: SettingsSnapshot = {
      id: 'snap-1',
      takenAt: '2026-08-01T00:00:00.000Z',
      baselineId: 'rf-2.2-stable',
      versions: { rotorflight: '4.5.1' },
      origin: 'import',
      identityVerified: false,
    };
    const phase = startRollbackJob({ aircraft: session, snapshot, manifest });
    if (phase.kind !== 'planned') throw new Error('unreachable');
    const fc = phase.job.plan.actions.find((entry) => entry.device === 'fc');
    expect(fc?.target).toBe('4.5.1');
    expect(fc?.current).toBe('4.6.0');
    expect(phase.job.notes.map((note) => note.message).join('\n')).toMatch(/another helicopter/);
  });

  it('resolves a real image for the baseline a snapshot recorded, and blocks nothing', async () => {
    // The test that would have caught the gap this button was built on top of.
    // `planRollback` resolves the flash artifact from `snapshot.baselineId` and
    // NOTHING else — and `Registry.pinAircraftBaseline`, which is where a snapshot's
    // `baselineId` comes from, had never been called anywhere in the app. So every
    // snapshot recorded no baseline, every rollback resolved no image, and every
    // rollback was refused `artifact-missing`. A button that can only ever be
    // told no is worse than an absent one, so this asserts the whole chain:
    // a baseline on the snapshot resolves an artifact, and the job can start.
    const armed = loadManifest({
      schemaVersion: 1,
      updatedAt: '2026-08-05',
      baselines: [
        {
          id: 'rf-2.2-armed',
          channel: 'stable',
          components: { rotorflight: { compatible: '4.5.x', recommended: '4.5.1' } },
          artifacts: {
            rotorflight: {
              // Keyed by the MCU TARGET, not the board name — Rotorflight
              // artifacts are per-MCU unified images. See CLAUDE.md.
              targets: {
                STM32F405: {
                  url: 'https://example.test/rotorflight-4.5.1-STM32F405.hex',
                  sha256: 'c'.repeat(64),
                  redistributable: true,
                },
              },
            },
          },
        },
      ],
      presets: [],
    });
    const { aircraft: session } = await aircraft('4.6.0');
    const phase = startRollbackJob({
      aircraft: session,
      snapshot: {
        id: 'snap-3',
        takenAt: '2026-08-01T00:00:00.000Z',
        baselineId: 'rf-2.2-armed',
        versions: { rotorflight: '4.5.1' },
        settingsDump: 'set gov_headspeed = 4400',
      },
      manifest: armed,
    });
    if (phase.kind !== 'planned') throw new Error('unreachable');
    const fc = phase.job.plan.actions.find((entry) => entry.id === 'fc');
    expect(fc?.kind).toBe('flash');
    expect(fc?.artifact?.sha256).toBe('c'.repeat(64));
    expect(phase.job.plan.warnings).toEqual([]);
    expect(jobBlockers(phase.job.plan, ['fc'])).toEqual([]);
    // …and the settings go back on afterwards, which is what makes this a
    // rollback of the aircraft rather than of the firmware alone.
    const settings = phase.job.plan.actions.find((entry) => entry.id === 'fc-settings');
    expect(settings?.kind).toBe('restore-settings');
    expect(settings?.dependsOn).toEqual(['fc']);
  });

  it('says plainly when a snapshot names no baseline, so nothing implies a reflash', async () => {
    const { aircraft: session } = await aircraft();
    const phase = startRollbackJob({
      aircraft: session,
      snapshot: {
        id: 'snap-2',
        takenAt: '2026-08-01T00:00:00.000Z',
        versions: {},
        settingsDump: 'set gov_headspeed = 4400',
      },
      manifest,
    });
    if (phase.kind !== 'planned') throw new Error('unreachable');
    expect(phase.job.notes.map((note) => note.message).join('\n')).toMatch(
      /Only the settings can be put back/,
    );
  });
});
