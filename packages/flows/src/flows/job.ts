// SPDX-License-Identifier: GPL-3.0-only

/**
 * A JOB, end to end: one helicopter moved to a known-good SET of firmware
 * versions — or put back to a snapshot — as a unit.
 *
 * This is the module the whole product has been waiting for, and it is almost
 * entirely wiring. `packages/core/src/plan/` has held `planUpgrade`,
 * `planRollback` and the backup-first `applyPlan` since M0; `state/job.ts` has
 * turned detections into those calls; `ui/job.ts` has been able to draw a plan,
 * a run and a report; `adapters/` has been able to drive the FC over DFU and an
 * ESC over 4-way. Four finished halves, and nothing ever called any of them.
 * The app flashed devices one at a time, which is the thing every other tool
 * already does. What it could not do was the sentence heliup exists to say:
 * move a helicopter between known-good states, and back, without guessing.
 *
 * So the point of this file is that the app shell mounts it and learns nothing.
 * Everything a job knows lives here, and most of that knowledge is about how a
 * job can lie.
 *
 * **`ApplyReport.ok` IS NOT SUCCESS.** It means "no action failed", which an
 * all-manual or all-skipped plan satisfies having written to nothing. Core says
 * so in its own doc comment and `ui/job.ts` says it again; this file never
 * reads `ok` for a verdict. It counts what actually happened —
 * {@link describeJobReport} — and even `completed` is not enough on its own,
 * because a plan of nothing but `noop`s comes back `completed: true` while
 * heliup wrote to no device at all. That is why {@link runJob} refuses to
 * start a plan with nothing to write: a "Result" panel reading "every step
 * completed" over an aircraft nobody touched is precisely the class of lie the
 * job view was built to prevent.
 *
 * **A PLAN IS THE FUTURE, A REPORT IS THE PAST.** `ui/job.ts` stamps the tense
 * on the root and replaces the whole subtree so the two can never overlay. This
 * file must not undo that by reusing a phase, so: a declined confirmation
 * returns the SAME `planned` phase (nothing ran; there is nothing to report),
 * and a crash mid-run produces a `finished` phase carrying a TRUNCATED report
 * rather than a `planned` one — steps really did execute, and pretending
 * otherwise is a future-tense claim about the past.
 *
 * **A REPORT NEVER SAYS WHERE THE AIRCRAFT ENDED UP.** Only re-detection can
 * say that, and this flow does not re-detect. Every outcome sentence it
 * produces ends by asking for one.
 *
 * **A BLOCKER REFUSES BEFORE STEP 1.** `artifact-missing` means heliup holds no
 * verified file, so that step cannot run — it is not a risk to weigh up. The
 * planner raises it only for the FC, though: `planner.ts` resolves an artifact
 * inside `if (device === 'fc')` and nowhere else, so an ESC step carries no
 * artifact and no warning. Left to itself a job would erase and reflash a
 * flight controller and only then discover it has no AM32 image, with the
 * aircraft on a baseline it is now half way onto. Hence {@link jobBlockers}, which
 * also refuses a device heliup has no adapter for (there is no `elrs-rx`
 * adapter yet — the composer builds `fc` and `esc`). The whole job is refused,
 * not just the blocked step: a baseline is applied as a unit, and half a baseline is a
 * state that is neither the one the aircraft came from nor the one it was
 * going to.
 *
 * **COSTS ARE DECLARED, NEVER DISCOVERED.** {@link jobCostsFor} prices each
 * action so `ui/job.ts` can total the pack, the replugs and the reboots before
 * the operator commits. See its own comment for where each price comes from.
 *
 * **THE LINK HAS ONE OWNER AND A JOB HAS ONE RUNNER.** Nothing here holds a
 * transport: the adapters ask `LinkSession` for it at the moment they need it,
 * and every hand-over is a session method. `runJob` takes the link through
 * `session.run`, so the phase reads busy for the duration and nothing else can
 * grab it, and it refuses outright to start on a phase that is already running.
 * Its one closing `session.note` comes AFTER `applyPlan` has resolved — after
 * every adapter hand-over — because a phase change replaces the status string
 * and a flow that speaks before dropping the link buries the message that
 * matters. That ordering has shipped backwards twice.
 *
 * **A PARTIAL RUN IS A DIFFERENT PLAN, NOT A FILTER.** {@link JobFlow.start}
 * takes an optional selection and narrows through `subsetPlan`, which returns
 * the dependency CLOSURE — because `applyPlan` satisfies a dependency only from
 * a status recorded in the same run, so a raw filter would skip the operator's
 * own selection with "dependency did not complete" and read as heliup refusing
 * for no reason. What the closure had to add comes back separately in
 * `pulledIn` and is put in front of a human before anything is written: an `fc`
 * pulled in behind an `esc` selection is a full-chip erase nobody asked for. An
 * EMPTY selection is refused, never widened — the difference between those two
 * readings of an empty tick-box is exactly that erase.
 *
 * One thing deliberately absent: a Cancel button while a job runs. `applyPlan`
 * has no cancellation, and a button that cannot stop a mass erase is worse than
 * no button.
 *
 * **THIS FILE IS THE PLATFORM-FREE HALF.** The panel that mounts it — the one
 * that picks which of `ui/job.ts`'s three renderers matches the phase, and
 * therefore owns the one-tense rule — is `app/src/flows/jobPanel.ts`. It was
 * one file until the split, with the seam written into its own header: the
 * DOM begins at `JobFlowOptions`, whose first member is an `HTMLElement`.
 * Everything here is testable without a browser, which is what a CLI needs.
 */

