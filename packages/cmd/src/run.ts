// SPDX-License-Identifier: GPL-3.0-only

/**
 * The binary's one entry point, as a function that returns an exit code rather
 * than one that calls `process.exit`.
 *
 * That shape is what makes the whole command surface testable: every test in
 * this package drives `run()` with a `MockFcDevice` on the far end of a
 * `MockSerialTransport` and a temporary home directory, and asserts on the
 * exit code and the two streams. A CLI that could only be tested by spawning
 * itself would be a CLI whose refusals — the part worth having — nobody
 * checked.
 *
 * ## The lock wraps the whole command, not the save
 *
 * `Registry` loads the whole document and saves the whole document, so the span
 * that has to be serialised is load-to-save and not the write. A command that
 * mutates the registry therefore runs entirely inside `withHomeLock`, including
 * the minutes it may spend talking to hardware; a second invocation refuses
 * with exit 3 rather than waiting or racing. See `@heliup/node`'s lock for why
 * that trade is the right way round.
 */

import { HomeLockedError, withHomeLock } from '@heliup/node';
import { flag, parseCommandLine, requireKnownOptions, type ParsedArgs } from './args.js';
import { buildCliAsync, type CliDeps } from './context.js';
import { commandBaselines, commandFleet } from './commands/fleet.js';
import { commandDetect } from './commands/detect.js';
import { commandDoctor } from './commands/doctor.js';
import { commandEsc } from './commands/esc.js';
import { commandPin } from './commands/pin.js';
import { commandPlan } from './commands/plan.js';
import { commandPorts } from './commands/ports.js';
import { commandRadio } from './commands/radio.js';
import { commandLibrary } from './commands/library.js';
import { commandRecover } from './commands/recover.js';
import { commandRollback } from './commands/rollback.js';
import { commandRun } from './commands/run.js';
import { commandRx } from './commands/rx.js';
import { commandScan } from './commands/scan.js';
import { commandShow } from './commands/show.js';
import { commandSnapshot } from './commands/snapshot.js';
import { commandSwash } from './commands/swash.js';
import { commandTx } from './commands/tx.js';
import { CommandError, EXIT, PartialWrite, Refusal, exitCodeFor, type ExitCode } from './exit.js';
import { COMMANDS, commandHelp, helpText, specFor } from './help.js';
import { Output, type Sinks, type Verbosity } from './output.js';
import type { Cli } from './context.js';

export const VERSION = '0.1.0';

const RUNNERS: Readonly<Record<string, (cli: Cli) => Promise<number>>> = {
  detect: commandDetect,
  show: commandShow,
  fleet: commandFleet,
  baselines: commandBaselines,
  pin: commandPin,
  plan: commandPlan,
  run: commandRun,
  rollback: commandRollback,
  recover: commandRecover,
  esc: commandEsc,
  transmitter: commandRadio,
  radio: commandRadio,
  rx: commandRx,
  rf: commandTx,
  tx: commandTx,
  snapshot: commandSnapshot,
  swash: commandSwash,
  library: commandLibrary,
  scan: commandScan,
  ports: commandPorts,
  doctor: commandDoctor,
};

export interface RunOptions {
  readonly argv: readonly string[];
  readonly sinks: Sinks;
  readonly deps?: CliDeps;
}

