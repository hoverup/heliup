// SPDX-License-Identifier: GPL-3.0-only

/**
 * ASKING THE OPERATOR, on a terminal.
 *
 * The browser answers heliup's questions with `<dialog>`; this answers them
 * with a read from the tty. Both are hosts of the same flow callbacks, and
 * neither decides anything — `runJob` decides what is asked, and `ui-flows.md`
 * §6 decides that there are four of them.
 *
 * ## NO TTY MEANS NO, ALWAYS
 *
 * This is where a command line is most likely to become dangerous, so it is
 * worth stating exactly:
 *
 *   - `<dialog>` dismissal resolves to the SAFE answer (`onDismiss`), because a
 *     browser can switch dialogs off after a couple and then return false with
 *     nothing shown. A terminal has the same failure with a different cause:
 *     stdin is a pipe, a cron job, a CI runner, `< /dev/null`.
 *   - A `read()` on a closed stdin returns EOF INSTANTLY. Treated as anything
 *     but no, `heliup run < /dev/null` would mass erase a flight controller
 *     with nobody present, having asked four questions and heard four EOFs in
 *     about a millisecond.
 *   - There is no `--yes`. A flag that answers all four in advance is a flag
 *     that answers the one the operator would have said no to, and the four are
 *     four different sets of facts precisely so that cannot happen.
 *
 * So: not a tty ⇒ {@link NoTtyRefusal}, which is an ordinary {@link Refusal}
 * and therefore exit 3, and therefore a promise that nothing was written. It is
 * raised BEFORE the flow starts wherever a command can tell in advance
 * ({@link requireInteractive}), so a scripted invocation refuses with the
 * hardware untouched rather than half way into a job.
 *
 * ## The confirming word is not "y"
 *
 * For a plan step that writes, the answer is typed in full. `y` is muscle
 * memory; `yes` is a sentence. This is the same reasoning as the dialog's rule
 * that a `writes` action is never the focused control — the cheap answer must
 * not be the destructive one.
 */

import { createInterface } from 'node:readline/promises';
import type { BoardChoiceRequest, RejectionDecision, RejectionRequest } from '@heliup/flows';
import { wrap } from './render/text.js';
import { Refusal } from './exit.js';
import type { Output } from './output.js';

/** stdin/stdout as this process actually has them; injected so tests need no pty. */
export interface Terminal {
  readonly interactive: boolean;
  /** One line from the operator, or undefined at end of input. */
  question(prompt: string): Promise<string | undefined>;
  /**
   * One keypress, without Enter, for a live control like `heliup swash`.
   * Absent on a terminal that cannot do raw mode; undefined at end of input.
   */
  readKey?(): Promise<string | undefined>;
}

export class NoTtyRefusal extends Refusal {
  constructor(what: string) {
    super(
      `${what} needs an answer from a person, and this heliup is not attached to a terminal.`,
      'Run it in an interactive shell. There is no flag that answers for you — heliup asks up ' +
        'to four separate questions about a write and they are four different sets of facts, so ' +
        'one switch saying yes to all of them would be saying yes to the one you would have ' +
        'refused.',
    );
    this.name = 'NoTtyRefusal';
  }
}

/**
 * The real terminal.
 *
 * `interactive` requires BOTH streams: an answer heliup cannot read is as bad
 * as a question the operator cannot see, and a run whose prompts vanish into a
 * pipe is a run nobody consented to.
 */