import type {
  ActionKind,
  ActionResult,
  ActionStatus,
  AdapterSet,
  ApplyHooks,
  ApplyReport,
  DeviceId,
  DeviceKind,
  Plan,
  PlanAction,
  ResolvedManifest,
  SettingsSnapshot,
} from '@heliup/core';
import type { EscScanResult } from '@heliup/upstream';
import { applyPlan, planHasChanges } from '@heliup/core';
import type { LogFn } from '../adapters/types.js';
import type { AircraftSession } from '../state/aircraftSession.js';
import {
  jobIsRunning,
  planAircraftJob,
  planRollbackJob,
  type JobNote,
  type JobPhase,
  type JobPlan,
} from '../state/job.js';
import type { LinkSession, OwnedLink } from '../state/session.js';
import { totalCosts, type CostTotal, type JobProgress } from '../ui/job.js';
import type { ActionCost } from '../ui/actions.js';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ costs */

/**
 * What one step costs the operator PHYSICALLY, as `ui/job.ts` asks for it.
 *
 * Keyed on the device rather than on the action kind, because the price is a
 * property of the hardware: every way heliup writes to a flight controller ends
 * in a reboot, whether that is the DFU manifestation or the `save` that commits
 * a settings restore.
 *
 *   - `fc` → **reboot**. The flash goes serial → DFU → serial, and the restore
 *     commits with `save`, which reboots again. `commitSave` only believes a
 *     save when the board actually reboots, so this cost is not incidental —
 *     it is the evidence.
 *   - `esc` → **flight battery**. An ESC is powered by the pack, and
 *     `updateEscFirmware` refuses to start below `LOW_CELL_VOLTAGE` rather than
 *     abort a half-written ESC later. An operator who learns this at step 2,
 *     with the aircraft on the bench and the pack on the charger, learns it too
 *     late. Deliberately NOT also "power cycle": heliup resets the ESC at the
 *     end of a flash and that is what makes it leave the bootloader, so the
 *     power cycle is owed only when the reset fails — which the ESC adapter
 *     reports at the moment it happens. Charging for it in advance would make
 *     the cost line something operators learn to discount.
 *   - `elrs-rx` → **replug**. `serialPassthrough` (rotorflight-firmware
 *     `src/main/io/serial.c`) is a `while (1)` byte pump with no exit command,
 *     so once the FC bridges the receiver's UART it never speaks MSP on that
 *     link again until it reboots. The operator walks to the aircraft.
 *   - `radio-sd` → **SD card**. Syncing the Lua suite needs the card.
 *   - `radio`, `elrs-tx` → nothing, because heliup does not drive them and this
 *     flow never passes a radio to the planner, so these rows are unreachable
 *     today. Inventing a price for hardware heliup cannot describe would be a
 *     guess, and a guessed cost is worse than an absent one. When a radio flow
 *     lands it prices its own steps.
 *
 * Exhaustive over `DeviceKind` on purpose: a new device kind in core breaks
 * this build rather than silently costing nothing.
 */
const DEVICE_COST: Record<DeviceKind, readonly ActionCost[]> = {
  fc: ['reboot'],
  esc: ['flight battery'],
  'elrs-rx': ['replug'],
  'radio-sd': ['transmitter storage'],
  radio: [],
  'elrs-tx': [],
};

/** The `costsFor` callback `ui/job.ts` takes; see {@link DEVICE_COST}. */
export function jobCostsFor(action: PlanAction): readonly ActionCost[] {
  return DEVICE_COST[action.device];
}

/** Every physical cost the whole job charges, counted. */
export function jobCosts(plan: Plan): readonly CostTotal[] {
  return totalCosts(plan, jobCostsFor);
}

/* --------------------------------------------------------------- blockers */

export type JobBlockerCode = 'artifact-missing' | 'no-adapter';

/**
 * A reason this job CANNOT run, as opposed to a risk to weigh up.
 *
 * Kept apart from both `Plan.warnings` and {@link JobNote} because it is the
 * only category that changes whether the Start button may be pressed at all.
 */
export interface JobBlocker {
  readonly code: JobBlockerCode;
  readonly device: DeviceKind;
  readonly message: string;
}

