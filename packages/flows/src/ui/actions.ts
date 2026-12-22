// SPDX-License-Identifier: GPL-3.0-only

/**
 * What a flow charges the operator physically — pure data, declared before a
 * step runs rather than discovered when it happens.
 *
 * `jobCostsFor` prices a `PlanAction` and a package that cannot see the DOM
 * still has to be able to say "this writes to hardware and costs a flight
 * battery".
 */

/**
 * What an action will cost the operator PHYSICALLY, declared before they
 * click rather than discovered when it happens.
 *
 * These are the real costs of this application and they were invisible: a
 * receiver scan ends the USB link permanently — the firmware's passthrough is
 * a byte pump with no exit — so it costs a walk to the aircraft and a replug,
 * and it looked exactly like the ESC scan, which costs nothing.
 */
export type ActionCost =
  | 'replug'
  | 'flight battery'
  | 'power cycle'
  | 'reboot'
  /**
   * The transmitter's storage, mounted. On a modern handset that is the
   * handset itself connected by USB in storage mode — not a card anybody has
   * to take out, which is what "SD card" told an operator to go and do. Named
   * with the display noun because a cost RENDERS (`Needs: transmitter
   * storage`), and the machine noun on screen is Transmitter, never "radio".
   */
  | 'transmitter storage';
