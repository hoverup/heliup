// SPDX-License-Identifier: GPL-3.0-only

/**
 * The command table — one list, used to dispatch, to validate options, and to
 * print the help.
 *
 * One list rather than three, because a command that exists in the dispatcher
 * and not in the help is a feature nobody can find, and a command in the help
 * that the dispatcher does not have is a lie. This project's recurring bug is
 * two descriptions of one thing drifting apart; a command surface is a
 * particularly cheap place to prevent it.
 *
 * ## What this build does NOT have, and why the help says so
 *
 * **There is no `heliup apply`, and `run` is not a rename of it.** `plan` is a
 * NOUN — the plan detection already produced — because `planUpgrade` is a pure
 * function over readings heliup is already holding, so there is no gesture that
 * makes one. That is the same conclusion the app reached when it deleted its
 * own `Plan it` button: the card was already RENDERING the plan.
 *
 * **The flight-controller flash arrived 2026-08-07**, when the owner inverted
 * the old reason for its absence: the terminal became HOW the DfuSe rework
 * gets proved on hardware, so `@heliup/node` grew its `DfuTransport` (libusb)
 * and `heliup run` drives the same job runner the browser drives — board-config
 * splice included. On a host whose libusb cannot load, a plan carrying an `fc`
 * flash is still BLOCKED before step 1, with that sentence, and the whole job
 * is refused rather than the step: a baseline applies as a unit and half a
 * baseline is neither state.
 *
 * There is no `--force`, no `--yes` and no `--no-verify`, in any form. Every
 * refusal heliup has is argued individually; one switch that disabled them all
 * would disable the ones nobody meant. And stdin that is not a terminal answers
 * NO to every question rather than assuming yes.
 *
 * The help states each absence rather than staying quiet about it: a tool that
 * silently lacks the operation somebody came for sends them looking for a flag.
 */

import { LINK_OPTIONS } from './args.js';
import { wrap } from './render/text.js';