/**
 * Steps that would write something. `manual` is the operator's work and `noop`
 * is nobody's, so neither can be blocked by heliup lacking a file or a driver.
 */
function writesSomething(action: PlanAction): boolean {
  return (
    action.kind === 'flash' ||
    action.kind === 'sync-files' ||
    action.kind === 'restore-settings' ||
    action.kind === 'restore-image'
  );
}

/**
 * Everything standing between this plan and its first step.
 *
 * The missing-artifact half reads the planner's own warnings rather than
 * `action.artifact === undefined` — exactly as `ui/job.ts` does, and for the
 * same reason: the planner resolves artifacts only for the FC, so inferring a
 * blocker from an absent artifact would mark every ESC step unrunnable. Reading
 * the warning means this list and the warning list on screen are the same fact
 * read once, and cannot disagree.
 *
 * The missing-adapter half is heliup's side of the cable: `heliupAdapters`
 * builds `fc` and `esc` and nothing else, and a plan naming a device with no
 * adapter would run every earlier step and then record
 * `no adapter registered for device "elrs-rx"` — a failure discovered with a
 * flight controller already erased and rewritten.
 *
 * `why` is the HOST's reason, appended to heliup's. "heliup cannot drive the fc
 * in this job" is true and useless; "this build has no way to talk to an STM32
 * DFU bootloader" is the fact an operator can act on, and it is a property of
 * the host rather than of the plan — so it arrives from the host rather than
 * being guessed at here.
 */
export function jobBlockers(
  plan: Plan,
  canDrive: Iterable<DeviceKind>,
  why: Partial<Record<DeviceKind, string>> = {},
): readonly JobBlocker[] {
  const drivable = new Set(canDrive);
  const noArtifact = new Set<DeviceKind>();
  for (const warning of plan.warnings) {
    if (warning.code === 'artifact-missing' && warning.device !== undefined) {
      noArtifact.add(warning.device);
    }
  }

  const blockers: JobBlocker[] = [];
  for (const action of plan.actions) {
    if (!writesSomething(action)) continue;
    // A missing image stops a write; it does not stop a RESTORE, which puts
    // back bytes heliup already holds — a `diff all` dump for a flight
    // controller, a byte-exact backup for an ESC. Blocking those on a missing
    // artifact would refuse the one operation that exists for when a flash went
    // wrong.
    if (
      action.kind !== 'restore-settings' &&
      action.kind !== 'restore-image' &&
      noArtifact.has(action.device)
    ) {
      blockers.push({
        code: 'artifact-missing',
        device: action.device,
        message:
          `heliup holds no verified firmware file for the ${action.device} step, so it cannot ` +
          'run. This is not a risk to weigh up — there is nothing to write.',
      });
      continue;
    }
    if (!drivable.has(action.device)) {
      const reason = why[action.device];
      blockers.push({
        code: 'no-adapter',
        device: action.device,
        message:
          `heliup cannot drive the ${action.device} in this job, so its step cannot run. ` +
          'Starting anyway would flash the earlier steps and stop here.' +
          (reason === undefined ? '' : ` ${reason}`),
      });
    }
  }
  return blockers;
}

/* --------------------------------------------------------------- evidence */

/**
 * What heliup WROTE and, separately, what it READ BACK — two facts, never one.
 *
 * `ui-flows.md` §8.5. The distinction is already real in the ESC path and the
 * report simply did not say it: **a flash that checks its own work has proved
 * the transfer, not the contents.** The AM32 proof in
 * `docs/m5-hardware-validation.md` §5 is a SEPARATE read three minutes later
 * hashing byte-identical to the official build — that separate read is the
 * proof, not the flash comparing its output against the buffer it was handed.
 * Folding the two into one "verified" is the report claiming the stronger thing
 * on the evidence for the weaker one.
 *
 * ## What the executor actually records, and what it does not
 *
 * `ActionResult` is `{ actionId, status, error?, backup? }`. Nothing in it names
 * what was written or what was read, so every sentence below is derived from
 * facts that ARE recorded:
 *
 *  - **`applyPlan` calls `adapter.verify()` if and only if the action carries a
 *    `target`**, and a non-`done` status when it did. So `done` + a target means
 *    a check ran and passed; `done` + no target means heliup wrote and checked
 *    nothing. That is read the same way the executor reads it rather than being
 *    guessed at.
 *  - **A backup that never completed means the device was never touched.** The
 *    executor records a failed backup WITHOUT the `backup` field and every later
 *    failure WITH it, so `requiresBackup && backup === undefined` separates
 *    "nothing was written" from "heliup cannot say what is on it" — without
 *    parsing `result.error`, which would be a second implementation of the
 *    executor's own rule, free to drift.
 *
 * **What it CANNOT distinguish**: an apply that threw from a verify that
 * returned false. Both are `failed` with a backup present, and the difference
 * lives only in the error text. So a failed write says heliup cannot say, and
 * leaves the executor's own words to carry it. Recording the phase on
 * `ActionResult` is the fix; it is a core change and is not made here.
 *
 * ## Why the read-back sentence is keyed on the DEVICE
 *
 * Because what a verify PROVES is a property of how heliup reaches that device,
 * exactly as {@link DEVICE_COST} is a property of the hardware:
 *
 *  - **`fc`** — `FcDeviceAdapter` reconnects after manifestation and asks the
 *    board its own version over MSP. That is an independent read of a running
 *    system, and it proves the firmware BOOTS and names itself; it compares no
 *    bytes.
 *  - **`esc`** — `EscDeviceAdapter.verify` reports what the flash proved and
 *    deliberately does not touch the ESC again (re-opening it after the reset
 *    reported heliup's first complete hardware flash as a failure). The evidence
 *    is a byte-for-byte read-back inside the same 4-way session plus an
 *    unchanged settings page — the flash checking its own work. The ESC's own
 *    version is NOT re-read, because it lives in the settings page a flash
 *    deliberately never writes and only the new firmware stamps it, after a
 *    power cycle.
 *
 * These describe `heliupAdapters`. A host that supplies its own adapters gets
 * the same executor contract and different mechanics, so it must not reuse
 * these words — which is the same caveat `jobCostsFor` carries.
 */
