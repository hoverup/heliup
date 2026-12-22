// SPDX-License-Identifier: GPL-3.0-only

/**
 * RUNNING A JOB, with no host in it.
 *
 * `flows/job.ts` holds what a job KNOWS — costs, blockers, evidence, `runJob`
 * itself. This holds what a job DOES between the operator's yes and the
 * executor: narrow the plan to what was ticked, put the dependency closure in
 * front of a human, ask for the ESC image, build the adapters, and carry the
 * arming gate out of the restore report and onto the job's own notes.
 *
 * All of that lived in `app/src/flows/jobPanel.ts` until the command line
 * needed it, and there is exactly one honest way for a second host to get it:
 * move it here and have the browser call it. The alternative — a terminal with
 * its own copy — is the THIRD DOOR this project has already paid for once. The
 * board-configuration fix landed inside `prepareArtifact`, which the plan path
 * reached and the Advanced panel's three-button flash and `flashLocalBuild`
 * did not, so heliup shipped two more ways to write a generic F405 image onto
 * a helicopter that needed its pin map spliced in. A property that holds
 * because there is one orchestration is worth more than one that holds because
 * three call sites each remembered.
 *
 * So: **a host supplies answers and surfaces; it supplies no sequencing.**
 * Everything below is the same code whether the yes came from a `<dialog>` or
 * from a TTY read, and `jobPanel.ts` is now the renderer it always claimed to
 * be.
 *
 * ## What a host still owns, and why each one has to
 *
 *  - **`confirm`, `confirmEsc`, `confirmPulledIn`, `confirmUnmeasuredPack`** —
 *    FOUR questions, and they stay four. They are four different sets of facts
 *    (the job's price, the ESC flash plan's page list, the steps the closure
 *    added, and the check heliup could not make), and folding any two together
 *    is how one passes unread. A host that cannot ask one of them gets the SAFE
 *    answer, which is always no: absent `confirmPulledIn` means a run that
 *    would pull something in is REFUSED rather than silently widened.
 *  - **`acquireDfu`** — a browser needs a live click for `requestDevice()`, and
 *    a process with libusb needs neither. **OPTIONAL here**, which is new: a
 *    host with no DFU transport at all is a real host (`@heliup/node` is one),
 *    and the honest thing is to refuse the flash BEFORE step 1 rather than to
 *    erase a flight controller and discover it at the bootloader. See
 *    {@link JobRunner.blockers}.
 *  - **`chooseEscImage`** — heliup vendors no hash-verified AM32 builds, so the
 *    bytes come from a file the operator names.
 *  - **`chooseBoardConfig`** — an FC that does not NAME its board (older
 *    factory builds report a maker and no board name) needs a person to say
 *    which board it is. heliup ranks the pinned configs against the board's
 *    own pin map and offers only full matches; the host asks. Absent means
 *    such a flash is refused, never guessed.
 *  - **`settleRejection`** — a restore onto newer firmware can have lines
 *    rejected (every Goosky factory config loses `gov_mode = MODE1` on 4.6),
 *    and the arming gate holds the aircraft grounded until each is settled.
 *    The runner plans the migrations against `migrationRules`, applies the
 *    verified ones itself, asks the host about each of the rest, and — only
 *    when EVERY one is settled — replays the fixes and the withheld arming
 *    lines through `completeRestore`. Absent, the gate is left for the host's
 *    own surface (the web app's Resolutions panel) exactly as before.
 *
 * ## What it does NOT own
 *
 * The link. `LinkSession` is the one owner and every adapter asks it afresh;
 * nothing here holds a transport across an await.
 */

import type {
  ArtifactRef,
  CliSessionOptions,
  DeviceKind,
  DfuTransport,
  FlatImage,
  MspClientOptions,
  Plan,
  PlanAction,
  Registry,
  ResolvedManifest,
  RestoreReport,
  SettingsSnapshot,
} from '@heliup/core';
import { describeSubset, escSettingsFor, subsetPlan, withRestores } from '@heliup/core';
import type { MigrationRule, Resolution } from '@heliup/upstream';
import { heliupAdapters, type AppLink, type LogFn, type ProgressFn } from '../adapters/index.js';
import type { ArtifactFetch, ArtifactLocator } from '../flash/artifacts.js';
import {
  completeRestore,
  planRestoreMigrations,
  type BoardConfigSource,
} from '../flash/flashFlow.js';
import { isRestoreGate, RestoreGate } from '../state/restoreGate.js';
import {
  confirmedBoardSource,
  rankBoardCandidates,
  type BoardChoiceRequest,
} from '../flash/boardChoice.js';
import type { EscBackupStore } from '../registry/escBackups.js';
import type { AircraftSession } from '../state/aircraftSession.js';
import {
  installedFirmwareSha256Map,
  jobIsRunning,
  type JobPhase,
  type JobPlan,
} from '../state/job.js';
import type { LinkSession } from '../state/session.js';
import type { JobProgress } from '../ui/job.js';
import {
  jobBlockers,
  runJob,
  startAircraftJob,
  startRollbackJob,
  withNotes,
  type EscJobImage,
  type JobBlocker,
  type JobConfirmRequest,
} from './job.js';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why a host cannot drive a device kind, in the operator's words.
 *
 * Attached to the blocker rather than left to the caller so the sentence an
 * operator reads is the same one on both surfaces — and so a host that grows a
 * DFU transport deletes one string rather than editing two.
 */
