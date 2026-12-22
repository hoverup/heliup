// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHAT ONE LINE TYPED AT THE FLIGHT CONTROLLER'S CLI WILL DO.
 *
 * `CliSession` can send anything. That is correct — it is a transport onto the
 * firmware's own console and the vocabulary is the firmware's, not heliup's —
 * but a surface that lets an operator type into a live flight controller needs
 * to know, BEFORE it sends, which of three things is about to happen:
 *
 *  1. the FC prints something and the prompt comes back (free, reversible),
 *  2. the FC's configuration changes, or a motor turns,
 *  3. the CLI does not answer at all, because the board rebooted or handed the
 *     port to something else.
 *
 * Those want three different behaviours from a host: run it, ask first, and
 * do not wait for a prompt. Getting (3) wrong costs a five-second timeout and a
 * console that reports a working command as failed; getting (2) wrong costs an
 * aircraft.
 *
 * ## DEFAULT-DENY, and that is the whole design
 *
 * There is no complete list of Rotorflight CLI commands in this repository, and
 * inventing one from memory is exactly the mistake this codebase keeps paying
 * for (`MSP_BATTERY_STATE` was transcribed from the wrong project and every
 * field landed one slot out). So {@link classifyCliCommand} does not try to
 * know the command table. It knows a SMALL list of commands that cannot change
 * anything, and treats everything else as a write.
 *
 * That puts the cost of ignorance in the right place. An unrecognised read gets
 * a confirmation it did not need — mildly annoying, once per command. An
 * unrecognised write gets a confirmation it very much did need. The read list
 * is therefore deliberately tiny and holds only commands heliup already relies
 * on elsewhere (`diff all` is the snapshot path) or that take no configuration
 * argument at all.
 *
 * The same asymmetry decides `ending`. Saying "this will not answer" about a
 * command that does answer is the DANGEROUS direction — the host would abandon
 * a live link and send the operator to unplug a healthy aircraft — so only the
 * three heliup has actually watched on hardware are `link-ends`
 * (`docs/m2-hardware-validation.md` for `dfu`, `CliSession.exit`'s own contract
 * for `exit`, and CLAUDE.md's serial-passthrough bullet for the third).
 * Everything else that might reboot is `may-end`, which is a question rather
 * than a claim: send it, wait, and let the prompt's return be the answer. That
 * is not a new idea here — it is exactly how `commitSave` already decides
 * whether a `save` took, because a save that answers is a save that was
 * REFUSED.
 */

import { isArmingLine, isBatchLine } from './session.js';

/** Does this line change the aircraft, or merely read it? */
export type CliEffect =
  /** Prints something. Nothing on the aircraft changes. */
  | 'read'
  /** Changes the configuration, or drives a motor. */
  | 'writes'
  /** heliup will not send this at all. See {@link CliVerdict.because}. */
  | 'refused';

/** How the command finishes, from the point of view of something waiting. */
export type CliEnding =
  /** The FC answers and the prompt comes back. */
  | 'prompt'
  /** The CLI will never answer again: the board reboots, or the port is gone. */
  | 'link-ends'
  /**
   * It might do either, and only the FC knows. Send it, wait, and read the
   * outcome from whether the prompt returns — {@link CliSession.runMaybeRebooting}.
   */
  | 'may-end';

export interface CliVerdict {
  /** The line as it will be sent — trimmed, never rewritten. */
  readonly command: string;
  /** The first word, lowercased. Empty for a blank line. */
  readonly verb: string;
  readonly effect: CliEffect;
  readonly ending: CliEnding;
  /**
   * For `link-ends`: does the link come back on its own? False means the
   * operator has to unplug — and on an FC that means the flight battery too,
   * because the board is powered from both.
   */
  readonly recoverable: boolean;
  /** One sentence for the operator: what this does, or why heliup will not. */
  readonly because: string;
  /** What they must have to hand, or have done, first. */
  readonly needs: readonly string[];
}

export interface CliCommandContext {
  /**
   * heliup is holding this aircraft's arming mapping back — a restore that
   * withheld its `aux` lines until every rejected setting is settled.
   *
   * While that is true the console REFUSES to write an arming line. The gate
   * deliberately lives in the aircraft's own configuration rather than in
   * heliup's database, so that it survives closing the browser; a console that
   * could put the `aux` line back would be a way round it that leaves no trace
   * and no record that the settings were ever settled.
   */
  readonly armingWithheld?: boolean;
}

/**
 * Commands that only ever print.
 *
 * Everything here is either used by heliup itself against real hardware
 * (`diff all` is what a snapshot is) or takes no configuration argument in any
 * form. Adding to this list is the one edit to this file that can be dangerous:
 * a command that writes and is listed here runs with no confirmation at all.
 */
const PRINTS_ONLY = new Set(['diff', 'dump', 'get', 'help', 'status', 'tasks', 'version']);

/**
 * `set` prints unless there is an `=`.
 *
 * Betaflight-lineage `cliSet` branches on exactly that: no argument dumps every
 * setting, a bare name prints the ones that match, and only `name = value`
 * assigns. It is worth the special case because `set` is how an operator reads
 * a single value, which is the commonest thing anybody does at this prompt.
 */
function setIsARead(command: string): boolean {
  return !command.includes('=');
}

/**
 * The other half of that special case, and it is not cosmetic.
 *
 * Without it an assignment fell through to the default branch and was reported
 * as "heliup does not recognise `set`" — which is false, and worse than
 * useless: it teaches an operator that heliup's ignorance is the reason for the
 * confirmation, on the ONE command where heliup knows exactly what is about to
 * happen. What it does say is the thing an operator actually needs, which is
 * that a `set` is not persistent until it is saved.
 */
const SET_WRITES =
  'Assigns a setting in the running configuration. It takes effect immediately and is lost on reboot unless it is saved.';

/** The three heliup has watched not answer, on hardware. */
const LINK_ENDS: ReadonlyMap<string, { because: string; recoverable: boolean }> = new Map([
  [
    'exit',
    {
      because: 'Leaves the CLI by REBOOTING the flight controller. The link drops and the board re-enumerates on USB.',
      recoverable: true,
    },
  ],
  [
    'dfu',
    {
      because: 'Reboots into the DFU bootloader. The board re-enumerates as a USB DFU device and stops speaking serial entirely.',
      recoverable: true,
    },
  ],
  [
    'serialpassthrough',
    {
      because:
        'Bridges a UART to USB and never returns. The firmware\'s serialPassthrough is a while(1) byte pump with no exit command, so the FC cannot speak MSP or CLI again until it reboots.',
      recoverable: false,
    },
  ],
]);

/**
 * Commands that reboot on success and answer on failure — so heliup asks the
 * FC rather than claiming to know.
 *
 * `save` is the one this rule was learned from: it writes EEPROM and reboots,
 * UNLESS a CLI batch is active and something in it errored, in which case it
 * prints "PLEASE FIX ERRORS THEN 'SAVE'" and stays at the prompt having written
 * nothing. `reboot`, `bl` and `msc` are here because heliup has never watched
 * them on hardware and `may-end` is the classification that is right either
 * way.
 */
const MAY_END: ReadonlyMap<string, string> = new Map([
  [
    'save',
    'Writes the configuration to EEPROM and reboots. If the prompt comes back instead, the firmware REFUSED to save and nothing was written.',
  ],
  [
    'defaults',
    'Resets the configuration to the firmware defaults — every setting on this aircraft, at once. Bare, it also saves and reboots.',
  ],
  ['reboot', 'Restarts the flight controller.'],
  ['bl', 'Restarts into the bootloader.'],
  ['msc', 'Restarts as a USB mass-storage device.'],
]);

/**
 * Commands that move the aircraft rather than configure it.
 *
 * `motor <index> <value>` drives a motor output directly. On a helicopter that
 * is a main rotor or a tail rotor, and on a bench it is the one command here
 * that can injure somebody — so it carries what it needs rather than what it
 * costs.
 */
const MOVES_HARDWARE: ReadonlyMap<string, { because: string; needs: readonly string[] }> = new Map([
  [
    'motor',
    {
      because: 'With arguments this drives a motor output DIRECTLY — the rotor turns.',
      needs: ['blades off', 'nothing in the rotor disc', 'flight battery connected'],
    },
  ],
]);

function verdict(
  command: string,
  verb: string,
  parts: Partial<CliVerdict> & Pick<CliVerdict, 'effect' | 'ending' | 'because'>,
): CliVerdict {
  return {
    command,
    verb,
    recoverable: true,
    needs: [],
    ...parts,
  };
}

/**
 * Decide what a typed line will do, before sending it.
 *
 * Never rewrites the command: what comes back in `command` is what should go
 * on the wire, trimmed and nothing else. A console that silently corrected an
 * operator's line would be a shell, and this is a transport.
 */
export function classifyCliCommand(line: string, context: CliCommandContext = {}): CliVerdict {
  const command = line.trim();
  const verb = (/^\S+/.exec(command)?.[0] ?? '').toLowerCase();

  if (command === '') {
    return verdict('', '', {
      effect: 'read',
      ending: 'prompt',
      because: 'Nothing to send.',
    });
  }

  // A console takes ONE line. Multi-line input is how a dump gets pasted in,
  // and a dump carries `batch start` — see below. Refusing the paste whole is
  // the only answer that cannot be half-applied.
  if (/[\r\n]/.test(line)) {
    return verdict(command, verb, {
      effect: 'refused',
      ending: 'prompt',
      because:
        'The console sends one command at a time. Restoring a whole dump is a Backups job, which replays it line by line and reports what the firmware rejected.',
    });
  }

  // NEVER `batch`. Betaflight-lineage `save` writes NOTHING while a batch is
  // active and any command in it errored (`cli.c: prepareSave()`), so a batch
  // opened here could silently void a later save — and that is not
  // hypothetical, it wiped a real aircraft's configuration once already.
  // heliup does not replay these from a dump either; there is no path in the
  // application that opens one.
  if (isBatchLine(command)) {
    return verdict(command, verb, {
      effect: 'refused',
      ending: 'prompt',
      because:
        'heliup never opens a CLI batch. While one is active and any command in it has errored, a save writes nothing and prints "PLEASE FIX ERRORS THEN \'SAVE\'" — so a batch started here can silently void every change made after it.',
    });
  }

  // The arming gate lives in the aircraft's own configuration, and this is the
  // one door onto it that heliup would otherwise leave open.
  if (context.armingWithheld === true && isArmingLine(command)) {
    return verdict(command, verb, {
      effect: 'refused',
      ending: 'prompt',
      because:
        'heliup is holding this aircraft\'s arming mapping back until the rejected settings from its restore are settled. Re-enabling arming from here would leave no record that they ever were — finish the restore on the Resolve surface instead.',
    });
  }

  const ends = LINK_ENDS.get(verb);
  if (ends !== undefined) {
    return verdict(command, verb, {
      // Nothing on the aircraft CHANGES — but the link does, which is what the
      // host has to be told. A confirmation is still required: see
      // `cliCommandNeedsConfirmation`.
      effect: 'read',
      ending: 'link-ends',
      recoverable: ends.recoverable,
      because: ends.because,
      needs: ends.recoverable ? [] : ['a replug afterwards — USB and the flight battery both'],
    });
  }

  const mayEnd = MAY_END.get(verb);
  if (mayEnd !== undefined) {
    return verdict(command, verb, {
      effect: 'writes',
      ending: 'may-end',
      because: mayEnd,
    });
  }

  const moves = MOVES_HARDWARE.get(verb);
  if (moves !== undefined) {
    return verdict(command, verb, {
      effect: 'writes',
      ending: 'prompt',
      because: moves.because,
      needs: moves.needs,
    });
  }

  if (verb === 'set') {
    return setIsARead(command)
      ? verdict(command, verb, {
          effect: 'read',
          ending: 'prompt',
          because: 'Prints settings. A set only assigns when the line carries an equals sign.',
        })
      : verdict(command, verb, { effect: 'writes', ending: 'prompt', because: SET_WRITES });
  }

  if (PRINTS_ONLY.has(verb)) {
    return verdict(command, verb, {
      effect: 'read',
      ending: 'prompt',
      because: 'Prints, and changes nothing.',
    });
  }

  return verdict(command, verb, {
    effect: 'writes',
    ending: 'prompt',
    because:
      `heliup does not recognise "${verb}" as one of the commands it knows to be read-only, so it is treated as a write. ` +
      'Whatever it does to this aircraft, it will do.',
  });
}

/**
 * Must the operator be asked before this is sent?
 *
 * Anything that changes the aircraft, anything heliup does not recognise, and
 * anything that takes the link away. A plain read is free and goes straight
 * through — that is what makes the console usable, and what makes the
 * confirmation mean something when it does appear.
 */
export function cliCommandNeedsConfirmation(verdict: CliVerdict): boolean {
  return verdict.effect !== 'read' || verdict.ending !== 'prompt';
}

/**
 * The command names out of the FC's own `help`.
 *
 * heliup does not ship a Rotorflight command table and must not invent one, so
 * completion — which is a convenience and nothing more — takes its vocabulary
 * from the firmware that is actually on the cable. Betaflight-lineage `cliHelp`
 * prints one line per command, `name - description`, with any argument summary
 * on a following INDENTED line; so a command name is the first token of a line
 * that starts in column zero.
 *
 * Deliberately forgiving in one direction only: anything that does not look
 * like a command name is dropped, and an output this cannot parse yields an
 * empty list rather than a guess. Nothing here is ever SENT — a completion is
 * inserted into the input box for a human to read before they press Enter.
 */
export function parseCliHelp(output: string): readonly string[] {
  const names = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    if (raw === '' || /^\s/.test(raw)) continue;
    const first = /^([a-z][a-z0-9_]*)\b/.exec(raw);
    if (first?.[1] !== undefined) names.add(first[1]);
  }
  return [...names].sort();
}