export interface StepEvidence {
  /** What heliup put on the device, or why it put nothing. */
  readonly written: string;
  /** What heliup read off the device afterwards, or that it read nothing. */
  readonly readBack: string;
  /**
   * heliup put something on this device. False when it did not, and false when
   * it CANNOT SAY — a step that failed after its backup is not a write heliup
   * gets to claim.
   */
  readonly wrote: boolean;
  /** heliup checked the device after writing and it agreed. */
  readonly checked: boolean;
}

/** Steps that could put something on a device. `noop`/`manual` write nothing. */
function couldWrite(kind: ActionKind): boolean {
  return (
    kind === 'flash' ||
    kind === 'sync-files' ||
    kind === 'restore-settings' ||
    // A byte-exact restore puts 27 KB on an ESC. It is exactly as destructive
    // as the flash it undoes, and the evidence model must not treat it as a
    // step that touched nothing.
    kind === 'restore-image'
  );
}

const EVIDENCE_DEVICE: Record<DeviceKind, string> = {
  fc: 'flight controller',
  esc: 'ESC',
  'elrs-rx': 'ELRS receiver',
  radio: 'transmitter',
  'radio-sd': 'transmitter SD card',
  'elrs-tx': 'internal RF module',
};

/**
 * Which device, INCLUDING the index when a helicopter has two of them.
 *
 * "heliup wrote to the ESC" names neither of an S2 Ultra's, and this report is
 * where an operator finds out whether the motor they are about to spin was the
 * one that got written. Same rule `railActionLabel` keeps for the rail and the
 * dialogs.
 */
function evidenceWhere(action: PlanAction): string {
  const base = EVIDENCE_DEVICE[action.device];
  return action.escIndex !== undefined ? `${base} ${action.escIndex}` : base;
}

function readBackText(action: PlanAction, target: string): string {
  const where = evidenceWhere(action);
  switch (action.device) {
    case 'fc':
      return (
        `heliup reconnected after the reboot and the flight controller reported ${target} over ` +
        'MSP. That is the firmware naming itself on a board that booted — it is not a comparison ' +
        'of the bytes on the flash.'
      );
    case 'esc':
      return (
        `The application region was read back off ${where} inside the same 4-way session and ` +
        'matched the image byte for byte, and the settings page was re-read unchanged. That is ' +
        'the flash checking its own work: the ESC still reports its OLD version until a power ' +
        `cycle lets the new firmware stamp ${target} into the settings page, and only a separate ` +
        'read after that proves what is on it.'
      );
    default:
      return `The ${where} reported ${target} when heliup asked it after writing.`;
  }
}

function writtenText(action: PlanAction): string {
  const where = evidenceWhere(action);
  switch (action.kind) {
    case 'flash': {
      const image = action.target !== undefined ? `${action.target} image` : 'image';
      // The ESC's own sentence, because the thing that makes an AM32 flash safe
      // is what it does NOT write: the settings page holds the motor direction,
      // the timing and the version, and no firmware image puts those back.
      return action.device === 'esc'
        ? `heliup wrote the operator's AM32 ${image} to ${where}'s application region, and ` +
            'deliberately wrote nothing to its settings page.'
        : `heliup wrote the ${image} to the ${where}.`;
    }
    case 'sync-files':
      // NOT `action.component`, which is heliup's internal noun (`lua-suite`).
      // A plan step rendering as `elrs-rx` is a defect this project has already
      // caught once, in the same view.
      return action.target !== undefined
        ? `heliup wrote the ${action.target} files to the ${where}.`
        : `heliup wrote the files this step named to the ${where}.`;
    case 'restore-settings':
      return (
        `heliup replayed the settings from snapshot ${action.snapshotId ?? 'it was given'} and ` +
        'committed them with a save. The board rebooted for it, which is the only thing that ' +
        'makes a save believable.'
      );
    default:
      return `Nothing — a ${action.kind} step writes nothing.`;
  }
}

