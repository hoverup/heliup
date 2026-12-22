// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup swash` — set the servo centres so every arm sits at 90°.
 *
 * On a stock Goosky S2 that IS swash levelling: the factory swash trims are
 * zero, so the swash is level when each servo arm is square to its servo and
 * the links are equal. heliup holds every servo at its centre, you pick one and
 * move its centre a µs at a time while you look at the arm, and save.
 *
 * `ServoCentreSession` (flows) owns the rules that make it safe to walk away
 * from, so this file supplies keys and words only: the holds are ALWAYS
 * released (on `q`, Ctrl-C, or an error), centres are saved ONLY on `s` and
 * read back, and a quit without saving puts the saved centres back. The servos
 * move only with the flight battery connected; the firmware ignores the holds
 * while armed and keeps them in RAM, so a power cycle clears anything left.
 */

import { MspClient } from '@heliup/core';
import { ServoCentreSession, SERVO_CENTRE_WINDOW_US, type ServoCentreState } from '@heliup/flows';
import type { Cli } from '../context.js';
import { withLink } from '../context.js';
import { CommandError, Refusal } from '../exit.js';
import { wrap } from '../render/text.js';
import { requireInteractive } from '../tty.js';
import { detectOnCable } from './detect.js';

const KEYS = [
  'Pick:  1 2 3 … the servo to move',
  'Move:  , .  centre −/+1 µs     < >  centre −/+10 µs',
  'Then:  s save centres     q quit (unsaved centres are put back)',
];

export function servoLine(state: ServoCentreState, selected: number): string {
  const unsaved = state.mids.some((mid, index) => mid !== state.savedMids[index]);
  const servos = state.mids
    .map((mid, index) => {
      const mark = index === selected ? '>' : ' ';
      const changed = mid !== state.savedMids[index] ? '*' : ' ';
      return `${mark}S${index + 1} ${mid}${changed}`;
    })
    .join('  ');
  return `${servos}   µs${unsaved ? '   (* unsaved)' : ''}`;
}

const STEP: Readonly<Record<string, number>> = { ',': -1, '.': 1, '<': -10, '>': 10 };

export async function commandSwash(cli: Cli): Promise<number> {
  requireInteractive(cli.terminal, 'heliup swash');
  const readKey = cli.terminal.readKey?.bind(cli.terminal);
  if (readKey === undefined) {
    throw new Refusal('this terminal cannot read single keys.', 'Nothing was changed.');
  }
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    cli.out.heading(`Servo centres on ${detect.aircraft.name}`);
    cli.out.lines(
      wrap(
        'Connect the flight battery (the servos need it), keep the aircraft DISARMED — the ' +
          'firmware ignores these holds while armed — and keep clear of the rotor. Every servo ' +
          'is held at its centre: move each one until its arm is at 90° to the servo body. ' +
          `A session moves a centre at most ${SERVO_CENTRE_WINDOW_US} µs; more than that means ` +
          'the arm is on the wrong spline tooth.',
        78,
      ),
    );
    cli.out.line();
    cli.out.lines(KEYS);
    cli.out.line();

    const client = new MspClient(link.transport, { timeoutMs: 1500 });
    await client.open();
    const session = await ServoCentreSession.begin(client, (message) => cli.out.line(`  ${message}`));
    let selected = 0;
    let saved = false;
    try {
      cli.out.line(servoLine(session.state, selected));
      for (;;) {
        const key = await readKey();
        if (key === undefined || key === 'q' || key === '\u0003' || key === '\u0004') break;
        const pick = Number(key);
        if (/^[1-9]$/.test(key) && pick <= session.count) {
          selected = pick - 1;
        } else if (key in STEP) {
          await session.nudge(selected, STEP[key]!);
        } else if (key === 's') {
          await session.save();
          saved = true;
        } else {
          continue; // an unknown key changes nothing and prints nothing
        }
        cli.out.line(servoLine(session.state, selected));
      }
    } catch (error) {
      throw new CommandError(
        `the servo session stopped: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      const { clean } = await session.release();
      cli.out.line(clean ? 'servos released.' : 'servos may still be held — power-cycle the FC.');
      client.detach();
    }
    const final = session.state.savedMids;
    cli.out.line(
      saved
        ? `centres saved: ${final.map((mid, i) => `S${i + 1} ${mid}`).join(', ')} µs. Take a ` +
            'snapshot (`heliup snapshot capture`) so heliup restores these.'
        : 'no centres were saved.',
    );
    cli.out.record({ type: 'servo-centres', aircraftId: detect.aircraft.id, saved, mids: [...final] });
    return 0;
  });
}
