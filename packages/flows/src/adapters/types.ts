// SPDX-License-Identifier: GPL-3.0-only

/**
 * The layer between `applyPlan` and the hardware.
 *
 * `@heliup/core` has had the whole "move a helicopter between known-good
 * states" engine since M0 — `planUpgrade`, `planRollback`, `applyPlan` and a
 * `DeviceAdapter` contract — and until now nothing in the app called any of
 * it, because there were no adapters that could drive a real device. The app
 * flashed devices one at a time instead. These are those adapters.
 *
 * Two rules shape everything here, and both come from the executor:
 *
 *   - `backup()` STRICTLY precedes `apply()`, and a backup that throws aborts
 *     the action with the device untouched. So anything that can refuse — an
 *     artifact that will not verify, an ESC that cannot be read, a pack that
 *     is flat — belongs in `backup()`, where refusing costs nothing.
 *   - `verify()` returning false is a FAILURE, not a warning. So it must
 *     never be optimistic: an adapter that has no evidence returns false.
 *
 * And one rule from the app: `state/session.ts` owns the USB link. Nothing
 * here keeps a transport across an await — every step asks the session for
 * the live link at the moment it needs it, and every hand-over is a session
 * method, so the phase and the port can never disagree.
 */

import type { DeviceId, PlanAction, SerialTransport } from '@heliup/core';
import type { OwnedLink } from '../state/session.js';

/**
 * A transport the `LinkSession` can own AND heliup can speak to.
 *
 * Structural rather than importing `WebSerialTransport`: the app satisfies it
 * with the real thing, tests satisfy it with a mock serial pair that can also
 * be abandoned, and neither module needs to know about the other.
 */
export type AppLink = SerialTransport & OwnedLink;

export type LogFn = (message: string) => void;

export type ProgressPhase =
  | 'writing'
  | 'erasing'
  | 'verifying'
  | 'finishing'
  | 'flashing'
  | 'restoring'
  | 'backing-up'
  | 'updating';

export interface JobProgressEvent {
  readonly fraction: number;
  readonly phase: ProgressPhase;
  readonly facet: 'firmware' | 'settings';
  readonly deviceId?: DeviceId;
  readonly message?: string;
}

export type ProgressFn = (fraction: number, message: string, event: JobProgressEvent) => void;

/**
 * An adapter that can be told which action it is about to run.
 *
 * `DeviceAdapter.apply()` gets the action; `backup()` gets nothing at all. For
 * the FC those two backups are not variations of one operation — one takes a
 * `diff all` and drops the board into its DFU bootloader, the other takes a
 * `diff all` and leaves it flying — so the adapter has to be told, and the
 * engine's own `ApplyHooks.onActionStart` is the only channel that carries it.
 * {@link heliupAdapters} wires that hook so a caller cannot forget it.
 */
export interface ActionAwareAdapter {
  beginAction(action: PlanAction): void;
}