/**
 * One step's evidence, or nothing for a step that could never write.
 *
 * `noop` and `manual` are excluded rather than given two lines of "nothing":
 * their own badge already says it, and a report criticised for being long does
 * not need the same non-event stated twice per step.
 */
export function stepEvidence(
  action: PlanAction,
  result: ActionResult,
): StepEvidence | undefined {
  if (!couldWrite(action.kind)) return undefined;

  if (result.status === 'skipped') {
    return {
      written: 'Nothing. heliup did not attempt this step, so this device was not touched.',
      readBack: 'Nothing — there was nothing to read back.',
      wrote: false,
      checked: false,
    };
  }

  if (result.status === 'failed') {
    // Untouched, and heliup can prove it: the executor records a failed backup
    // WITHOUT the backup field, and every failure after one WITH it.
    if (action.requiresBackup && result.backup === undefined) {
      return {
        written:
          'Nothing. The backup did not complete, and heliup does not write to a device it could ' +
          'not back up first.',
        readBack: 'Nothing — there was nothing to read back.',
        wrote: false,
        checked: false,
      };
    }
    return {
      written:
        `heliup cannot say. This step failed after its backup, so ${evidenceWhere(action)} ` +
        'may hold anything between what it had and what was being written. The executor’s own ' +
        'words are below.',
      readBack:
        'Nothing heliup can stand behind. Re-detect the aircraft before acting on this step.',
      // NOT `wrote: true`. heliup does not get to claim a write it cannot
      // describe, and it does not get to be reassuring about one either.
      wrote: false,
      checked: false,
    };
  }

  if (result.status !== 'done') {
    // `manual`/`noop` statuses on a writing kind: the executor never produces
    // this pairing, so say so rather than inventing an outcome for it.
    return {
      written: `heliup cannot say — the executor recorded this step as “${result.status}”.`,
      readBack: 'Nothing heliup can stand behind.',
      wrote: false,
      checked: false,
    };
  }

  const target = action.target;
  if (target === undefined) {
    return {
      written: writtenText(action),
      readBack:
        'Nothing. This step names no version, so heliup ran no check after writing — this report ' +
        'does not say what the device holds now. Re-detect the aircraft to find out.',
      wrote: true,
      checked: false,
    };
  }
  return {
    written: writtenText(action),
    readBack: readBackText(action, target),
    wrote: true,
    checked: true,
  };
}

/* ------------------------------------------------------------- describing */

function tally(results: readonly ActionResult[]): Record<ActionStatus, number> {
  const counts: Record<ActionStatus, number> = {
    done: 0,
    failed: 0,
    skipped: 0,
    manual: 0,
    noop: 0,
  };
  for (const result of results) counts[result.status] += 1;
  return counts;
}

/**
 * What heliup DID, in one sentence, never read off `ok`.
 *
 * Three traps, all of them live:
 *
 *   - `ok` is true whenever nothing FAILED, which an all-skipped job satisfies.
 *   - `completed` is true when every action is `done` or `noop`, so a plan made
 *     entirely of `noop`s reports as completed while nothing was written. The
 *     count of `done` is the only thing that says heliup touched the aircraft.
 *   - none of the above says what the helicopter is running now. Only a
 *     re-detect does, and this flow has not done one — so every sentence here
 *     asks for it.
 */
export function describeJobReport(report: ApplyReport): string {
  const counts = tally(report.results);
  const parts = (Object.keys(counts) as ActionStatus[])
    .filter((status) => counts[status] > 0)
    .map((status) => `${counts[status]} ${status}`)
    .join(', ');
  const written = counts.done > 0;
  const verdict =
    counts.failed > 0
      ? `${counts.failed} ${counts.failed === 1 ? 'step' : 'steps'} failed — heliup did not finish this job.`
      : counts.skipped > 0 || counts.manual > 0
        ? 'No step failed, and the job is not finished.'
        : written
          ? 'heliup ran every step it said it would.'
          : 'heliup wrote to nothing: every step was already satisfied.';
  return `Job finished (${parts}). ${verdict} Re-detect the aircraft to see what it is actually running.`;
}

/* --------------------------------------------------------------- planning */

