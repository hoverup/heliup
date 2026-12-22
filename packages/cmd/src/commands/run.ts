// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup run` — the ONE place a multi-device write starts.
 *
 * It is the terminal's RUN BAR, and that is not a metaphor: it drives
 * `createJobRunner`, which is the same object `app/src/flows/jobPanel.ts`
 * drives, so the sequence between the operator's yes and the executor is one
 * implementation with two front ends. Nothing here decides anything about a
 * helicopter. If a future edit finds itself writing a flash sequence in this
 * file it is building the third door, and the board-configuration defect is
 * what that costs: the fix landed in `prepareArtifact`, two other paths reached
 * `flashImage` without it, and heliup shipped aircraft with no gyro
 * orientation and no ESC telemetry that a settings restore cannot put back.
 *
 * ## There is no `heliup apply`, and `run` is not a rename of it
 *
 * `plan` is a NOUN here — the plan detection already produced — exactly as it
 * became in the app: `planUpgrade` is a pure function over readings heliup is
 * already holding, so there is no gesture that makes one. `run` is the app's
 * `Run` / `Run all`.
 *
 * It is not the only command that writes, and the rule is not "one write button
 * in the product" — `ui-flows.md` §2.3 states it exactly: **a multi-device
 * operation with a dependency closure starts only in the run bar; a
 * single-device operation starts only on that device.** `heliup esc restore` is
 * a byte-exact restore of bytes that came off that very ESC, with no closure
 * and nothing else moving, so it belongs on the device. A plan reachable from a
 * device control would be a closure nobody scoped.
 *
 * ## What it asks, and why it is four questions
 *
 *   1. **the closure** — `--only` narrows the plan, and `subsetPlan` returns
 *      the dependency CLOSURE. Anything the closure had to ADD is put in front
 *      of the operator on its own, with its reason, BEFORE anything runs. An
 *      `fc` pulled in behind an `esc` selection is a full-chip erase.
 *   2. **the job** — the whole plan, its steps and its physical costs.
 *   3. **the ESC flash plan** — the page list, the addresses, the settings page
 *      that will not be written.
 *   4. **the unmeasured pack** — only when the FC could not answer at all, and
 *      it is an ATTESTATION rather than a confirmation: the operator is taking
 *      on a check heliup could not make.
 *
 * They stay four. They are four different sets of facts, and merging any two to
 * save a keystroke is how the one that mattered passes unread. There is no
 * `--yes`, and stdin that is not a terminal answers NO to all of them.
 *
 * ## The number printed is the number of WRITES
 *
 * `subsetPlan` puts the closure in `plan.actions` and the ticks alone in
 * `selected`. The rail printed the second on its Run button, so ticking the
 * tail ESC read "Run 1 selected" and ran two steps, the second a full-chip
 * erase of the flight controller. A CLI printing "1 selected" and writing 2 has
 * the identical defect, so the headline here is the closure count and the
 * ticked count is a subordinate clause.
 */

import {
  appliedIntentOf,
  baselineInstalling,
  COMPONENT_LABEL,
  intentFor,
  planHasChanges,
  type PlanAction,
  type RestoreReport,
} from '@heliup/core';
import {
  AircraftSession,
  boardConfigSourceFor,
  createJobRunner,
  jobCosts,
  type EscJobImage,
  type JobPhase,
  type JobRunner,
} from '@heliup/flows';
import { artifactCache, FileByteStore, objectsPath } from '@heliup/node';
import { stringOption } from '../args.js';
import type { Cli, SessionHandle } from '../context.js';
import { resolveJobDfu, withSession } from '../context.js';
import { CommandError, EXIT, Refusal, type ExitCode } from '../exit.js';
import { loadEscImage } from '../escImage.js';
import { jobExit, jobReportRecords, renderArmingGate, renderJobReport } from '../render/job.js';
import { renderPlan } from '../render/plan.js';
import { pairs, wrap } from '../render/text.js';
import { ask, attest, chooseBoard, decideRejection, requireInteractive } from '../tty.js';
import { parseMigrationRules } from '@heliup/upstream';
import migrationsJson from '@heliup/manifest/data/migrations.json' with { type: 'json' };
import { detectOnCable } from './detect.js';

/**
 * The steps this run is scoped to, from `--only`.
 *
 * **An empty `--only` is refused, never widened.** `--only ''` and `--only ,,`
 * are the terminal's empty tick-box, and the difference between the two
 * readings of one is a mass erase.
 */
export function parseSelection(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  if (ids.length === 0) {
    throw new Refusal(
      '--only was given with nothing in it, and heliup will not read that as "everything".',
      'Name the steps to run (`--only esc-1`), or leave --only off to run the whole plan.',
    );
  }
  return ids;
}