export interface CommandSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly usage: string;
  readonly blurb: string;
  /** Extra options beyond the global ones. */
  readonly options: readonly string[];
  /** True when the command mutates the registry and must hold the home's lock. */
  readonly writes: boolean;
  /** What this costs the hardware, when it costs anything. */
  readonly cost?: string;
}

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: 'detect',
    usage: 'heliup detect',
    blurb: 'Read the flight controller on a serial port and anchor it by STM32 uid.',
    options: [...LINK_OPTIONS],
    writes: true,
  },
  {
    name: 'show',
    usage: 'heliup show [--all-fields]',
    blurb: 'The aircraft as a device tree. --all-fields adds every decoded value with its bytes.',
    options: [...LINK_OPTIONS, 'all-fields'],
    writes: true,
  },
  {
    name: 'fleet',
    usage: 'heliup fleet',
    blurb: 'Every aircraft and radio heliup has met. Needs no cable.',
    options: [],
    writes: false,
  },
  {
    name: 'baselines',
    usage: 'heliup baselines',
    blurb: 'The known-good version sets heliup can manage a device against.',
    options: [],
    writes: false,
  },
  {
    name: 'pin',
    usage:
      'heliup pin <template-id> [--aircraft ID | --transmitter ID]  ·  heliup pin --device ID <version|--library HASH|--clear>',
    blurb:
      'Apply a template — an intended version is copied onto each device — or hold ONE device ' +
      'at a version or library build with --device. (--radio is a compatibility alias for --transmitter.)',
    options: ['aircraft', 'transmitter', 'radio', 'clear', 'device', 'library', 'note'],
    writes: true,
  },
  {
    name: 'plan',
    usage: 'heliup plan [--detailed-exitcode] [--fetch]',
    blurb:
      'THE plan — what heliup intends for this helicopter. A noun: detection produces it, this ' +
      'prints it. Writes nothing to any device.',
    options: [...LINK_OPTIONS, 'detailed-exitcode', 'fetch'],
    writes: true,
    cost: 'exit 2 with --detailed-exitcode when the plan would change something.',
  },
  {
    name: 'run',
    usage: 'heliup run [--only STEP,STEP] [--esc-image FILE] [--esc N]',
    blurb:
      'Run that plan — THE ONLY PLACE A MULTI-DEVICE WRITE STARTS. --only scopes it to named ' +
      'steps plus whatever they depend on, shown and agreed to first.',
    options: [...LINK_OPTIONS, 'only', 'esc-image', 'esc'],
    writes: true,
    cost:
      'writes to devices. Needs a terminal — there is no --yes, and piped input answers no. ' +
      'An fc flash mass erases the chip, splices the board config in, and restores settings ' +
      'from the pre-flash snapshot. Exit 4 means heliup wrote something and did not finish.',
  },
  {
    name: 'rollback',
    usage: 'heliup rollback <snapshot-id> [--only STEP,STEP]',
    blurb:
      'Put the helicopter back to what a snapshot recorded — firmware and settings, as a unit.',
    options: [...LINK_OPTIONS, 'only', 'esc-image', 'esc'],
    writes: true,
    cost:
      'writes to devices, exactly as run does. A snapshot whose baseline and versions disagree ' +
      'is refused with the reason, because the image it would resolve is not the one it names.',
  },
  {
    name: 'recover',
    usage: 'heliup recover [--aircraft ID] [--port PATH]',
    blurb:
      'Adopt a board that is ALREADY in its DFU bootloader — after a failed flash, or with ' +
      'BOOT0 held while plugging in — flash the pinned baseline image with the board config ' +
      'spliced in, and offer the newest stored snapshot back.',
    options: [...LINK_OPTIONS, 'aircraft'],
    writes: true,
    cost:
      'erases the whole chip and writes firmware. This board CANNOT be backed up first — it ' +
      'has no firmware to ask; what makes that survivable is the snapshot every ordinary ' +
      'flash captured before its first erase.',
  },
  {
    name: 'esc',
    usage:
      'heliup esc backups  ·  heliup esc update --esc N --image FILE  ·  ' +
      'heliup esc restore <backup-id> [--settings]',
    blurb:
      'One ESC, on its own: write a firmware file to it, or put back the byte-exact backup ' +
      'heliup took before the last write.',
    options: [...LINK_OPTIONS, 'esc', 'image', 'settings'],
    writes: true,
    cost:
      'writes to one ESC. The flight battery must be connected — heliup reads the pack at the ' +
      'moment it enters passthrough and refuses to START below the cell floor. A backup is ' +
      'taken first, always.',
  },
  {
    name: 'rx',
    usage: 'heliup rx update --domain lbt|fcc [--keep-binding]',
    blurb:
      'Flash the ExpressLRS receiver through the flight controller, to the version its intent ' +
      'names, from the pinned and hash-verified ExpressLRS release bundle.',
    options: [...LINK_OPTIONS, 'domain', 'keep-binding'],
    writes: true,
    cost:
      'writes the receiver. It CANNOT be backed up or read back — the ESP8285 ROM cannot read ' +
      'flash — and the binding phrase you type replaces the stored binding. It ends MSP on the ' +
      'link: afterwards you replug USB AND the flight battery.',
  },
  {
    name: 'rf',
    aliases: ['tx'],
    usage:
      'heliup rf update --domain lbt|fcc [--port PATH] [--transmitter ID] [--keep-binding]  ·  (alias: heliup tx scan|update)',
    blurb:
      'Flash the Internal RF Module (ExpressLRS) over EdgeTX USB VCP serial passthrough, ' +
      'resolving the target unambiguously and writing ESP32 flash segments. (Alias: tx; scan via `heliup scan rf` or `heliup tx scan`.)',
    options: [...LINK_OPTIONS, 'transmitter', 'radio', 'domain', 'keep-binding'],
    writes: true,
    cost:
      'enters EdgeTX CLI serial passthrough to the Internal RF Module. scan reads CRSF ' +
      'DEVICE_INFO and optionally records rf. update writes the configured firmware ' +
      'segments over the ESP ROM loader after confirmation; exit passthrough or reboot the transmitter afterwards.',
  },
  {
    name: 'transmitter',
    aliases: ['radio'],
    usage:
      'heliup transmitter read --volume DIR  ·  heliup transmitter sync --volume DIR  ·  (alias: heliup radio)',
    blurb:
      "The transmitter's card: what is on it, and syncing its Lua suite to the baseline THE TRANSMITTER " +
      'is pinned to. (Compatibility alias: radio.)',
    options: ['volume'],
    writes: true,
    cost:
      'read writes ONE file — heliup’s id file, on a card it has never seen, because a handset ' +
      'has no serial number. sync writes the suite, after backing up everything it replaces. ' +
      'The transmitter is read over USB storage mode, not by pulling its card.',
  },
  {
    name: 'snapshot',
    usage: 'heliup snapshot [list|capture|show ID|export ID [--out FILE]] [--aircraft ID]',
    blurb: "Back up the flight controller's settings, which have no upstream to refetch from.",
    options: [...LINK_OPTIONS, 'aircraft', 'out'],
    writes: true,
    cost:
      'capture reads through the Rotorflight CLI, and LEAVING THE CLI REBOOTS THE FLIGHT ' +
      'CONTROLLER. Nothing is written to the board; the link is gone afterwards.',
  },
  {
    name: 'library',
    usage: 'heliup library [list]  ·  heliup library import FILE [--class component/target]',
    blurb:
      'Every image heliup can write, in one classed index: the manifest’s pinned artifacts ' +
      '(a view), imported files (hashed, class detected from the image or asked), and promoted ' +
      'backups. import refuses a class the bytes contradict.',
    options: ['class'],
    writes: true,
    cost:
      'import writes only the registry and the object store on this machine — never a device. ' +
      'The class question is data entry, not consent: --class answers it and nothing else.',
  },
  {
    name: 'scan',
    usage: 'heliup scan esc  ·  heliup scan rx  ·  heliup scan rf [--transmitter ID]',
    blurb:
      'Read the ESCs, the ELRS Receiver, or the transmitter Internal RF Module. Writes to none.',
    options: [...LINK_OPTIONS, 'transmitter', 'radio'],
    writes: true,
    cost:
      'esc hands the link to the FC’s 4-way interface, which disables the motor outputs while ' +
      'it runs, and the flight battery must be connected for the ESCs to answer. rx ENDS MSP ' +
      'on the link — the firmware’s passthrough has no exit — so afterwards you must replug ' +
      'USB AND the flight battery, since the FC is powered from both. rf enters EdgeTX CLI ' +
      'serial passthrough to read the Internal RF Module.',
  },
  {
    name: 'swash',
    usage: 'heliup swash',
    blurb:
      'Set the servo centres with live keys so every arm sits at 90° — on a stock Goosky S2, ' +
      'that is swash levelling. Every servo is held at its centre while you adjust.',
    options: [...LINK_OPTIONS],
    writes: true,
    cost:
      'moves the servos (flight battery connected, aircraft disarmed — the firmware ignores the ' +
      'holds while armed). Centres are written only when you press s, read back, and a quit ' +
      'without saving puts the saved ones back. The holds are always released.',
  },
  {
    name: 'ports',
    usage: 'heliup ports',
    blurb: 'Every serial device this host can see, so --port has something to name.',
    options: [],
    writes: false,
  },
  {
    name: 'doctor',
    usage: 'heliup doctor [--json]',
    blurb:
      'Read-only preflight check of Node runtime, serial ports, DFU/USB readiness, manifest ' +
      'source/signature status, and registry home health.',
    options: [],
    writes: false,
  },
];