/**
 * The remembered ESC readings, in the shape `planAircraftJob` reads.
 *
 * `AircraftSession` stores `EscReading[]` and the planner wants an
 * `EscScanResult`, of which it reads exactly `escs[].info.version` — via
 * `summariseEscVersions`, to plan against the OLDEST when a helicopter's ESCs
 * disagree. The two fields that are not versions are stated rather than
 * guessed: `escCount` is the motor count from the sweep when the session has
 * it, and `exited` describes a 4-way interface that is not open at all, this
 * being a view of a finished sweep rather than a live one.
 */
function escVersionsView(aircraft: AircraftSession): EscScanResult | undefined {
  const readings = aircraft.remembered.escs;
  if (readings === undefined || readings.length === 0) return undefined;
  return {
    escCount: aircraft.live.escCount ?? readings.length,
    exited: true,
    escs: readings.map((reading) => ({
      index: reading.index,
      ...(reading.info !== undefined ? { info: reading.info } : {}),
      ...(reading.error !== undefined ? { error: reading.error } : {}),
    })),
  };
}

/**
 * Things the planner cannot see because they are facts about the SESSION, not
 * about the aircraft or the manifest.
 */
function sessionNotes(plan: Plan, aircraft: AircraftSession): readonly JobNote[] {
  const notes: JobNote[] = [];
  const readings = aircraft.remembered.escs ?? [];

  if (readings.length > 0 && !aircraft.isLive) {
    // The distinction `AircraftSession` exists to enforce: a version read four
    // days ago is evidence, and a job planned off it is a job planned off
    // evidence. Say which it is rather than letting it read as a measurement.
    const when = aircraft.remembered.capturedAt;
    notes.push({
      severity: 'warning',
      message:
        'The ESC versions in this plan are REMEMBERED from a previous session' +
        (when !== undefined ? ` (${when})` : '') +
        ', not measured now. Scan the ESCs again if anything on the aircraft has been swapped.',
    });
  }

  if (readings.length > 1 && plan.actions.some((action) => action.device === 'esc')) {
    // `PlanAction.id` is the device kind, so a plan carries ONE esc action
    // however many ESCs the helicopter has — an S2 Ultra has a main and a
    // motorised tail. The device tree already refuses to let a stale tail hide
    // behind a current main; a job cannot fix that, so it must not hide it.
    notes.push({
      severity: 'warning',
      message:
        `This aircraft has ${readings.length} ESCs and a plan carries one ESC step, so this job ` +
        'writes ONE of them. The others keep the firmware they are running.',
    });
  }
  return notes;
}

/**
 * Add notes to a planned job without touching its plan.
 *
 * Exported because the panel that mounts a job (`app/src/flows/jobPanel.ts`)
 * annotates one too — a partial run says which steps it is NOT running, and a
 * finished restore says the arming mapping is withheld. One implementation, so
 * a note cannot be attached two subtly different ways.
 */
export function withNotes(job: JobPlan, extra: readonly JobNote[]): JobPlan {
  return extra.length === 0 ? job : { plan: job.plan, notes: [...job.notes, ...extra] };
}

import type { LibraryEntry } from '@heliup/core';

export interface AircraftJobInput {
  readonly aircraft: AircraftSession;
  /** Needed for artifact resolution and compatible-range warnings. */
  readonly manifest?: ResolvedManifest;
  /** Library entries available for local build artifact resolution. */
  readonly library?: readonly LibraryEntry[];
  /** Verified firmware SHA-256 hashes from the registry journal, keyed by device id. */
  readonly installedSha256?: Readonly<Partial<Record<DeviceId, string>>>;
}

/**
 * Plan the whole aircraft onto its devices' INTENTS.
 *
 * Free and reversible: nothing is opened, nothing is fetched, nothing is
 * written. The result is a `planned` phase and a `planned` phase only — it is
 * never a promise that the job can run, which is {@link jobBlockers}' job.
 */
export function startAircraftJob(input: AircraftJobInput): JobPhase {
  const escs = escVersionsView(input.aircraft);
  const job = planAircraftJob({
    detect: input.aircraft.detect,
    ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
    ...(input.library !== undefined ? { library: input.library } : {}),
    ...(input.installedSha256 !== undefined ? { installedSha256: input.installedSha256 } : {}),
    ...(escs !== undefined ? { escs } : {}),
  });
  return { kind: 'planned', job: withNotes(job, sessionNotes(job.plan, input.aircraft)) };
}

export interface RollbackJobInput {
  readonly aircraft: AircraftSession;
  readonly snapshot: SettingsSnapshot;
  /**
   * Needed to resolve the flash artifacts for the snapshot's baseline. Without it a
   * rollback that has to move a version warns `artifact-missing` and blocks —
   * heliup would be offering to put the aircraft back with nothing to put it
   * back WITH.
   */
  readonly manifest?: ResolvedManifest;
}

/**
 * Plan the aircraft back to what a snapshot recorded.
 *
 * The half of the differentiator that has never existed in the app. The
 * founding brief calls unit rollback the thing nothing else on the market does,
 * and the machinery is identical to the upgrade — a different planner call and
 * the same executor — which is exactly why it was worth building the engine
 * this way in the first place.
 */