export async function commandRun(cli: Cli): Promise<number> {
  // Before the port is even opened. A scripted invocation must refuse with the
  // hardware untouched, not at the first question with a board in DFU.
  requireInteractive(cli.terminal, 'heliup run');
  const selection = parseSelection(stringOption(cli.args, 'only'));
  const escImagePath = stringOption(cli.args, 'esc-image');

  return withSession(cli, async (handle) =>
    runJobOnCable(cli, handle, {
      selection,
      escImagePath,
      plan: (runner, aircraft) => runner.plan(aircraft),
      heading: (name) => `Bringing ${name} to its intended versions`,
      offerTemplate: true,
    }),
  );
}

export interface JobCommandOptions {
  readonly selection: readonly string[] | undefined;
  readonly escImagePath: string | undefined;
  /** Produce the planned phase. The two callers differ only here. */
  readonly plan: (runner: JobRunner, aircraft: AircraftSession) => JobPhase;
  readonly heading: (aircraftName: string, baselineId?: string) => string;
  /**
   * When the aircraft has no intents at all — a helicopter heliup has never
   * been told anything about, which is every first run — offer the newest
   * template instead of planning nothing. `run` sets it; `rollback` does not,
   * because a snapshot is its own target.
   */
  readonly offerTemplate?: boolean;
}

/** The aircraft's own device classes: the slots a template materialises onto. */
const AIRCRAFT_SLOTS = ['fc', 'esc', 'rx'] as const;

/**
 * Detect, plan, confirm and apply — shared by `run` and `rollback`, because
 * they differ in exactly one call and everything after it is the same
 * machinery. A second copy of this would be a second set of confirmations to
 * get subtly wrong.
 */