export function specFor(name: string): CommandSpec | undefined {
  return COMMANDS.find((command) => command.name === name || command.aliases?.includes(name));
}

export function helpText(version: string): string[] {
  const lines: string[] = [
    `heliup ${version} — a package manager for RC helicopters.`,
    '',
    'THIS BUILD CAN WRITE, through exactly one engine. `run` and `rollback` apply a plan;',
    '`esc` writes one ESC on its own; `radio sync` writes the Lua suite. Every one of them',
    'drives the same flows the web app drives — there is no second implementation of a',
    'flash here, which is the whole reason a terminal was allowed to have these at all.',
    '',
    'IT CAN FLASH A FLIGHT CONTROLLER, through libusb, where that module loads. Where it',
    'does not, a plan carrying an fc flash is refused BEFORE step 1 rather than at the',
    'bootloader with the board erased.',
    '',
    'Usage: heliup <command> [options]',
    '',
    'Commands',
  ];
  const width = Math.max(...COMMANDS.map((command) => command.name.length));
  const gutter = `  ${' '.repeat(width)}  `;
  for (const command of COMMANDS) {
    lines.push(...wrap(command.blurb, 78 - gutter.length).map((line, at) =>
      at === 0 ? `  ${command.name.padEnd(width)}  ${line}` : gutter + line,
    ));
    if (command.cost !== undefined) {
      lines.push(...wrap(`cost: ${command.cost}`, 78 - gutter.length).map((line) => gutter + line));
    }
  }
  lines.push(
    '',
    'Options',
    '  --port PATH          Which serial device. heliup uses the only one if there is',
    '                       exactly one, and refuses to guess when there are several.',
    '  --baud N             Link speed (default 115200).',
    '  --home DIR           Where heliup keeps its registry and artifact cache.',
    '                       Defaults to $HELIUP_HOME, then $XDG_STATE_HOME/heliup,',
    '                       then ~/.heliup.',
    '  --json               NDJSON on stdout, human text on stderr. A rendering',
    '                       choice and nothing else — it consents to nothing.',
    '  --verbose, -v        Include diagnostic details (raw MSP payloads, traces).',
    '  --quiet, -q          Suppress explanatory notes and progress chatter.',
    '                       Prompts, warnings, errors, and --json are kept.',
    '  --help, -h           This.',
    '  --version            Print the version.',
    '',
    'Exit codes',
    '  0  success (or, for plan --detailed-exitcode, no changes)',
    '  1  error',
    '  2  plan --detailed-exitcode: changes pending',
    '  3  heliup refused — NOTHING WAS WRITTEN',
    '  4  heliup wrote something and did NOT finish. Re-detect before flying; do not',
    '     simply run it again. This exists so 3 can go on meaning what it says.',
    '',
    'There is no --force, no --yes and no --no-verify. Every refusal heliup has is argued',
    'individually; one switch that disabled them all would disable the ones you did not',
    'mean. A write asks up to four separate questions because they are four different sets',
    'of facts — and if stdin is not a terminal, heliup answers all of them NO and refuses.',
  );
  return lines;
}

export function commandHelp(spec: CommandSpec): string[] {
  const lines = [spec.usage, '', ...[spec.blurb]];
  if (spec.cost !== undefined) lines.push('', `Cost: ${spec.cost}`);
  return lines;
}