export function startRollbackJob(input: RollbackJobInput): JobPhase {
  const escs = escVersionsView(input.aircraft);
  const job = planRollbackJob({
    detect: input.aircraft.detect,
    snapshot: input.snapshot,
    ...(escs !== undefined ? { escs } : {}),
    ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
  });
  const notes = [...sessionNotes(job.plan, input.aircraft)];
  if (input.snapshot.baselineId === undefined) {
    notes.push({
      severity: 'info',
      message:
        'This snapshot records no baseline, so heliup can resolve no image for it. Only the ' +
        'settings can be put back; any version difference is left as it is.',
    });
  }
  return { kind: 'planned', job: withNotes(job, notes) };
}

/* ---------------------------------------------------------------- running */

/** Refused before anything ran. Carries the reasons so a caller can show them. */
export class JobBlockedError extends Error {
  constructor(readonly blockers: readonly JobBlocker[]) {
    super(
      `heliup will not start a job it cannot finish: ${blockers
        .map((blocker) => blocker.message)
        .join(' ')}`,
    );
    this.name = 'JobBlockedError';
  }
}

/** What the operator is being asked to agree to, priced. */
export interface JobConfirmRequest {
  readonly plan: Plan;
  readonly notes: readonly JobNote[];
  readonly costs: readonly CostTotal[];
  /** Steps heliup will write itself. */
  readonly writes: number;
  /** Steps that are the operator's to do by hand. */
  readonly manual: number;
}

/**
 * Constrained to `OwnedLink` rather than `AppLink` on purpose: running a job
 * needs the link's OWNERSHIP — is it free, mark it busy, say something when the
 * job ends — and never the transport itself. Nothing here can hold a handle
 * across an await because nothing here is given one.
 */
export interface RunJobOptions<T extends OwnedLink> {
  readonly session: LinkSession<T>;
  readonly adapters: AdapterSet;
  /**
   * The adapters' own hooks, from `heliupAdapters`. ALWAYS called through:
   * `onActionStart` is how the FC adapter learns whether the backup it is about
   * to take precedes a mass erase or a settings restore, and those are
   * different operations on different hardware states.
   */
  readonly hooks?: ApplyHooks;
  /** No yes, no write. Returning false leaves the phase exactly as it was. */
  readonly confirm: (request: JobConfirmRequest) => Promise<boolean>;
  /** Every phase change, plus the one thing `JobPhase` cannot carry: which step is live. */
  readonly onPhase?: (phase: JobPhase, progress: JobProgress) => void;
  readonly onLog?: LogFn;
  readonly now?: () => Date;
}

/**
 * Confirm a planned job and apply it.
 *
 * Returns the phase the job ended in: the same `planned` phase when the
 * operator declines (nothing ran, so there is nothing to report), and a
 * `finished` phase otherwise. Throws only for the two things a caller must not
 * do — starting from a phase that is not a plan, and starting a job that cannot
 * run ({@link JobBlockedError}).
 */