export async function run(options: RunOptions): Promise<ExitCode> {
  // Parsed before the Output exists, because --json decides which stream the
  // human text goes to and an argument error has to land somewhere sensible
  // either way. A parse failure is reported on stderr in both modes.
  let args: ParsedArgs;
  try {
    args = parseCommandLine(options.argv);
  } catch (error) {
    options.sinks.err(`${error instanceof Error ? error.message : String(error)}\n`);
    options.sinks.err('Run `heliup --help` for the command surface.\n');
    return EXIT.error;
  }

  const json = flag(args, 'json');
  const verbose = flag(args, 'verbose');
  const quiet = flag(args, 'quiet');
  if (verbose && quiet) {
    const errOut = new Output(options.sinks, json);
    report(errOut, new CommandError('--verbose and --quiet cannot be used together'));
    return EXIT.error;
  }
  const verbosity: Verbosity = verbose ? 'verbose' : quiet ? 'quiet' : 'normal';
  const out = new Output(options.sinks, json, verbosity);

  if (flag(args, 'version')) {
    out.line(VERSION);
    out.record({ type: 'version', version: VERSION });
    return EXIT.ok;
  }

  const spec = args.command === undefined ? undefined : specFor(args.command);
  if (args.command === undefined || flag(args, 'help')) {
    out.lines(spec === undefined ? helpText(VERSION) : commandHelp(spec));
    // No command at all is NOT an error: somebody typed `heliup` to find out
    // what it does, and telling them is the answer, not a usage failure.
    return EXIT.ok;
  }
  if (spec === undefined) {
    out.problem(
      `heliup has no command "${args.command}". It has ` +
        `${COMMANDS.map((command) => command.name).join(', ')}.`,
    );
    return EXIT.error;
  }

  try {
    requireKnownOptions(args, spec.name, spec.options);
    const cli = await buildCliAsync(args, out, options.deps ?? {});
    const runner = RUNNERS[spec.name]!;
    const code = spec.writes ? await underLock(cli, spec.name, runner) : await runner(cli);
    return code as ExitCode;
  } catch (error) {
    report(out, error);
    return exitCodeFor(error);
  }
}

/**
 * Hold the home's lock for the whole command, and translate losing it into
 * heliup's own vocabulary.
 *
 * `HomeLockedError` IS a refusal — the lock is taken before anything is read or
 * written, so a command that could not take it did nothing at all — and it has
 * to arrive as one, or a busy home reports as `failed` and an operator goes
 * looking for damage there is none of. That is the same misreading exit 3
 * exists to prevent, one layer down.
 */
async function underLock(
  cli: Cli,
  command: string,
  runner: (cli: Cli) => Promise<number>,
): Promise<number> {
  try {
    return await withHomeLock(cli.home, () => runner(cli), { command });
  } catch (error) {
    if (error instanceof HomeLockedError) {
      throw new Refusal(
        error.message,
        'Every heliup command that touches the registry takes this lock for its whole run, ' +
          'because the registry is loaded and saved whole — two at once would lose an aircraft.',
      );
    }
    throw error;
  }
}

function report(out: Output, error: unknown): void {
  if (error instanceof Refusal) {
    // The distinction exit 3 exists to preserve, said in words as well as in
    // the code: an operator who reads "failed" where heliup means "declined,
    // and your hardware is untouched" reads the safe answer as the dangerous
    // one.
    out.problem(`heliup declined: ${error.message}`);
    if (error.remedy !== undefined) out.problem(error.remedy);
    out.problem('Nothing was written.');
    out.record({
      type: 'refusal',
      message: error.message,
      remedy: error.remedy ?? null,
      wrote: false,
    });
    return;
  }
  if (error instanceof PartialWrite) {
    // The other half of the distinction, and the reason exit 4 exists. An
    // operator who reads "nothing was written" over a half-flashed ESC puts the
    // aircraft back together and flies it, so heliup never says it here — and
    // `wrote: true` in the record is deliberately the OPPOSITE claim from a
    // refusal's `wrote: false` rather than a `null`: something did happen.
    out.problem(`heliup wrote something and stopped: ${error.message}`);
    if (error.remedy !== undefined) out.problem(error.remedy);
    out.problem('SOMETHING WAS WRITTEN. Re-detect before flying.');
    out.record({
      type: 'partial-write',
      message: error.message,
      remedy: error.remedy ?? null,
      wrote: true,
    });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  out.problem(`heliup failed: ${message}`);
  if (!(error instanceof CommandError) && error instanceof Error && error.stack !== undefined) {
    // Anything that is not one of heliup's own errors is a bug or a host
    // problem, and the stack is the only useful thing heliup can offer.
    out.problem(error.stack);
  }
  out.record({ type: 'error', message, wrote: null });
}