export const NO_DFU_ON_THIS_HOST =
  'this build of heliup has no way to talk to an STM32 DFU bootloader, so it cannot write ' +
  'firmware to a flight controller. Nothing here can be forced past that: without a DFU ' +
  'transport the erase would succeed and the write would not.';

/** One rejected setting put to the host, with what heliup knows about it. */
export interface RejectionRequest {
  readonly resolution: Resolution;
  /** 1-based position among the settings that need a decision. */
  readonly index: number;
  readonly total: number;
  readonly fromVersion?: string;
  readonly toVersion?: string;
}

/**
 * The host's answer for one rejected setting.
 *
 *  - `apply`   — use the rule's proposed replacement (or its drop).
 *  - `default` — leave the setting at the new firmware's default.
 *  - `undefined` — no decision: the setting stays unsettled and the aircraft
 *    stays unable to arm. This is the safe answer and what "no" means.
 */
export type RejectionDecision = 'apply' | 'default' | undefined;

export interface JobRunnerOptions<T extends AppLink> {
  readonly session: LinkSession<T>;
  readonly registry: Registry;
  readonly manifest?: ResolvedManifest;
  readonly escBackups: EscBackupStore;
  /**
   * Where this host keeps its copy of an artifact. Required even when
   * `prepareImage` is supplied: an adapter must never guess where a flight
   * controller's firmware comes from.
   */
  readonly locateArtifact: ArtifactLocator;
  /**
   * How this host fetches what `locateArtifact` names — the locator's paired
   * fetcher, never mixed from two sources. See `FcAdapterOptions.fetchImpl`.
   */
  readonly fetchImpl?: ArtifactFetch;
  /**
   * Hand back a DFU transport for the bootloader the FC re-enumerated as.
   *
   * ABSENT MEANS THIS HOST CANNOT FLASH A FLIGHT CONTROLLER, and that is a
   * blocker computed before the first step rather than a failure discovered
   * with the board already erased.
   */
  readonly acquireDfu?: (reason: string) => Promise<DfuTransport>;
  readonly reacquireSerial: (reason: string) => Promise<void>;
  /** The operator's yes for the whole job. */
  readonly confirm: (request: JobConfirmRequest) => Promise<boolean>;
  /**
   * The operator's yes for the ESC flash plan specifically — the page list, the
   * addresses, the settings page. Separate from the job's yes on purpose: it is
   * a different set of facts and folding it into one question lets it pass
   * unread.
   */
  readonly confirmEsc?: (lines: readonly string[]) => Promise<boolean>;
  /**
   * The operator's yes for devices they did NOT select.
   *
   * Asked only when a partial run pulls something in — `subsetPlan` reports
   * those separately from the selection precisely so a caller can put them in
   * front of a human before anything is written. An `fc` pulled in behind an
   * `esc` selection is a full-chip erase and a settings restore, not a
   * footnote.
   *
   * Absent means a run that would pull something in is REFUSED rather than
   * silently widened.
   */
  readonly confirmPulledIn?: (
    lines: readonly string[],
    pulledIn: readonly PlanAction[],
  ) => Promise<boolean>;
  /** Asked only when the FC cannot measure the pack at all. */
  readonly confirmUnmeasuredPack?: (reason: string) => Promise<boolean>;
  /**
   * Ask for the AM32 firmware file. Absent means no ESC step can run.
   *
   * Called ONCE even when several ESCs are being written: they are the same
   * model on the same helicopter, so they take the same image, and asking per
   * ESC would be asking the same question twice.
   */
  readonly chooseEscImage?: (action: PlanAction) => Promise<EscJobImage | undefined>;
  readonly artifactFor?: (action: PlanAction) => ArtifactRef | undefined;
  /**
   * The board's own configuration for a unified FC image. Without it heliup
   * flashes a generic MCU image and the aircraft loses its pin map, gyro
   * orientation and ESC telemetry, none of which a settings restore returns.
   */
  readonly boardConfigFor?: (action: PlanAction) => BoardConfigSource | undefined;
  /**
   * Name the board for an FC that did not name itself. Called before anything
   * is built, with only the configs whose every pin agrees with the board's
   * newest snapshot; returns the chosen config key, or undefined to stop.
   * Absent means a flash of such a board is REFUSED.
   */
  readonly chooseBoardConfig?: (request: BoardChoiceRequest) => Promise<string | undefined>;
  readonly prepareImage?: (artifact: ArtifactRef, label: string) => Promise<FlatImage>;
  readonly onRestoreReport?: (
    report: RestoreReport,
    context: { readonly fromVersion?: string; readonly toVersion?: string },
  ) => void;
  /** The shipped migration rules; needed for the runner to settle a restore. */
  readonly migrationRules?: readonly MigrationRule[];
  /**
   * Decide one rejected setting. Called once per setting that a verified rule
   * did not already settle. See the header: absent leaves the arming gate to
   * the host's own surface.
   */
  readonly settleRejection?: (request: RejectionRequest) => Promise<RejectionDecision>;
  /** Called when the runner completed the restore: fixes replayed, arming back. */
  readonly onRestoreCompleted?: (report: RestoreReport) => void;
  readonly onLog?: LogFn;
  readonly onProgress?: ProgressFn;
  /**
   * Every phase this job passes through, with what the executor has recorded.
   *
   * The host's whole rendering hook: a browser repaints, a terminal prints a
   * line. `progress` is meaningful only while running — see
   * {@link JobRunner.progress}.
   */
  readonly onPhase?: (phase: JobPhase, progress: JobProgress) => void;
  readonly cli?: CliSessionOptions;
  readonly msp?: MspClientOptions;
}

