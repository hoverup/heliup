// SPDX-License-Identifier: GPL-3.0-only

/**
 * What heliup's exit code means, and why two of them are not "error".
 *
 * Three are the conventions a script already knows: `0` worked, `1` broke, `2`
 * there are changes pending (borrowed from `terraform plan -detailed-exitcode`,
 * so `heliup plan --detailed-exitcode` can drive a cron job that only wakes
 * somebody when a fleet has drifted).
 *
 * **`3` is the one worth having.** heliup refuses things constantly and on
 * purpose: a pack below the cell floor, a snapshot whose baseline does not
 * match its versions, an ESC whose MCU signature needs an address shift heliup
 * has not implemented, a bind phrase it cannot verify. Every one of those
 * refusals happens BEFORE anything is written, and reporting them as `1`
 * flattens "heliup declined, your hardware is untouched" into "something went
 * wrong", which is exactly the misreading `docs/m2-hardware-validation.md`
 * records from the browser: a cancelled WebUSB chooser printed as `failed`
 * under "Backed up first", on a flight controller that was sitting safely in
 * its bootloader with nothing erased. An operator who cannot tell reads the
 * safe answer as the dangerous one.
 *
 * So `3` says exactly one thing: heliup stopped, and nothing was written.
 *
 * **`4` EXISTS TO KEEP `3` HONEST once the binary can write.** The moment a
 * command can put bytes on a device, "it didn't work" splits in two, and the
 * halves want opposite things from the operator:
 *
 *   - `3` — heliup declined. The hardware is exactly as it was. Read the
 *     reason, fix it, run again. There is nothing to inspect.
 *   - `4` — heliup started, wrote to at least one device, and did NOT finish
 *     cleanly. Something on the aircraft is in a state heliup did not choose.
 *     Re-detect before flying; do not simply run it again.
 *
 * Folding `4` into `3` would tell an operator with a half-flashed ESC that
 * nothing was written, which is the single most dangerous sentence this
 * program could print. Folding it into `1` would be no worse than any other
 * tool and no better — the whole reason `3` exists is that "error" is not a
 * useful thing to say about a helicopter.
 *
 * The rule for a caller: **throw {@link Refusal} only when nothing was
 * written, and once anything has been, the outcome can never be `3` again.**
 * That is why {@link PartialWrite} carries `wrote: true` rather than being a
 * flavour of `CommandError`.
 *
 * There is no code, and no flag, for "do it anyway". Every refusal heliup has
 * is individually argued; a switch that turned them all off would turn off the
 * ones nobody meant.
 */

export const EXIT = {
  ok: 0,
  error: 1,
  /** `plan --detailed-exitcode` only: the plan would change something. */
  changes: 2,
  /** heliup declined. Nothing was written — not to a device, not to the registry. */
  refused: 3,
  /**
   * heliup wrote to at least one device and did not finish cleanly. NOT a
   * refusal: something is in a state heliup did not choose. Re-detect.
   */
  partial: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * heliup declined to do the thing, before doing any part of it.
 *
 * Throw this ONLY when that is literally true. A failure halfway through is a
 * {@link CommandError}, because an operator who reads "refused" and believes
 * nothing happened will not go looking for what did.
 */
export class Refusal extends Error {
  constructor(
    message: string,
    /** What the operator can do about it, when there is something. */
    readonly remedy?: string,
  ) {
    super(message);
    this.name = 'Refusal';
  }
}

/** Something went wrong. Exit 1, and heliup makes no claim about what was written. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
  }
}

/**
 * heliup wrote to a device and the run did not finish cleanly. Exit 4.
 *
 * Thrown INSTEAD of a `Refusal` from the moment a write is attempted, never
 * alongside one. The distinction it protects is the reason exit 3 exists at
 * all: an operator who reads "nothing was written" over a half-flashed ESC
 * puts the aircraft back together and flies it.
 */
export class PartialWrite extends Error {
  constructor(
    message: string,
    /** What the operator should do next. Always "re-detect" in some form. */
    readonly remedy?: string,
  ) {
    super(message);
    this.name = 'PartialWrite';
  }
}

export function exitCodeFor(error: unknown): ExitCode {
  if (error instanceof Refusal) return EXIT.refused;
  if (error instanceof PartialWrite) return EXIT.partial;
  return EXIT.error;
}
