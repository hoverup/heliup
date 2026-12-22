// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  INITIAL_LINK,
  canOperate,
  linkReducer,
  mayAutoReconnect,
  needsReplug,
  type LinkEvent,
  type LinkState,
} from './link.js';

const run = (events: LinkEvent[], from: LinkState = INITIAL_LINK): LinkState =>
  events.reduce(linkReducer, from);

describe('link state machine', () => {
  it('runs the ordinary connect → operate → done cycle', () => {
    const state = run([
      { type: 'connect-requested' },
      { type: 'connected', summary: 'RTFL 4.5.1' },
      { type: 'operation-started', operation: 'Scanning ESCs' },
    ]);
    expect(state.phase).toBe('busy');
    // Nothing else may touch the link while an operation owns it.
    expect(canOperate(state)).toBe(false);
    expect(canOperate(linkReducer(state, { type: 'operation-finished' }))).toBe(true);
  });

  it('tells a recoverable hand-over from one that needs the operator', () => {
    // 4-way exits cleanly and DFU re-enumerates; both come back on their own.
    const dfu = run([
      { type: 'connected', summary: 'ok' },
      { type: 'handed-over', reason: 'rebooting to DFU', recoverable: true },
    ]);
    expect(dfu.phase).toBe('handed-over');
    expect(needsReplug(dfu)).toBe(false);

    // Serial passthrough is a `while (1)` pump with no exit — only a power
    // cycle recovers it, so the state says so rather than hoping.
    const rx = run([
      { type: 'connected', summary: 'ok' },
      { type: 'handed-over', reason: 'receiver scan', recoverable: false },
    ]);
    expect(rx.phase).toBe('awaiting-replug');
    expect(needsReplug(rx)).toBe(true);
    expect(rx.detail).toContain('replug');
  });

  it('does not treat the expected port loss after a hand-over as a fault', () => {
    const after = run([
      { type: 'connected', summary: 'ok' },
      { type: 'handed-over', reason: 'receiver scan', recoverable: false },
      { type: 'port-lost' },
    ]);
    // The port going away IS the hand-over; it must not overwrite the reason
    // the operator still needs to read.
    expect(after.phase).toBe('awaiting-replug');
    expect(after.detail).toContain('replug');
  });

  it('reports an unexpected port loss as a disconnection', () => {
    const lost = run([{ type: 'connected', summary: 'ok' }, { type: 'port-lost' }]);
    expect(lost.phase).toBe('disconnected');
  });

  it('suppresses auto-reconnect once the operator lets the port go', () => {
    const released = run([
      { type: 'connected', summary: 'ok' },
      { type: 'disconnect-requested' },
    ]);
    expect(released.released).toBe(true);
    // A serial port has one owner: grabbing it back would lock the operator
    // out of the tool they just handed it to.
    expect(mayAutoReconnect(released)).toBe(false);
    // Asking to connect again clears the latch.
    expect(mayAutoReconnect(linkReducer(released, { type: 'connect-requested' }))).toBe(false);
    expect(linkReducer(released, { type: 'connect-requested' }).released).toBe(false);
  });

  it('allows auto-reconnect after a hand-over or an error, but not mid-operation', () => {
    const handed = run([
      { type: 'connected', summary: 'ok' },
      { type: 'handed-over', reason: 'flash', recoverable: true },
    ]);
    expect(mayAutoReconnect(handed)).toBe(true);

    const failed = run([{ type: 'operation-failed', message: 'restore failed' }]);
    expect(mayAutoReconnect(failed)).toBe(true);

    const busy = run([
      { type: 'connected', summary: 'ok' },
      { type: 'operation-started', operation: 'Flashing' },
    ]);
    expect(mayAutoReconnect(busy)).toBe(false);
  });

  it('keeps the released latch across a failure', () => {
    // Disconnecting deliberately and then hitting an error must not quietly
    // re-arm auto-reconnect behind the operator's back.
    const state = run([
      { type: 'disconnect-requested' },
      { type: 'detect-failed', message: 'nope' },
    ]);
    expect(state.released).toBe(true);
    expect(mayAutoReconnect(state)).toBe(false);
  });

  it('does not resurrect a finished operation after a hand-over', () => {
    // A snapshot hands the link away in its `finally`, and the operation's own
    // completion event arrives afterwards. The hand-over must win.
    const state = run([
      { type: 'connected', summary: 'ok' },
      { type: 'operation-started', operation: 'Capturing snapshot' },
      { type: 'handed-over', reason: 'FC rebooting', recoverable: true },
      { type: 'operation-finished' },
    ]);
    expect(state.phase).toBe('handed-over');
  });
});
