// SPDX-License-Identifier: GPL-3.0-only

/**
 * What is happening to the USB link, as a state machine rather than as five
 * booleans scattered through the DOM wiring.
 *
 * heliup's link goes through states an ordinary serial app never sees. It is
 * handed to a DFU bootloader, to the ESC 4-way interface, and to a receiver
 * byte pump — and those three end differently:
 *
 *   - 4-way EXITS cleanly and MSP comes back on the same port.
 *   - DFU re-enumerates as a different USB device and comes back after the
 *     flash manifests.
 *   - Serial passthrough NEVER comes back. `serialPassthrough`
 *     (rotorflight-firmware `src/main/io/serial.c`) is a `while (1)` byte
 *     pump with no break and no escape sequence — the `+++` guard interval is
 *     a TODO comment upstream, not an implementation. Only a power cycle
 *     recovers it.
 *
 * The old code expressed that with `transport`, `lastDetect`, `restoreFailed`,
 * `userDisconnected` and `autoReconnecting`, which could contradict each
 * other. This cannot: one phase at a time, and the transitions say which
 * operations are legal.
 */

export type LinkPhase =
  /** No port held. */
  | 'disconnected'
  /** Opening a port and running detect. */
  | 'connecting'
  /** Port held, FC answering MSP, nothing in flight. */
  | 'connected'
  /** An operation owns the link; nothing else may touch it. */
  | 'busy'
  /** Link given away on purpose and expected back (4-way exit, reboot, DFU). */
  | 'handed-over'
  /** Link given away and NOT coming back without the operator. */
  | 'awaiting-replug'
  /** Something failed; the operator decides what next. */
  | 'error';

export interface LinkState {
  readonly phase: LinkPhase;
  /** Human-readable detail for the status line. */
  readonly detail: string;
  /** The operation holding the link, when one is. */
  readonly operation?: string;
  /**
   * Set when the operator disconnected deliberately. Auto-reconnect is
   * suppressed while true — a serial port has one owner, and grabbing it back
   * would lock them out of the Rotorflight or AM32 configurator.
   */
  readonly released: boolean;
}

export type LinkEvent =
  | { type: 'connect-requested' }
  | { type: 'connected'; summary: string }
  | { type: 'detect-failed'; message: string }
  | { type: 'operation-started'; operation: string }
  | { type: 'operation-finished' }
  | { type: 'operation-failed'; message: string }
  /** The link was handed to something else on purpose. */
  | { type: 'handed-over'; reason: string; recoverable: boolean }
  | { type: 'port-lost' }
  | { type: 'disconnect-requested' };

export const INITIAL_LINK: LinkState = {
  phase: 'disconnected',
  detail: 'Not connected.',
  released: false,
};

export function linkReducer(state: LinkState, event: LinkEvent): LinkState {
  switch (event.type) {
    case 'connect-requested':
      // A deliberate connect always clears the released latch: the operator
      // has asked for the port back.
      return { phase: 'connecting', detail: 'Connecting…', released: false };

    case 'connected':
      return { phase: 'connected', detail: event.summary, released: false };

    case 'detect-failed':
      return { phase: 'error', detail: event.message, released: state.released };

    case 'operation-started':
      return {
        phase: 'busy',
        detail: `${event.operation}…`,
        operation: event.operation,
        released: false,
      };

    case 'operation-finished':
      // Back to connected only if the link was not handed away mid-operation;
      // a hand-over emits its own event and wins.
      return state.phase === 'busy'
        ? { phase: 'connected', detail: 'Ready.', released: false }
        : state;

    case 'operation-failed':
      return { phase: 'error', detail: event.message, released: state.released };

    case 'handed-over':
      return event.recoverable
        ? { phase: 'handed-over', detail: event.reason, released: false }
        : {
            phase: 'awaiting-replug',
            // BOTH THINGS TO PULL, AND NOTHING ABOUT WHY. Pulling USB alone
            // leaves the FC running on the pack, so it never reboots and never
            // leaves passthrough — an operator who is told only "replug USB"
            // waits forever for a board that is fine. That is the instruction;
            // the mechanism behind it is in `CLAUDE.md`, not in the status line
            // that has to be read at arm's length.
            detail: `${event.reason} — replug USB AND the flight battery to continue.`,
            released: false,
          };

    case 'port-lost':
      // Losing the port while awaiting a replug is the expected next step,
      // not a new fact; anything else is a genuine disconnection.
      return state.phase === 'awaiting-replug' || state.phase === 'handed-over'
        ? state
        : { phase: 'disconnected', detail: 'Link lost.', released: state.released };

    case 'disconnect-requested':
      return {
        phase: 'disconnected',
        detail: 'Disconnected. The port is free for another tool.',
        released: true,
      };
  }
}

/** May heliup start a new device operation right now? */
export function canOperate(state: LinkState): boolean {
  return state.phase === 'connected';
}

/**
 * May heliup silently re-open a remembered port? Never while the operator has
 * released it, and never mid-operation.
 */
export function mayAutoReconnect(state: LinkState): boolean {
  if (state.released) return false;
  return (
    state.phase === 'disconnected' ||
    state.phase === 'handed-over' ||
    state.phase === 'awaiting-replug' ||
    state.phase === 'error'
  );
}

/** Does only the operator can get the link back from here? */
export function needsReplug(state: LinkState): boolean {
  return state.phase === 'awaiting-replug';
}
