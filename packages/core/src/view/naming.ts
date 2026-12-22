// SPDX-License-Identifier: GPL-3.0-only

/**
 * What to call a helicopter heliup has never seen.
 *
 * It called them `Aircraft 040a01` — the last six characters of the STM32 UID,
 * which is a database key shown to a human. heliup knows more than that: the FC
 * reports a board name, and `GOOSKY_F4MINI` at least says whose helicopter this
 * is. A default that names the hardware is one an operator may never need to
 * change, and one they can recognise in a fleet list.
 *
 * A DEFAULT, never a rename. It is applied only when the aircraft is created,
 * so a name somebody typed is never overwritten by the next detection.
 */

import type { ComponentId } from '../devices.js';

/**
 * WHOSE VERSION NUMBER THIS IS, in the operator's noun.
 *
 * One table, in core, because it is read on every surface that prints a
 * component: the plan's steps, the baseline picker's list of what a baseline
 * pins, and a terminal's rendering of both. It lived in `app/src/ui/job.ts`
 * where the CLI could not reach it.
 *
 * It earns its place because the numbers are NOT comparable. Rotorflight has
 * two version lines — firmware on 4.x, the Configurator/suite generation on
 * 2.x — and a list showing `4.6.0` above `2.3.0` with no names is a list that
 * implies an ordering that does not exist. That mistake has shipped twice.
 */
export const COMPONENT_LABEL: Record<ComponentId, string> = {
  rotorflight: 'Rotorflight',
  'lua-suite': 'Lua suite',
  edgetx: 'EdgeTX',
  elrs: 'ExpressLRS',
  am32: 'AM32',
};

/**
 * Humanise a board identifier: `GOOSKY_F4MINI` → `Goosky F4MINI`.
 *
 * Underscores become spaces and all-alphabetic words are title-cased. Words
 * with digits are left exactly as they are — `F4MINI` is a model number, and
 * title-casing it to `F4mini` would be heliup prettifying a name the vendor
 * chose into one that matches nothing written on the board.
 */
export function humaniseBoardName(boardName: string): string {
  return boardName
    .split(/[_\s]+/)
    .filter((word) => word !== '')
    .map((word) =>
      /^[A-Za-z]+$/.test(word) ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word,
    )
    .join(' ');
}

/**
 * The name to give a newly-seen aircraft.
 *
 * Falls back to the UID suffix when the FC reports no board — that is still a
 * database key, but a unique one, and inventing a friendlier name for hardware
 * heliup cannot identify would be inventing information.
 */
export function defaultAircraftName(boardName: string | undefined, uid: string | undefined): string {
  const board = boardName === undefined ? '' : humaniseBoardName(boardName);
  if (board !== '') return board;
  return uid !== undefined ? `Aircraft ${uid.slice(-6)}` : 'Aircraft';
}