export async function runJobOnCable(
  cli: Cli,
  handle: SessionHandle,
  options: JobCommandOptions,
): Promise<ExitCode> {
  const detected = await detectOnCable(cli, { transport: handle.session.requireLive() });
  let detect = detected.detect;
  const registry = await cli.openRegistry();

  // A first run: heliup has never been told what this helicopter should run,
  // so a plan would be empty and the operator would have to know about
  // `heliup pin`. Offer the newest template — with every version it would set
  // in front of them — and apply it only on a typed yes. A no plans nothing.
  if (
    options.offerTemplate === true &&
    AIRCRAFT_SLOTS.every((slot) => intentFor(detect.aircraft.intents, slot) === undefined)
  ) {
    const template = cli.manifest.latest('latest') ?? cli.manifest.latest('stable');
    if (template !== undefined) {
      const installs = (['rotorflight', 'am32', 'elrs'] as const).flatMap((component) => {
        const version = template.installTarget(component);
        return version === undefined ? [] : [`  ${COMPONENT_LABEL[component]} ${version}`];
      });
      const agreed = await ask(cli.terminal, cli.out, {
        title: `${detect.aircraft.name} has no template yet`,
        detail: [
          ...wrap(
            `heliup has not been told which versions this helicopter should run. The newest ` +
              `template it ships is ${template.id}, which intends:`,
            76,
          ),
          ...installs,
          '',
          ...wrap(
            'Agreeing records that intent; it writes nothing to the helicopter. The plan that ' +
              'follows is shown, and asked about, before anything is written.',
            76,
          ),
        ],
      });
      if (!agreed) {
        throw new Refusal(
          'no template was applied, so heliup has nothing to plan for this aircraft.',
          `Nothing was written. Apply one with \`heliup pin ${template.id}\` when you are ready.`,
        );
      }
      const updated = await registry.applyAircraftTemplate(detect.aircraft.id, template);
      cli.out.line(`template ${template.id} applied to ${detect.aircraft.name}.`);
      detect = { ...detect, aircraft: updated };
    }
  }
  const aircraft = AircraftSession.begin(detect);

  const cache = artifactCache({
    home: cli.home,
    byteStore: new FileByteStore(objectsPath(cli.home)),
    ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
  });

  const acquireDfu = await resolveJobDfu(cli);

  let restoreReport: { report: RestoreReport } | undefined;
  let restoreCompleted = false;

  const runner = createJobRunner({
    session: handle.session,
    registry,
    manifest: cli.manifest,
    escBackups: cli.escBackups(),
    locateArtifact: cache.locate,
    // The cache's own fetcher, never the global fetch: the pair shares one
    // map, and splitting it bypasses the read-through cache — which is also
    // the only way a field flash works with no connectivity.
    fetchImpl: cache.fetch,
    // The FC flash rides on this. Undefined means this host's libusb cannot
    // load, and the runner turns that into the NO_DFU blocker BEFORE step 1 —
    // never a throw at the bootloader with the board already erased.
    ...(acquireDfu !== undefined ? { acquireDfu } : {}),
    // Unified images need the board's own configuration spliced in; without
    // it the plan writes a generic MCU image and the aircraft loses its pin
    // map, gyro orientation and ESC telemetry — none of which a settings
    // restore returns. Wired TOGETHER with `acquireDfu` on purpose: a host
    // that can suddenly flash and does not name the board is the fourth door.
    // The baseline is whichever shipped one INSTALLS the fc intent's version,
    // else the newest stable — a board config answers "which helicopter is
    // this", not "which version", so an intentless aircraft keeps the
    // applyBoardConfig gate armed either way (same derivation as the app's
    // boardConfigForFlash).
    boardConfigFor: () => {
      const record = detect.aircraft;
      const fcIntent = appliedIntentOf(
        intentFor(record.intents, 'fc'),
        record.devices['fc']?.version,
      );
      const baseline =
        (fcIntent !== undefined
          ? baselineInstalling(
              cli.manifest,
              'rotorflight',
              fcIntent.version,
              fcIntent.kind === 'desired' ? fcIntent.templateId : undefined,
            )
          : undefined) ?? cli.manifest.latest('stable');
      return boardConfigSourceFor(detect.identity, baseline);
    },
    // An FC that does not NAME its board (older factory builds) cannot be
    // looked up; the runner ranks the pinned configs against its pin map and
    // this is where the operator names it. Absent, such a flash is refused.
    chooseBoardConfig: async (request) => chooseBoard(cli.terminal, cli.out, request),
    reacquireSerial: handle.reacquire,
    confirm: async (request) => {
      cli.out.heading('This job writes to hardware');
      cli.out.lines(
        pairs([
          // The CLOSURE, not the ticks. See the header.
          ['steps that will run', String(request.plan.actions.length)],
          ['of those, writes', String(request.writes)],
          ['your work, by hand', String(request.manual)],
          ['costs', jobCosts(request.plan).map((total) => `${total.cost} ×${total.count}`).join(' · ') || 'none'],
        ]),
      );
      return ask(cli.terminal, cli.out, {
        title: 'Run this job?',
        detail: renderPlan({ plan: request.plan, notes: request.notes }),
        needs: jobCosts(request.plan).map((total) => total.cost),
      });
    },
    confirmPulledIn: async (lines, pulledIn) =>
      ask(cli.terminal, cli.out, {
        title: 'Your selection needs steps you did not ask for',
        detail: [
          ...wrap(
            'heliup will not run a step whose dependency is missing, so these came in with what ' +
              'you named. Read them: an FC pulled in behind an ESC is a full-chip erase and a ' +
              'settings restore, not a footnote.',
            76,
          ),
          '',
          ...pulledIn.map((action: PlanAction) => `  + ${action.id} (${action.kind})`),
          '',
          ...lines,
        ],
      }),
    confirmEsc: async (lines) =>
      ask(cli.terminal, cli.out, {
        title: 'The ESC flash plan',
        detail: lines,
        needs: ['flight battery'],
      }),
    confirmUnmeasuredPack: async (reason) => attest(cli.terminal, cli.out, reason),
    ...(options.escImagePath !== undefined
      ? {
          chooseEscImage: async (action: PlanAction): Promise<EscJobImage | undefined> => {
            // The plan's own index WINS. A plan built from a real per-ESC sweep
            // carries `escIndex` on every ESC step; only a remembered detection
            // has one step and no index, and guessing there would flash the
            // tail's firmware onto the main.
            const explicit = stringOption(cli.args, 'esc');
            const fromPlan = action.escIndex;
            const index = fromPlan ?? (explicit === undefined ? undefined : Number(explicit));
            if (index === undefined || !Number.isInteger(index) || index < 0) {
              throw new Refusal(
                'this plan came from a remembered reading, so it names no motor output, and ' +
                  '--esc was not given.',
                'Run `heliup scan esc` so the plan carries a step per ESC, or say which with ' +
                  '--esc N. heliup will not guess which motor to flash.',
              );
            }
            const image = await loadEscImage(options.escImagePath!, index, cli.manifest);
            cli.out.line(
              `ESC ${index}: ${image.image.length} bytes from ${image.path}; version ` +
                `${image.version ?? 'unknown'} (${image.versionSource} — ` +
                'AM32 keeps its version in the settings page a flash never writes)',
            );
            return image;
          },
        }
      : {}),
    onRestoreReport: (report) => {
      restoreReport = { report };
    },
    // A restore onto newer firmware can end with settings rejected (every Goosky
    // factory config loses `gov_mode = MODE1` on 4.6). The runner applies the
    // verified rules, asks here about the rest, and re-enables arming only when
    // every one is settled — so a stock aircraft is flyable at the end of ONE run
    // instead of grounded behind a surface this binary did not have.
    migrationRules: parseMigrationRules(migrationsJson),
    settleRejection: async (request) => decideRejection(cli.terminal, cli.out, request),
    onRestoreCompleted: () => {
      restoreCompleted = true;
    },
    onLog: (message) => cli.out.line(`  ${message}`),
    onPhase: (phase) => {
      if (phase.kind === 'running') {
        const done = phase.results.size;
        cli.out.line(`  … ${done} of ${phase.job.plan.actions.length} step(s) resolved`);
      }
    },
  });

  const planned = options.plan(runner, aircraft);
  if (planned.kind !== 'planned') {
    throw new CommandError('heliup could not produce a plan for this aircraft');
  }
  const job = planned.job;

  // A BLOCKER REFUSES BEFORE STEP 1. Not a risk to weigh up — there is nothing
  // to write, or nothing to write it with, and running the earlier steps would
  // leave the aircraft half way onto a baseline.
  const blockers = runner.blockers(job.plan);
  if (blockers.length > 0) {
    cli.out.heading(options.heading(detect.aircraft.name, job.plan.targetBaselineId));
    cli.out.lines(renderPlan({ plan: job.plan, notes: job.notes }));
    for (const blocker of blockers) {
      cli.out.record({
        type: 'blocker',
        code: blocker.code,
        device: blocker.device,
        message: blocker.message,
      });
    }
    throw new Refusal(
      `heliup will not start a job it cannot finish. ${blockers
        .map((blocker) => blocker.message)
        .join(' ')}`,
      'Nothing was written. The whole job is refused rather than the blocked step, because a ' +
        'baseline is applied as a unit and half a baseline is neither state.',
    );
  }

  if (!planHasChanges(job.plan)) {
    cli.out.heading(options.heading(detect.aircraft.name, job.plan.targetBaselineId));
    cli.out.lines(renderPlan({ plan: job.plan, notes: job.notes }));
    cli.out.line();
    cli.out.line('Nothing to do — this aircraft already matches what the plan wants.');
    cli.out.line('heliup wrote nothing.');
    return EXIT.ok;
  }

  cli.out.heading(options.heading(detect.aircraft.name, job.plan.targetBaselineId));
  const ended = await runner.start(options.selection);

  if (ended.kind !== 'finished') {
    // The SAME planned phase comes back when the operator declines or when the
    // run was refused: nothing ran, so there is nothing to report.
    throw new Refusal(
      'the job did not start.',
      'Nothing was written. The reasons are above, in heliup’s own words.',
    );
  }

  cli.out.heading('Result');
  const input = { plan: ended.job.plan, report: ended.report, notes: ended.job.notes };
  cli.out.lines(renderJobReport(input));
  for (const record of jobReportRecords(input)) cli.out.record(record);

  // THE ARMING GATE, which outlives the job. `restoreDump` withholds every
  // `aux` line binding BOXARM while any restored line was rejected, so an
  // aircraft can finish a job looking healthy and be unable to arm.
  const restore = restoreReport?.report;
  if (restoreCompleted) {
    cli.out.line();
    cli.out.line(
      'Arming re-enabled: every rejected setting was settled and saved. Check the governor and ' +
        'the arm switch on the bench, props off, before flying.',
    );
    cli.out.record({ type: 'arming-gate', aircraftId: detect.aircraft.id, canArm: true });
  } else if (restore !== undefined && restore.heldBack.length > 0) {
    cli.out.heading('This aircraft CANNOT ARM');
    cli.out.lines(renderArmingGate(restore));
    cli.out.record({
      type: 'arming-gate',
      aircraftId: detect.aircraft.id,
      rejected: restore.errors.length,
      heldBack: restore.heldBack.length,
      canArm: false,
    });
  }

  const outcome = jobExit(input);
  if (outcome.code === EXIT.partial) {
    cli.out.problem(
      'heliup wrote to at least one device and did not finish cleanly. Re-detect the aircraft ' +
        'before flying it; do not simply run this again.',
    );
  }
  if (outcome.code === EXIT.error && !outcome.touchedHardware) {
    cli.out.problem(
      'The job failed with every device provably untouched — heliup does not write to something ' +
        'it could not back up first. This is not exit 3, because heliup did not decline: it ' +
        'tried and could not.',
    );
  }
  return outcome.code;
}
