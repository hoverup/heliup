// SPDX-License-Identifier: GPL-3.0-only

/**
 * The one owner of the USB link.
 *
 * `state/link.ts` says what phase the link is in; this says who holds the port.
 * They were separate facts in the app shell — a `transport` module variable
 * gating every flow with `transport?.isOpen`, and a `LinkState` painted in the
 * status bar — and nothing kept them agreeing. A flow could hand the link to
 * the 4-way interface and forget to say so, leaving the status bar reading
 * "connected" while MSP was gone; or drop the port without moving the phase, so
 * auto-reconnect never fired.
 *
 * Here there is one object. Every way the port can change hands is a method,
 * and each method moves the phase with it, so the two cannot drift:
 *
 *   - `adopt`      heliup opened a port and detect succeeded
 *   - `release`    the operator asked for it back (real `close()`, latch set)
 *   - `abandon`    the device is rebooting underneath us (NEVER `close()`)
 *   - `handOver`   given to DFU / 4-way / passthrough on purpose
 *   - `fail`       an operation blew up; the operator decides what next
 *
 * The distinction between `release` and `abandon` is not stylistic. Calling
 * `cancel()`/`close()` on a port whose device is mid-reboot wedges Chrome on
 * macOS — see `docs/m2-hardware-validation.md`. `abandon` exists so that path
 * is expressible, and the phase it produces (`handed-over`) is the one that
 * permits auto-reconnect.
 */

import {
  INITIAL_LINK,
  canOperate,
  linkReducer,
  mayAutoReconnect,
  needsReplug,
  type LinkEvent,
  type LinkState,
} from './link.js';

/**
 * What the session needs of a transport. Structural rather than importing
 * `WebSerialTransport`, so this module stays free of WebSerial typings and
 * tests can drive it with a plain object.
 */
export interface OwnedLink {
  readonly isOpen: boolean;
  close(): Promise<void>;
  abandon(): void;
}

export type SessionListener = (state: LinkState) => void;

export class LinkSession<T extends OwnedLink> {
  private state: LinkState = INITIAL_LINK;
  private held: T | undefined;
  private readonly listeners = new Set<SessionListener>();

  get link(): LinkState {
    return this.state;
  }

  /**
   * The live transport, or `undefined`. A closed transport reads as absent:
   * callers asking for the link want one they can use, and the commonest bug
   * in the old shell was holding a stale, closed `transport` and acting on it.
   */
  get transport(): T | undefined {
    return this.held?.isOpen === true ? this.held : undefined;
  }

  /**
   * The transport whatever its state — for the narrow cases that must clean up
   * a link they know is dead (abandoning a port around a reboot).
   */
  get rawTransport(): T | undefined {
    return this.held;
  }

  get isLive(): boolean {
    return this.held?.isOpen === true;
  }

  /**
   * May a new device operation start? Both facts have to agree: a port that is
   * open but handed to the 4-way interface is not available, and neither is a
   * `connected` phase whose port has since closed.
   */
  get canOperate(): boolean {
    return this.isLive && canOperate(this.state);
  }

  get mayAutoReconnect(): boolean {
    return !this.isLive && mayAutoReconnect(this.state);
  }

  get needsReplug(): boolean {
    return needsReplug(this.state);
  }

  /** The transport, or an error naming why there isn't one. */
  requireLive(): T {
    const transport = this.transport;
    if (transport === undefined) {
      throw new Error(
        this.needsReplug
          ? 'the link was handed to the receiver and cannot come back — replug USB AND the ' +
            'flight battery'
          : 'no live link to the flight controller — connect first',
      );
    }
    return transport;
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Advance the phase without changing who holds the port. */
  dispatch(event: LinkEvent): void {
    this.state = linkReducer(this.state, event);
    this.notify();
  }

  /**
   * Say something more specific than the phase, without changing it: "Scanning
   * ESCs…" while busy, "Restored, but 3 settings need a decision" while
   * connected.
   *
   * A later phase change replaces it, which is the point — a note that
   * outlived its phase is a lie about the link. Flows that both drop the link
   * and have something to say must therefore drop it FIRST and speak second.
   */
  note(detail: string): void {
    this.state = { ...this.state, detail };
    this.notify();
  }

  /**
   * Take ownership of an opened transport. Any previously held link is let go
   * first — by a real close when it is alive, so the port is genuinely freed,
   * and by `abandon` when it is not.
   */
  async adopt(transport: T, summary: string): Promise<void> {
    if (this.held !== undefined && this.held !== transport) await this.letGo(this.held);
    this.held = transport;
    this.dispatch({ type: 'connected', summary });
  }

  /** Hold a transport that is being opened; detect has not run yet. */
  beginConnect(): void {
    this.dispatch({ type: 'connect-requested' });
  }

  /**
   * The operator asked for the port back. A real `close()` — the device is
   * alive here, and closing is what actually frees it for the Rotorflight or
   * AM32 configurator. Sets the released latch, so heliup will not silently
   * re-open it out from under them.
   */
  async release(): Promise<void> {
    const held = this.held;
    this.held = undefined;
    this.dispatch({ type: 'disconnect-requested' });
    if (held !== undefined) await this.letGo(held);
  }

  /**
   * Walk away from the port without touching it. For a device that is
   * rebooting: `close()`/`cancel()` on a port mid-re-enumeration wedges Chrome
   * on macOS. `recoverable` says whether the link comes back on its own —
   * false is serial passthrough, which needs the operator.
   */
  abandon(reason: string, recoverable = true): void {
    const held = this.held;
    this.held = undefined;
    held?.abandon();
    this.dispatch({ type: 'handed-over', reason, recoverable });
  }

  /**
   * Hand the link to something else while keeping the port: the 4-way
   * interface and DFU both give it back. The transport stays held, but
   * `canOperate` goes false so nothing else grabs it mid-hand-over.
   */
  handOver(reason: string, recoverable = true): void {
    this.dispatch({ type: 'handed-over', reason, recoverable });
  }

  /** An operation failed. The port is kept — the operator decides what next. */
  fail(message: string): void {
    this.dispatch({ type: 'operation-failed', message });
  }

  /** The port went away on its own (unplugged, or a reboot we did not cause). */
  lost(): void {
    const held = this.held;
    this.held = undefined;
    held?.abandon();
    this.dispatch({ type: 'port-lost' });
  }

  /**
   * Run `work` with the link marked busy, returning it to `connected`
   * afterwards. A flow that hands the link away inside `work` wins: the
   * reducer only un-busies a link still in `busy`.
   */
  async run<R>(operation: string, work: (transport: T) => Promise<R>): Promise<R> {
    const transport = this.requireLive();
    this.dispatch({ type: 'operation-started', operation });
    try {
      const result = await work(transport);
      this.dispatch({ type: 'operation-finished' });
      return result;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async letGo(transport: T): Promise<void> {
    if (transport.isOpen) {
      // A close that fails still means we are done with it.
      await transport.close().catch(() => {
        transport.abandon();
      });
    } else {
      transport.abandon();
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.state);
  }
}
