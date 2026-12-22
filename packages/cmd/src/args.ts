// SPDX-License-Identifier: GPL-3.0-only

/**
 * Argument parsing, on node's own `parseArgs` and nothing else.
 *
 * No commander, no yargs, no chalk, no inquirer. A tool whose pitch is "one
 * fewer thing to install" does not get to arrive with a dependency tree, and
 * every one of those packages exists to do something this surface deliberately
 * does not: subcommand plugins, coloured output on a bench laptop in daylight,
 * and — the one that matters — interactive prompting. heliup's questions are
 * asked through flow CALLBACKS so that a browser can answer them with a
 * `<dialog>` and a terminal can answer them with a TTY read; a prompt library
 * would put a second, quieter place for a question to live.
 *
 * ## Options are checked per command
 *
 * `parseArgs` in strict mode rejects an option nobody declared, but it cannot
 * know that `--all-fields` means nothing to `fleet`. An accepted-and-ignored
 * flag is a lie about what heliup is doing, and the day it matters is the day
 * somebody writes `heliup plan --json --detailed-exitcode` against a command
 * that quietly dropped one of them. So each command declares what it takes and
 * anything else is an error.
 */

import { parseArgs } from 'node:util';
import { CommandError } from './exit.js';

/** Options every command takes. */
const GLOBAL_OPTIONS = ['home', 'json', 'verbose', 'quiet', 'help', 'version'] as const;

/** Options for commands that open a serial link. */
export const LINK_OPTIONS = ['port', 'baud'] as const;

const OPTION_CONFIG = {
  port: { type: 'string' },
  baud: { type: 'string' },
  home: { type: 'string' },
  json: { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  quiet: { type: 'boolean', short: 'q' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  'all-fields': { type: 'boolean' },
  'detailed-exitcode': { type: 'boolean' },
  aircraft: { type: 'string' },
  /** Which registered transmitter (preferred). */
  transmitter: { type: 'string' },
  /** Compatibility alias for `--transmitter`. */
  radio: { type: 'string' },
  clear: { type: 'boolean' },
  device: { type: 'string' },
  fetch: { type: 'boolean' },
  out: { type: 'string' },
  /**
   * Which steps of the plan a run is scoped to, by action id (`esc-1,fc`).
   *
   * The terminal's tick boxes. `subsetPlan` resolves it to the selection PLUS
   * its dependency closure, and what the closure had to add is shown and agreed
   * to before anything runs. `--only` with nothing in it is a REFUSAL, never a
   * widening: the difference between the two readings of an empty tick-box is a
   * mass erase.
   */
  only: { type: 'string' },
  /** Which motor output an ESC operation is for. Never defaulted. */
  esc: { type: 'string' },
  /** The AM32 firmware file. heliup vendors none, so this is always the operator's. */
  image: { type: 'string' },
  /** The AM32 firmware file a JOB's ESC step should write. */
  'esc-image': { type: 'string' },
  /** Restore only an ESC's settings page, not its firmware — a different operation. */
  settings: { type: 'boolean' },
  /** The receiver's regulatory domain: `lbt` or `fcc`. Required by `rx update`; no default. */
  domain: { type: 'string' },
  /** `rx update`: write no binding UID, leaving the receiver's stored binding alone. */
  'keep-binding': { type: 'boolean' },
  /** Where the handset is mounted in USB storage mode. Rarely a card reader. */
  volume: { type: 'string' },
  /**
   * `library import` only: the device class as `component/targetKey`. Data
   * entry, not consent — it answers the classification question, and a class
   * the bytes positively contradict is refused exactly as a typed answer is.
   */
  class: { type: 'string' },
  /** sha256 prefix when pinning a device slot to a library artifact. */
  library: { type: 'string' },
  /** Note for an operator action (e.g. why a pin was created). */
  note: { type: 'string' },
} as const;

export type OptionName = keyof typeof OPTION_CONFIG;

export interface ParsedArgs {
  /** The command word, or undefined when there was none. */
  readonly command: string | undefined;
  /** Everything after it — a subcommand and its arguments. */
  readonly rest: readonly string[];
  readonly options: Readonly<Partial<Record<OptionName, string | boolean>>>;
}

export function parseCommandLine(argv: readonly string[]): ParsedArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: OPTION_CONFIG,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
  const [command, ...rest] = parsed.positionals;
  return {
    command,
    rest,
    options: parsed.values as Readonly<Partial<Record<OptionName, string | boolean>>>,
  };
}

/** Reject an option this command does not take, rather than ignoring it. */
export function requireKnownOptions(
  args: ParsedArgs,
  command: string,
  allowed: readonly string[],
): void {
  const permitted = new Set<string>([...GLOBAL_OPTIONS, ...allowed]);
  const strays = Object.keys(args.options).filter((name) => !permitted.has(name));
  if (strays.length > 0) {
    throw new CommandError(
      `heliup ${command} does not take ${strays.map((name) => `--${name}`).join(', ')}. ` +
        `It takes ${[...permitted].map((name) => `--${name}`).join(', ')}.`,
    );
  }
}

export function stringOption(args: ParsedArgs, name: OptionName): string | undefined {
  const value = args.options[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Resolve `--transmitter` (preferred) or `--radio` (compatibility alias).
 * Refuses when both are passed with conflicting values.
 */
export function transmitterOption(args: ParsedArgs): string | undefined {
  const transmitter = stringOption(args, 'transmitter');
  const radio = stringOption(args, 'radio');
  if (transmitter !== undefined && radio !== undefined && transmitter !== radio) {
    throw new CommandError(
      `--transmitter "${transmitter}" and --radio "${radio}" name different transmitters. Pass only one.`,
    );
  }
  return transmitter ?? radio;
}

export function flag(args: ParsedArgs, name: OptionName): boolean {
  return args.options[name] === true;
}

export function baudRate(args: ParsedArgs): number | undefined {
  const raw = stringOption(args, 'baud');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new CommandError(`--baud must be a positive whole number, not "${raw}"`);
  }
  return value;
}