export interface JobRunner {
  readonly phase: JobPhase;
  /**
   * What the executor has recorded, and ONLY while a job is running.
   *
   * **Undefined outside a run, deliberately.** Its PRESENCE is what switches a
   * surface from the plan's vocabulary to the run's, so a caller able to reach
   * the resting `{ results: [] }` would describe a run that is not happening.
   */
  readonly progress: JobProgress | undefined;
  /** Everything standing between this plan and its first step. */
  blockers(plan: Plan): readonly JobBlocker[];
  /**
   * Plan the aircraft onto its devices' INTENTS. Writes nothing.
   *
   * No baseline parameter: the plan is derived per device from
   * (reading, intent) off the aircraft's own record, and the runner's manifest
   * is consulted as knowledge (artifacts, compatible ranges). `extra` is for
   * steps that are NOT part of reaching an intent and exist only because an
   * operator asked for them — today, putting a stored ESC backup back. They
   * are appended rather than planned because `planUpgrade` answers one
   * question ("what do the intents require") and a restore is not an answer to
   * it; and they arrive here, in the plan, rather than being run down a path
   * of their own, because there is ONE way to compose a write in heliup and a
   * second one is how a protection comes to be remembered twice. See
   * `plan/restore.ts`.
   */
  plan(aircraft: AircraftSession, extra?: readonly PlanAction[]): JobPhase;
  /** Plan the aircraft back to a snapshot. Writes nothing. */
  rollback(aircraft: AircraftSession, snapshot: SettingsSnapshot): JobPhase;
  /**
   * Confirm and apply the planned job.
   *
   * With no argument this runs the WHOLE plan, which is the safe reading of
   * "start" and the only one a run control says. Given a selection it runs
   * those devices plus their dependency closure. An EMPTY selection is refused
   * rather than treated as "everything": the difference between those two
   * readings of an empty tick-box is a mass erase.
   */
  start(selection?: readonly string[]): Promise<JobPhase>;
  /** Drop the plan or the report. */
  clear(): void;
}

