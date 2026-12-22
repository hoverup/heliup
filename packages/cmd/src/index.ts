// SPDX-License-Identifier: GPL-3.0-only

/**
 * heliup's COMMAND SURFACE — the read-only half of the product, on a terminal.
 *
 * Deliberately NOT called `@heliup/cli`. "CLI" already means the Rotorflight
 * flight-controller serial console throughout this codebase — `CliSession`,
 * `scanElrsViaCli`, "the CLI route" — in about forty places, and every one of
 * them is about a link to a board rather than a thing an operator types. A
 * package that took the name would make "the CLI reboots the FC" ambiguous in
 * exactly the sentence where it must not be.
 *
 * Nothing here decides anything about a helicopter. The flows are
 * `@heliup/flows`, the view models are `@heliup/core`, and the host
 * implementations are `@heliup/node`; this package parses arguments, prints,
 * and picks exit codes.
 */

export { run, VERSION, type RunOptions } from './run.js';
export {
  EXIT,
  CommandError,
  PartialWrite,
  Refusal,
  exitCodeFor,
  type ExitCode,
} from './exit.js';
export {
  NoTtyRefusal,
  ask,
  attest,
  processTerminal,
  requireInteractive,
  type AskOptions,
  type Terminal,
} from './tty.js';
export { loadEscImage, type LoadedEscImage } from './escImage.js';
export { parseSelection } from './commands/run.js';
export {
  jobExit,
  jobReportRecords,
  renderJobReport,
  type JobOutcome,
  type JobReportInput,
} from './render/job.js';
export { Output, nullable, type Sinks } from './output.js';
export { COMMANDS, commandHelp, helpText, specFor, type CommandSpec } from './help.js';
export {
  buildCli,
  describePort,
  resolveAircraft,
  resolvePortPath,
  resolveRadio,
  withLink,
  withSession,
  Cli,
  type CliDeps,
  type LinkHandle,
  type SessionHandle,
} from './context.js';
export { parseCommandLine, requireKnownOptions, type ParsedArgs } from './args.js';
export { renderTree, treeRecords, type TreeRenderOptions } from './render/tree.js';
export { planRecords, renderPlan, type PlanRenderInput } from './render/plan.js';
export {
  baselineRecords,
  fleetRecords,
  renderBaselines,
  renderFleet,
} from './render/fleet.js';
export {
  detectRecord,
  renderChanges,
  renderIntents,
  renderIdentity,
  renderRawReads,
} from './render/detect.js';
export { pairs, transition, wrap } from './render/text.js';
