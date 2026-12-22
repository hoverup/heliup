// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHICH BOARD IS THIS, WHEN IT WILL NOT SAY — answered from its pin map.
 *
 * A Rotorflight release image is a unified target, and what makes it one
 * particular helicopter is a board configuration spliced in before flashing,
 * looked up by the `<manufacturerId>-<boardName>` pair `MSP_BOARD_INFO` reports.
 * Older factory builds report a manufacturer and NO board name (a Goosky
 * F4MINI on its Jun 2025 4.5.0 build answers `GOOSK` and nothing else — see
 * docs/first-run-older-goosky.md), so the pair names nothing and the lookup
 * has nothing to go on.
 *
 * What such a board DOES carry is its hardware definition, in its own
 * `diff all`: it was configured without custom defaults, so every `resource`
 * line differs from the generic default and is printed. A board config is,
 * at heart, the same `resource` lines. So the evidence for "this is a
 * GOOSKY_F4MINI" is that every pin the GOOSKY_F4MINI config assigns is assigned
 * the same way on this board — byte evidence, not a name.
 *
 * This module only SCORES. It decides nothing: a full match is what makes a
 * config eligible to be OFFERED, and the operator's confirmation is what
 * chooses it (flows `boardChoice.ts`). Pins are compared, nothing else — a
 * config's `set` lines are defaults the board's own settings legitimately
 * override, so disagreeing about them says nothing about which board it is.
 */

/** One `resource <FUNCTION> <index> <pin>` assignment, normalised. */
export interface ResourceAssignment {
  /** `MOTOR 1`, `SERIAL_TX 3` — the function and its index, upper-cased. */
  readonly slot: string;
  /** `C08` → `C8`: Rotorflight prints a zero-padded pin, a hand-written config may not. */
  readonly pin: string;
}

const RESOURCE_LINE = /^\s*resource\s+(\S+)\s+(\d+)\s+(\S+)\s*$/i;

/** Every `resource` assignment in a dump or config, keyed by slot. */
export function parseResourceAssignments(text: string): ReadonlyMap<string, string> {
  const assignments = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = RESOURCE_LINE.exec(line);
    if (match === null) continue;
    const slot = `${match[1]!.toUpperCase()} ${Number(match[2])}`;
    assignments.set(slot, normalisePin(match[3]!));
  }
  return assignments;
}

function normalisePin(pin: string): string {
  const upper = pin.toUpperCase();
  if (upper === 'NONE') return upper;
  const match = /^([A-Z])0*(\d+)$/.exec(upper);
  return match === null ? upper : `${match[1]}${match[2]}`;
}

/**
 * The MCU a config or dump was written for, off its version header —
 * `# Rotorflight / STM32F405 (S405) 4.5.1 …` → `STM32F405`.
 */
export function headerMcuTarget(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = /^#\s*Rotorflight\s*\/\s*(\S+)/i.exec(line);
    if (match !== null) return match[1]!.toUpperCase();
  }
  return undefined;
}

export interface BoardConfigScore {
  /** `resource` lines the config assigns. */
  readonly total: number;
  /** Of those, assigned to the SAME pin on the board. */
  readonly matched: number;
  /** Config slots the board assigns to a different pin, or not at all. */
  readonly differ: readonly string[];
  /** Board slots the config does not mention — extra hardware turned on, not a contradiction. */
  readonly extra: readonly string[];
  /**
   * True only when the config assigns at least one pin and EVERY one agrees.
   * A config that claims a pin this board does not use the same way is a
   * different board, however many others match.
   */
  readonly full: boolean;
}

/** How well a board config's pin map agrees with a board's own `diff all`. */
export function scoreBoardConfig(dump: string, config: string): BoardConfigScore {
  const board = parseResourceAssignments(dump);
  const wanted = parseResourceAssignments(config);
  const differ: string[] = [];
  let matched = 0;
  for (const [slot, pin] of wanted) {
    if (board.get(slot) === pin) matched++;
    else differ.push(slot);
  }
  const extra = [...board.keys()].filter((slot) => !wanted.has(slot));
  return {
    total: wanted.size,
    matched,
    differ,
    extra,
    full: wanted.size > 0 && differ.length === 0,
  };
}