export function createJobRunner<T extends AppLink>(options: JobRunnerOptions<T>): JobRunner {
  const log = options.onLog ?? ((): void => undefined);

  let phase: JobPhase = { kind: 'none' };
  let progress: JobProgress = { results: [] };
  /**
   * The aircraft this plan is about, kept WITH the plan rather than taken once
   * at construction.
   *
   * `AircraftSession` is replaced whole on every detect precisely so nothing
   * from the previous helicopter can be carried forward, and an aircraft id
   * captured when the runner was built is exactly such a carry-forward: plan on
   * helicopter A, connect helicopter B, and the job would write B's flash while
   * snapshotting and backing up against A's record in the registry.
   */
  let aircraft: AircraftSession | undefined;

  /**
   * Devices this runner could build an adapter for, given how it is wired —
   * and, for each one it could not, the sentence saying why.
   *
   * The FC is the interesting case and it is not all-or-nothing. A
   * `restore-settings` action replays a dump over the serial link and never
   * goes near a bootloader, so a host with no DFU transport can still run one;
   * a `flash` cannot. Judging the DEVICE alone would either refuse a restore
   * that works or admit a flash that cannot, and both are wrong in the
   * direction that matters.
   */
  const capability = (
    plan: Plan,
  ): { readonly canDrive: readonly DeviceKind[]; readonly why: Partial<Record<DeviceKind, string>> } => {
    const canDrive: DeviceKind[] = [];
    const why: Partial<Record<DeviceKind, string>> = {};
    const fcFlashes = plan.actions.some(
      (action) => action.device === 'fc' && action.kind === 'flash',
    );
    if (options.acquireDfu !== undefined || !fcFlashes) canDrive.push('fc');
    else why.fc = NO_DFU_ON_THIS_HOST;
    // An ESC FLASH needs an image the operator names; with no way to ask,
    // heliup cannot drive one however well the adapter works. A RESTORE needs
    // no such question — its bytes are a backup heliup already holds, named by
    // the step — so judging the device alone would refuse the one operation
    // that exists for when a flash went wrong. Same shape as the FC's split
    // above: `flash` and `restore-settings` are different capabilities.
    const escFlashes = plan.actions.some(
      (action) => action.device === 'esc' && action.kind === 'flash',
    );
    if (options.chooseEscImage !== undefined || !escFlashes) canDrive.push('esc');
    else {
      why.esc =
        'heliup vendors no AM32 builds, so an ESC step needs a firmware file named by the ' +
        'operator, and this run has no way to ask for one.';
    }
    return {
      canDrive: canDrive.filter((device) => plan.actions.some((a) => a.device === device)),
      why,
    };
  };

  const blockersFor = (plan: Plan): readonly JobBlocker[] => {
    const { canDrive, why } = capability(plan);
    return jobBlockers(plan, canDrive, why);
  };

  const move = (next: JobPhase): void => {
    phase = next;
    options.onPhase?.(next, progress);
  };

  /**
   * The live phase, read through a function.
   *
   * `phase` is reassigned from inside callbacks, which the compiler's narrowing
   * cannot see: a `phase.kind` check before an await stays "true" to the type
   * system long after the job has moved on.
   */
  const current = (): JobPhase => phase;

  const clear = (): void => {
    if (jobIsRunning(phase)) return; // nothing may drop a job mid-flight
    progress = { results: [] };
    aircraft = undefined;
    move({ kind: 'none' });
  };

  /**
   * Narrow a planned phase to the devices asked for, having shown whatever the
   * closure had to add.
   *
   * Returns undefined when the run must not happen: an empty selection, a
   * selection that names nothing in the plan, or a pull-in the operator did not
   * agree to. Every one of those is a refusal rather than a widening — a subset
   * that quietly grows is worse than no subset at all, because the operator
   * believes they limited the blast radius.
   */
  const narrow = async (
    planned: Extract<JobPhase, { kind: 'planned' }>,
    selection: readonly string[],
  ): Promise<Extract<JobPhase, { kind: 'planned' }> | undefined> => {
    if (selection.length === 0) {
      log('nothing selected — heliup will not read an empty selection as "everything"');
      return undefined;
    }
    const subset = subsetPlan(planned.job.plan, selection);
    if (subset.plan.actions.length === 0) {
      log('nothing in this plan touches the devices you selected');
      return undefined;
    }
    if (subset.pulledIn.length > 0) {
      const lines = describeSubset(subset);
      for (const line of lines) log(`subset: ${line}`);
      const agreed =
        options.confirmPulledIn !== undefined
          ? await options.confirmPulledIn(lines, subset.pulledIn)
          : false;
      if (!agreed) {
        log('job not started — the devices your selection depends on were not agreed to');
        return undefined;
      }
    }
    // The subset keeps the plan's id, so a report still lines up against these
    // steps — and the steps it carries are the ones that actually ran, which is
    // the only honest thing for a report to describe.
    return {
      kind: 'planned',
      job: withNotes(
        { plan: subset.plan, notes: planned.job.notes },
        subset.excluded.length > 0
          ? [
              {
                severity: 'info',
                message:
                  `This is a PARTIAL run: ${subset.excluded.length} step(s) of the plan ` +
                  `(${subset.excluded.map((action) => action.id).join(', ')}) are not in it ` +
                  'and are left exactly as they are.',
              },
            ]
          : [],
      ),
    };
  };

  /**
   * Settle a restore's rejections and re-enable arming, when the host can ask.
   *
   * True only when the completion SAVED with nothing rejected — the one state
   * in which this aircraft may arm. Everything else (no callback, a restore
   * that did not save, a setting left undecided, a completion that failed)
   * returns false and the arming-gate warning stands. The gate itself is
   * `RestoreGate`: no decision here can open it while anything is pending.
   */
  const settleRestore = async (
    report: RestoreReport,
    context: { readonly fromVersion?: string; readonly toVersion?: string },
  ): Promise<boolean> => {
    let armingLines: readonly string[];
    let fixes: readonly string[];
    if (report.errors.length === 0 && report.heldBack.length > 0 && report.saved) {
      armingLines = report.heldBack;
      fixes = [];
    } else {
      if (options.settleRejection === undefined || options.migrationRules === undefined) {
        return false;
      }
      const migration = planRestoreMigrations({
        report,
        rules: options.migrationRules,
        // An unknown version matches no rule, so every rejection becomes a
        // question rather than a guess.
        fromVersion: context.fromVersion ?? '',
        toVersion: context.toVersion ?? '',
      });
      const gate = RestoreGate.fromReport(report, migration);
      if (!isRestoreGate(gate)) return false;
      for (const fix of migration.autoFixes) log(`resolve: auto-applying ${fix} (verified rule)`);
      const pending = migration.resolutions.filter((resolution) => resolution.status !== 'auto');
      for (const [position, resolution] of pending.entries()) {
        const decision = await options.settleRejection({
          resolution,
          index: position + 1,
          total: pending.length,
          ...(context.fromVersion !== undefined ? { fromVersion: context.fromVersion } : {}),
          ...(context.toVersion !== undefined ? { toVersion: context.toVersion } : {}),
        });
        if (decision === 'apply' && resolution.replacement !== null) {
          gate.apply(resolution.line, resolution.replacement);
          log(`resolve: applying ${resolution.replacement}`);
        } else if (decision === 'apply' || decision === 'default') {
          // A proposed DROP has no replacement line, and leaving a setting at
          // the firmware default sends nothing either: both settle by omission.
          gate.skip(resolution.line);
          log(`resolve: ${resolution.setting} left at the firmware default`);
        } else {
          log(`resolve: ${resolution.setting} left unsettled — arming stays withheld`);
        }
      }
      if (!gate.canComplete) return false;
      armingLines = gate.armingLines;
      fixes = gate.fixes;
    }
    try {
      await options.reacquireSerial('completing the restore');
      const transport = options.session.requireLive();
      const completed = await completeRestore({
        transport,
        armingLines,
        ...(fixes.length > 0 ? { fixes } : {}),
        unresolvedCount: 0,
        ...(options.cli !== undefined ? { cli: options.cli } : {}),
      });
      // `save` reboots the FC: walk away, never close a rebooting device.
      options.session.abandon('FC rebooting after the completion save');
      if (!completed.saved || completed.errors.length > 0) {
        log(
          `completion did not finish cleanly (${completed.errors.length} rejected` +
            `${completed.saved ? '' : ', NOT saved'}) — arming stays withheld`,
        );
        return false;
      }
      log('arming re-enabled and saved — restore complete');
      options.onRestoreCompleted?.(completed);
      return true;
    } catch (error) {
      log(`completion failed: ${message(error)} — arming stays withheld`);
      return false;
    }
  };

  const start = async (selection?: readonly string[]): Promise<JobPhase> => {
    if (jobIsRunning(phase)) {
      log('a job is already running — heliup runs one at a time');
      return phase;
    }
    if (phase.kind !== 'planned') {
      log('there is no plan to run');
      return phase;
    }
    const whole = phase;
    const planned = selection === undefined ? whole : await narrow(whole, selection);
    if (planned === undefined) return whole;
    const plan = planned.job.plan;

    // BEFORE anything is built, let alone run. `runJob` computes blockers of
    // its own, but only from the adapter set — it can see that no adapter was
    // registered and cannot see that the one registered has no bootloader to
    // talk to. Left to that check a host with no DFU transport passed straight
    // through: the FC adapter existed, the backup dropped the board into its
    // bootloader, and `acquireDfu` threw at the one moment the aircraft was
    // erased and unreachable. So the host capability is enforced here, where
    // refusing still costs nothing.
    const blocked = blockersFor(plan);
    if (blocked.length > 0) {
      log(`job not started: ${blocked.map((blocker) => blocker.message).join(' ')}`);
      return whole;
    }
    const target = aircraft;
    if (target === undefined) {
      // A plan without the aircraft it was planned for. Guessing an id here is
      // how one helicopter's backup gets filed under another's.
      log('the aircraft this job was planned for is gone — detect again');
      // The WHOLE plan, which is what is on screen: nothing ran, and narrowing
      // it here would silently discard the steps the operator did not select.
      return whole;
    }
    const aircraftId = target.aircraftId;

    // As early in the operator's gesture as it can be: a browser file picker
    // needs the click's transient activation, and anything awaited before it
    // may consume it. The pull-in confirmation above is the one thing that
    // legitimately comes first — it decides whether there is a run at all.
    let escImage: EscJobImage | undefined;
    const escAction = plan.actions.find(
      (action) => action.device === 'esc' && action.kind === 'flash',
    );
    // A RESTORE STEP NEEDS AN ESC ADAPTER AND NO IMAGE. Its bytes come out of
    // the backup store, named by the step, so there is nothing to ask the
    // operator for — asking anyway would be a file picker in front of a
    // recovery. The adapter is built either way; only its `image` differs.
    const escRestore = plan.actions.find(
      (action) =>
        action.device === 'esc' &&
        (action.kind === 'restore-image' || action.kind === 'restore-settings'),
    );
    if (escAction !== undefined && options.chooseEscImage !== undefined) {
      escImage = await options.chooseEscImage(escAction);
      if (escImage === undefined) {
        log('job not started — no ESC firmware file was chosen');
        return whole;
      }
    }

    // AN FC THAT DID NOT NAME ITS BOARD is asked about HERE, before any
    // adapter exists: the answer decides which bytes go on the board, and a
    // refusal now costs nothing. `boardConfigFor` alone would reach the same
    // refusal inside the backup, but only a question can get past it.
    let boardConfigFor = options.boardConfigFor;
    const fcFlash = plan.actions.find((action) => action.device === 'fc' && action.kind === 'flash');
    const unnamedSource = fcFlash !== undefined ? boardConfigFor?.(fcFlash) : undefined;
    if (fcFlash !== undefined && unnamedSource?.unnamed !== undefined) {
      const unnamed = unnamedSource.unnamed;
      if (options.chooseBoardConfig === undefined) {
        log(
          'job not started — this flight controller does not name its board, and this host cannot ' +
            'ask which board it is. Flash it once with the Rotorflight Configurator, choosing its ' +
            'board, and heliup can manage it from then on.',
        );
        return whole;
      }
      const snapshots = options.registry.getAircraft(aircraftId).snapshots;
      const evidence = [...snapshots].reverse().find((snapshot) => (snapshot.settingsDump ?? '').trim() !== '');
      if (evidence === undefined) {
        log(
          'job not started — this flight controller does not name its board, and heliup has no ' +
            'settings snapshot to read its pin map from. Take one first (snapshot capture), then run again.',
        );
        return whole;
      }
      let ranked;
      try {
        ranked = await rankBoardCandidates({
          unnamed,
          dump: evidence.settingsDump ?? '',
          locate: options.locateArtifact,
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        });
      } catch (error) {
        log(`job not started — could not read the board configurations to compare: ${message(error)}`);
        return whole;
      }
      const offered = ranked.filter((candidate) => candidate.offerable);
      const ruledOut = ranked.filter((candidate) => !candidate.offerable);
      if (offered.length === 0) {
        log(
          'job not started — this flight controller does not name its board, and no board ' +
            'configuration heliup pins matches its pin map. Flash it with the Rotorflight ' +
            'Configurator, choosing its board.',
        );
        return whole;
      }
      const chosenKey = await options.chooseBoardConfig({
        ...(unnamed.manufacturerId !== undefined ? { manufacturerId: unnamed.manufacturerId } : {}),
        ...(unnamed.targetName !== undefined ? { targetName: unnamed.targetName } : {}),
        evidence: { snapshotId: evidence.id, takenAt: evidence.takenAt },
        offered,
        ruledOut,
      });
      // Only an OFFERED key counts. A host that hands back anything else —
      // a typo, a ruled-out config — gets the same answer as no answer.
      const chosen = offered.find((candidate) => candidate.key === chosenKey);
      if (chosen === undefined) {
        log('job not started — no board was confirmed');
        return whole;
      }
      log(
        `board confirmed: ${chosen.key} (${chosen.score.matched} of ${chosen.score.total} pins agree ` +
          `with snapshot ${evidence.id})`,
      );
      const confirmed = confirmedBoardSource(chosen, unnamedSource.header.hash);
      const inner = boardConfigFor;
      boardConfigFor = (action) =>
        action.device === 'fc' && action.kind === 'flash' ? confirmed : inner?.(action);
    }

    // THE SETTINGS THAT GO WITH THIS IMAGE, on this motor: the manifest's
    // `escSettings` for the image being written, keyed by the image's OWN name
    // block (byte evidence, not the record — a flash can change the name, as
    // GSK_3S_F421 → GOOSKY_3S_F421 did) and by the version the step targets.
    const escSettings =
      escAction !== undefined && escImage !== undefined && options.manifest !== undefined
        ? (() => {
            const target = am32ImageName(escImage.image);
            const version = escAction.target;
            if (target === undefined || version === undefined) return undefined;
            return escSettingsFor(options.manifest, {
              version,
              target,
              escIndex: escImage.escIndex ?? escAction.escIndex ?? 0,
            });
          })()
        : undefined;
    if (escSettings !== undefined) {
      log(
        `ESC ${escSettings.escIndex}: settings go with this image — ` +
          Object.entries(escSettings.fields)
            .map(([field, value]) => `${field} = ${value}`)
            .join(', '),
      );
    }

    let restoreContext: { readonly fromVersion?: string; readonly toVersion?: string } = {};
    const built = heliupAdapters<T>({
      plan,
      fc: {
        session: options.session,
        registry: options.registry,
        aircraftId,
        // So the PRE-FLASH snapshot can derive which baseline describes what is
        // about to be erased. That snapshot is the rollback target for this
        // very job, so without it the job destroys its own way back.
        manifest: options.manifest,
        locateArtifact: options.locateArtifact,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        // A plan reaching DFU with no way to acquire one has already been
        // refused by `blockers`; this throw is the second, independent failure
        // that makes reaching it impossible rather than merely unlikely.
        acquireDfu:
          options.acquireDfu ??
          (async (): Promise<DfuTransport> => {
            throw new Error(NO_DFU_ON_THIS_HOST);
          }),
        reacquireSerial: options.reacquireSerial,
        ...(options.artifactFor !== undefined ? { artifactFor: options.artifactFor } : {}),
        ...(boardConfigFor !== undefined ? { boardConfigFor } : {}),
        ...(options.prepareImage !== undefined ? { prepareImage: options.prepareImage } : {}),
        onRestoreReport: (report, context) => {
          restoreContext = context;
          options.onRestoreReport?.(report, context);
        },
        ...(options.cli !== undefined ? { cli: options.cli } : {}),
        ...(options.msp !== undefined ? { msp: options.msp } : {}),
        ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
        // `applyPlan` builds its own ApplyContext and never passes onProgress
        // through, so progress has to be wired at construction or it is lost.
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      },
      ...(escImage !== undefined || escRestore !== undefined
        ? {
            esc: {
              session: options.session,
              reacquireSerial: options.reacquireSerial,
              aircraftId,
              // So a completed ESC write records itself in the device's journal.
              registry: options.registry,
              escIndex: escImage?.escIndex ?? escRestore?.escIndex ?? 0,
              ...(escImage !== undefined ? { image: escImage.image } : {}),
              ...(escImage?.startAddress !== undefined
                ? { imageStartAddress: escImage.startAddress }
                : {}),
              ...(escImage?.version !== undefined ? { imageVersion: escImage.version } : {}),
              ...(escSettings !== undefined
                ? {
                    settingsEdits: Object.entries(escSettings.fields).map(([field, value]) => ({
                      field,
                      value,
                    })),
                    settingsEditsReason: escSettings.reason,
                  }
                : {}),
              backups: options.escBackups,
              confirm: options.confirmEsc ?? (async (): Promise<boolean> => false),
              ...(options.confirmUnmeasuredPack !== undefined
                ? { confirmUnmeasuredPack: options.confirmUnmeasuredPack }
                : {}),
              ...(options.msp !== undefined ? { msp: options.msp } : {}),
              ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
              ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
            },
          }
        : {}),
    });

    try {
      const ended = await runJob(planned, {
        session: options.session,
        adapters: built.adapters,
        hooks: built.hooks,
        confirm: options.confirm,
        onPhase: (next, runProgress) => {
          progress = runProgress;
          move(next);
        },
        ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
      });
      // The arming gate outlives the job: `restoreDump` withholds the BOXARM
      // mapping until every rejected line is settled, so an aircraft can finish
      // a job looking healthy and be unable to arm. Say so on the report rather
      // than leaving it in the log.
      const restore = built.fc?.lastRestore;
      if (
        ended.kind === 'finished' &&
        restore !== undefined &&
        (restore.heldBack.length > 0 || restore.errors.length > 0) &&
        (await settleRestore(restore, restoreContext))
      ) {
        const noted: JobPhase = {
          kind: 'finished',
          job: withNotes(ended.job, [
            {
              severity: 'info',
              message:
                `${restore.errors.length} rejected setting(s) were settled and arming was ` +
                're-enabled. Check the governor and the arm switch on the bench before flying.',
            },
          ]),
          report: ended.report,
        };
        move(noted);
        return noted;
      }
      if (ended.kind === 'finished' && restore !== undefined && restore.heldBack.length > 0) {
        const noted: JobPhase = {
          kind: 'finished',
          job: withNotes(ended.job, [
            {
              severity: 'warning',
              message:
                `${restore.errors.length} setting(s) were rejected by the new firmware and the ` +
                `arming mapping is WITHHELD (${restore.heldBack.length} line(s)). This aircraft ` +
                'cannot arm until every rejection is settled.',
            },
          ]),
          report: ended.report,
        };
        move(noted);
        return noted;
      }
      return ended;
    } catch (error) {
      // A refusal, not an outcome: the plan is untouched and still runnable if
      // whatever blocked it is fixed. But only ever back to the PLAN if that is
      // still where the job is — `runJob` refuses before it emits anything, so
      // a phase that has moved on describes steps that really ran, and putting
      // a future tense over those would be the exact lie this whole design
      // exists to stop.
      log(`job not started: ${message(error)}`);
      const now = current();
      if (now.kind === 'planned' || now.kind === 'none') {
        // Back to the WHOLE plan, not the subset that was refused. Leaving the
        // narrowed one behind would quietly throw away the steps the operator
        // did not select this time round.
        move(whole);
        return whole;
      }
      return now;
    }
  };

  return {
    get phase(): JobPhase {
      return phase;
    },
    get progress(): JobProgress | undefined {
      return jobIsRunning(phase) ? progress : undefined;
    },
    blockers: blockersFor,
    plan(target: AircraftSession, extra: readonly PlanAction[] = []): JobPhase {
      if (jobIsRunning(phase)) return phase;
      // Always refresh the session's `Aircraft` record from the authoritative
      // registry so a caller holding an older `AircraftSession` copy can never
      // plan against stale device versions or intents.
      const fresh = target.withAircraft(options.registry.getAircraft(target.aircraftId));
      aircraft = fresh;
      const planned = startAircraftJob({
        aircraft: fresh,
        ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
        library: options.registry.libraryEntries(),
        installedSha256: installedFirmwareSha256Map(options.registry, target.aircraftId),
      });
      const next: JobPhase =
        planned.kind === 'planned' && extra.length > 0
          ? {
              kind: 'planned',
              job: { ...planned.job, plan: withRestores(planned.job.plan, extra) },
            }
          : planned;
      move(next);
      return next;
    },
    rollback(target: AircraftSession, snapshot: SettingsSnapshot): JobPhase {
      if (jobIsRunning(phase)) return phase;
      const fresh = target.withAircraft(options.registry.getAircraft(target.aircraftId));
      aircraft = fresh;
      const next = startRollbackJob({
        aircraft: fresh,
        snapshot,
        ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
      });
      move(next);
      return next;
    },
    start,
    clear,
  };
}

export type { JobPlan };

/**
 * The firmware name an AM32 image carries in its 32-byte name block — the last
 * 32 bytes of an image that ends at the settings page, which every official
 * release does (two segments: code, then that block). Undefined unless it
 * reads as a plain AM32 target name, so a raw dump or a short image never
 * matches a manifest key by accident.
 */
function am32ImageName(image: Uint8Array): string | undefined {
  if (image.length < 32) return undefined;
  const block = image.subarray(image.length - 32);
  const end = block.indexOf(0);
  const name = new TextDecoder().decode(block.subarray(0, end === -1 ? 32 : end));
  return /^[A-Z0-9_]{3,31}$/.test(name) ? name : undefined;
}