export async function runJob<T extends OwnedLink>(
  phase: JobPhase,
  options: RunJobOptions<T>,
): Promise<JobPhase> {
  if (jobIsRunning(phase)) {
    // The executor is sequential and assumes it owns every device in the plan.
    throw new Error('a job is already running — heliup runs one at a time');
  }
  if (phase.kind !== 'planned') {
    throw new Error(`there is no plan to run (job phase "${phase.kind}")`);
  }

  const job = phase.job;
  const plan = job.plan;
  const log = options.onLog ?? ((): void => undefined);
  const now = options.now ?? ((): Date => new Date());

  const blockers = jobBlockers(
    plan,
    (Object.keys(options.adapters) as DeviceKind[]).filter(
      (device) => options.adapters[device] !== undefined,
    ),
  );
  if (blockers.length > 0) throw new JobBlockedError(blockers);

  if (!planHasChanges(plan)) {
    // Nothing to write. Running it would produce a report reading "every step
    // completed" over an aircraft nobody touched — `completed` counts `noop`s.
    throw new Error('this plan writes nothing: the aircraft already matches the target');
  }
  if (!options.session.canOperate) {
    throw new Error(`the link is not ready for a job (${options.session.link.detail})`);
  }

  const costs = jobCosts(plan);
  const writes = plan.actions.filter(writesSomething).length;
  const agreed = await options.confirm({
    plan,
    notes: job.notes,
    costs,
    writes,
    manual: plan.actions.filter((action) => action.kind === 'manual').length,
  });
  if (!agreed) {
    log('job not started — the operator declined');
    // The SAME planned phase. A refusal is not an outcome, and manufacturing a
    // report for it would put a past tense on something that never happened.
    return phase;
  }

  const results: ActionResult[] = [];
  let runningActionId: string | undefined;
  const startedAt = now().toISOString();

  const emit = (next: JobPhase): void => {
    try {
      options.onPhase?.(next, {
        results: [...results],
        ...(runningActionId !== undefined ? { runningActionId } : {}),
      });
    } catch (error) {
      // A view that throws must never abort a flash that is already in
      // progress. The worst thing this codebase can do is leave a device half
      // written, and a rendering bug is not a reason to do it.
      log(`job view failed to render: ${message(error)}`);
    }
  };

  const runningPhase = (): JobPhase => ({
    kind: 'running',
    job,
    results: new Map(results.map((result) => [result.actionId, result])),
  });

  const hooks: ApplyHooks = {
    onActionStart: (action) => {
      // Through to the adapters FIRST, always: if anything below throws, the FC
      // adapter has still been told which action it is about to back up for.
      options.hooks?.onActionStart?.(action);
      runningActionId = action.id;
      emit(runningPhase());
    },
    onBackup: (action, backup) => {
      options.hooks?.onBackup?.(action, backup);
      // Logged, never pushed to the status bar. The FC's backup ends by
      // abandoning the link ("FC dropping to the DFU bootloader"), and a note
      // here would replace that with a message about a backup — burying the one
      // fact the operator needs at that moment.
      log(
        backup === null
          ? `${action.id}: nothing on this device to back up`
          : `${action.id}: backed up first — ${backup.label}`,
      );
    },
    onActionResult: (action, result) => {
      options.hooks?.onActionResult?.(action, result);
      results.push(result);
      if (runningActionId === action.id) runningActionId = undefined;
      emit(runningPhase());
    },
  };

  emit(runningPhase());

  let report: ApplyReport;
  let crash: string | undefined;
  try {
    report = await options.session.run(
      `applying ${plan.actions.length} ${plan.actions.length === 1 ? 'step' : 'steps'} · ${plan.targetBaselineId ?? plan.id}`,
      // The transport is deliberately ignored: a handle held across an await is
      // a handle that can go stale, so every adapter asks the session afresh.
      async () => applyPlan(plan, { adapters: options.adapters, hooks }),
    );
  } catch (error) {
    // `applyPlan` records failures rather than throwing, so reaching here means
    // heliup lost track of its own run. The results the hooks collected are
    // still real; the rest of the plan has no result at all, and `ui/job.ts`
    // renders exactly that as "no result recorded" rather than as untouched.
    crash = message(error);
    report = {
      planId: plan.id,
      startedAt,
      finishedAt: now().toISOString(),
      ok: false,
      completed: false,
      results: [...results],
    };
    log(`job ERROR: ${crash}`);
  }

  const finished: JobPhase = {
    kind: 'finished',
    job:
      crash === undefined
        ? job
        : withNotes(job, [
            {
              severity: 'warning',
              message:
                `heliup lost track of this job: ${crash}. The steps below show only what the ` +
                'executor recorded before it stopped — anything with no result was not reported ' +
                'on, which is not the same as untouched.',
            },
          ]),
    report,
  };
  runningActionId = undefined;
  emit(finished);

  // Last, and only now: every adapter hand-over has already happened, so this
  // cannot bury one. A phase change would replace it; `note` does not change
  // the phase, so a link that is mid-reboot still reads as mid-reboot.
  //
  // Guarded because `LinkSession` calls its listeners unguarded: a status-bar
  // listener that throws must not throw out of here, or a caller's catch would
  // roll a FINISHED job back to a plan — a future tense over steps that ran.
  try {
    options.session.note(describeJobReport(report));
  } catch (error) {
    log(`could not update the status line: ${message(error)}`);
  }
  return finished;
}

/* -------------------------------------------------------------- the mount */

/**
 * The AM32 image for the one ESC this job writes.
 *
 * heliup vendors no hash-verified AM32 builds, so this comes from a file the
 * operator picks — and a file picker needs a user gesture, which a plan run no
 * longer has. {@link JobFlow.start} therefore asks for it FIRST, inside the
 * click, before anything that could consume the gesture.
 */
export interface EscJobImage {
  /**
   * Which motor output (0-based), for a plan that does not say.
   *
   * A plan built from per-ESC readings carries `PlanAction.escIndex` on every
   * ESC step and THAT wins — the adapters are built per index from the plan, so
   * this is only the fallback for the single-step shape a remembered detection
   * produces. It used to be the only source, which is why heliup had to ask.
   */
  readonly escIndex: number;
  readonly image: Uint8Array;
  /** Where the source file says the image belongs (Intel HEX carries this). */
  readonly startAddress?: number;
  /**
   * The AM32 version this image IS. Checked against the action's target before
   * anything is erased: a 2.20 image for a step that asks for 2.21 is wrong
   * firmware, and nothing downstream would notice.
   */
  readonly version?: string;
}