export function processTerminal(): Terminal {
  const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true;
  return {
    interactive,
    async question(prompt: string): Promise<string | undefined> {
      if (!interactive) return undefined;
      // Prompts go to stderr, like every other piece of human text under
      // `--json`: a question interleaved into an NDJSON stream would corrupt it.
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
    async readKey(): Promise<string | undefined> {
      if (!interactive) return undefined;
      const stdin = process.stdin;
      return new Promise<string | undefined>((resolve) => {
        stdin.setRawMode(true);
        stdin.resume();
        const done = (value: string | undefined): void => {
          stdin.off('data', onData);
          stdin.off('end', onEnd);
          // Raw mode is restored after EVERY key, so a crash between keys
          // never leaves the operator's shell unable to echo.
          stdin.setRawMode(false);
          stdin.pause();
          resolve(value);
        };
        const onData = (chunk: Buffer): void => done(chunk.toString('utf8'));
        const onEnd = (): void => done(undefined);
        stdin.on('data', onData);
        stdin.on('end', onEnd);
      });
    },
  };
}

/** Refuse now, with nothing written, rather than at the first question. */
export function requireInteractive(terminal: Terminal, what: string): void {
  if (!terminal.interactive) throw new NoTtyRefusal(what);
}

export interface AskOptions {
  /** The lines that are the FACTS. Printed whole; never summarised. */
  readonly detail: readonly string[];
  /** What the operator is agreeing to, in their words. */
  readonly title: string;
  /** Physical costs — a reboot, a pack, a replug. */
  readonly needs?: readonly string[];
  /**
   * The word that means yes. `yes` for anything that writes, `y` for a question
   * whose worst outcome is a wasted minute.
   */
  readonly word?: 'yes' | 'y';
}

/**
 * Put a question in front of a person and take an explicit answer.
 *
 * Every route out that is not the confirming word is NO: end of input, an empty
 * line, `n`, a typo. There is no "did you mean yes" and no retry loop — a
 * retried question is a question that eventually gets the answer the program
 * wanted.
 */
export async function ask(
  terminal: Terminal,
  out: Output,
  options: AskOptions,
): Promise<boolean> {
  const word = options.word ?? 'yes';
  out.line();
  out.line(options.title);
  out.line('─'.repeat(Math.min(options.title.length, 72)));
  for (const line of options.detail) out.line(line);
  if (options.needs !== undefined && options.needs.length > 0) {
    out.line();
    out.line(`NEEDS: ${options.needs.join(' · ').toUpperCase()}`);
  }
  if (!terminal.interactive) {
    // Not a throw: a caller mid-run has already written things, and turning
    // that into a refusal would be the one lie exit 3 exists to prevent. The
    // caller sees a no and stops.
    out.line(`Not a terminal, so heliup cannot ask. Taking that as no.`);
    return false;
  }
  const answer = await terminal.question(
    `Type "${word}" to go ahead, anything else to stop: `,
  );
  const agreed = answer?.trim().toLowerCase() === word;
  out.line(agreed ? 'Agreed.' : 'Stopped — heliup will write nothing for this question.');
  return agreed;
}

/**
 * The unmeasured-pack ATTESTATION, which is not a confirmation.
 *
 * The one question where the operator takes on a check heliup could not make:
 * the FC did not answer with a pack reading, so the only evidence there is a
 * charged battery on the aircraft is a person saying so. The dialog gates this
 * behind a tick rather than a button for exactly that reason, and the terminal
 * form is a different word — the operator is asserting a fact, not agreeing to
 * a plan, and they should have to notice the difference.
 */
export async function attest(
  terminal: Terminal,
  out: Output,
  reason: string,
): Promise<boolean> {
  out.line();
  out.line('heliup could not measure the flight pack');
  out.line('─'.repeat(46));
  out.line(reason);
  out.line('heliup has no reading here, so this is your check and not heliup’s.');
  if (!terminal.interactive) {
    out.line('Not a terminal, so heliup cannot ask. Taking that as no.');
    return false;
  }
  const answer = await terminal.question(
    'Type "i have checked the pack" if a charged flight battery is connected: ',
  );
  const agreed = answer?.trim().toLowerCase() === 'i have checked the pack';
  out.line(agreed ? 'Recorded as your attestation.' : 'Stopped — no pack was attested to.');
  return agreed;
}

/**
 * Name the board for an FC that did not name itself — "ask, then splice".
 *
 * The answer is the board's config key typed IN FULL. Not a number, not `y`:
 * this picks which pin map goes on the helicopter, and a menu index is the
 * muscle memory `yes` in full exists to defeat. Only an offered key is
 * accepted (the runner re-checks); anything else is no.
 */
export async function chooseBoard(
  terminal: Terminal,
  out: Output,
  request: BoardChoiceRequest,
): Promise<string | undefined> {
  out.line();
  out.line('Which board is this?');
  out.line('─'.repeat(20));
  out.line(
    `This flight controller does not name its board (it reports ${
      request.manufacturerId !== undefined ? `maker ${request.manufacturerId} and ` : ''
    }no board name),`,
  );
  out.line('so heliup cannot look up which board configuration the firmware image needs.');
  out.line('It compared every configuration it pins against the board\'s own pin map,');
  out.line(`read from snapshot ${request.evidence.snapshotId} (${request.evidence.takenAt}).`);
  out.line();
  out.line('Every pin agrees:');
  for (const candidate of request.offered) {
    out.line(
      `  ${candidate.key}  ${candidate.score.matched} of ${candidate.score.total} pins` +
        (candidate.score.extra.length > 0
          ? ` · this board also uses ${candidate.score.extra.join(', ')}`
          : ''),
    );
  }
  if (request.ruledOut.length > 0) {
    out.line();
    out.line('Ruled out:');
    for (const candidate of request.ruledOut) out.line(`  ${candidate.key}  ${candidate.reason ?? ''}`);
  }
  out.line();
  out.line('The configuration you name is written into the image, and the board then');
  out.line('reports that name. Your settings are restored on top of it as usual.');
  if (!terminal.interactive) {
    out.line('Not a terminal, so heliup cannot ask. Taking that as no.');
    return undefined;
  }
  // One full match is the common case — a stock board of a model heliup knows —
  // and there the question is a yes about a NAMED board, the same word the
  // plan's confirmation takes. With several full matches the operator must say
  // which, in full, because `yes` would not say which one they meant.
  const only = request.offered.length === 1 ? request.offered[0] : undefined;
  const answer = (
    await terminal.question(
      only !== undefined
        ? `Is this board ${only.key}? Type "yes" to use it, anything else to stop: `
        : 'Type the board configuration name to use it, anything else to stop: ',
    )
  )?.trim();
  const chosen =
    only !== undefined
      ? answer?.toLowerCase() === 'yes'
        ? only
        : undefined
      : request.offered.find((candidate) => candidate.key === answer);
  out.line(chosen !== undefined ? `Board confirmed: ${chosen.key}.` : 'Stopped — no board was confirmed.');
  return chosen?.key;
}

/**
 * One setting the new firmware rejected during a settings restore.
 *
 * The aircraft CANNOT ARM until every one of these is settled, and settling one
 * is a decision about how the helicopter flies, so it is asked per setting with
 * the rule's own evidence in front of the operator. Three answers and no more:
 *
 *  - `yes`     — use heliup's proposed replacement (only when a rule proposes one).
 *  - `default` — leave the setting at the new firmware's default.
 *  - anything else — no decision; the aircraft stays unable to arm, which is the
 *    safe answer. A pipe answers this, too.
 */
export async function decideRejection(
  terminal: Terminal,
  out: Output,
  request: RejectionRequest,
): Promise<RejectionDecision> {
  const { resolution } = request;
  const rule = resolution.rule;
  const title =
    `Setting ${request.index} of ${request.total} was rejected` +
    (request.toVersion !== undefined ? ` by Rotorflight ${request.toVersion}` : '');
  out.line();
  out.line(title);
  out.line('─'.repeat(Math.min(title.length, 72)));
  out.line(`  restored  ${resolution.line}`);
  const response = resolution.response.trim().split(/\r?\n/).filter((line) => line !== '');
  for (const [index, line] of response.entries()) {
    out.line(`  ${index === 0 ? 'firmware' : '        '}  ${line}`);
  }
  const proposes = rule !== undefined && resolution.status === 'proposed';
  if (proposes) {
    out.line(
      resolution.replacement !== null
        ? `  heliup's rule proposes  ${resolution.replacement}`
        : `  heliup's rule proposes  dropping it (the setting no longer exists)`,
    );
    out.line('');
    for (const line of wrap(rule.rationale, 74)) out.line(`  ${line}`);
    if (rule.reviewHint !== undefined) {
      out.line('');
      for (const line of wrap(`Afterwards: ${rule.reviewHint}`, 74)) out.line(`  ${line}`);
    }
    out.line('');
    out.line('  The rule is not verified, so heliup asks rather than applying it.');
  } else {
    out.line('  heliup has no rule for this setting, so it has nothing to propose.');
  }
  if (!terminal.interactive) {
    out.line('Not a terminal, so heliup cannot ask. The aircraft stays unable to arm.');
    return undefined;
  }
  const answer = (
    await terminal.question(
      proposes
        ? 'Type "yes" to apply it, "default" to leave the firmware default, anything else to leave arming off: '
        : 'Type "default" to leave the firmware default, anything else to leave arming off: ',
    )
  )
    ?.trim()
    .toLowerCase();
  const decision: RejectionDecision =
    proposes && answer === 'yes' ? 'apply' : answer === 'default' ? 'default' : undefined;
  out.line(
    decision === 'apply'
      ? 'Applying the proposed setting.'
      : decision === 'default'
        ? 'Leaving it at the firmware default.'
        : 'No decision — the aircraft stays unable to arm until this is settled.',
  );
  return decision;
}
