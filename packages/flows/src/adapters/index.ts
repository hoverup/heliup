// SPDX-License-Identifier: GPL-3.0-only

/**
 * Building the adapter set for one plan run.
 *
 * `applyPlan(plan, { adapters, hooks })` takes both, and for the FC the hooks
 * are not decoration: `backup()` is handed no context, and the FC's pre-flash
 * backup (dump + drop to the DFU bootloader) and its pre-restore backup (dump,
 * board left flying) are different operations on different hardware states.
 * The only channel the engine offers for "which action is next" is
 * `ApplyHooks.onActionStart`, so this builds the adapters and that hook
 * together and a caller cannot wire one without the other.
 *
 * It also settles the one decision that cannot be read off a single action:
 * whether the FC's flash restores the settings itself. A DFU mass erase takes
 * the configuration sectors with it, and `planUpgrade` emits no
 * `restore-settings` action at all — so the flash restores unless the plan
 * carries its own restore for this FC (`planRollback` does).
 */

import type { AdapterSet, ApplyHooks, Plan, PlanAction } from '@heliup/core';
import { FcDeviceAdapter, planRestoresFcSettings, type FcAdapterOptions } from './fc.js';
import { EscDeviceAdapter, type EscAdapterOptions } from './esc.js';
import type { ActionAwareAdapter, AppLink } from './types.js';

export { FcDeviceAdapter, planRestoresFcSettings, type FcAdapterOptions } from './fc.js';
export { EscDeviceAdapter, type EscAdapterOptions } from './esc.js';
export type {
  ActionAwareAdapter,
  AppLink,
  JobProgressEvent,
  LogFn,
  ProgressFn,
  ProgressPhase,
} from './types.js';

export interface HeliupAdapterInput<T extends AppLink> {
  /** The plan about to be applied; read for FC restore ownership only. */
  readonly plan: Plan;
  readonly fc?: FcAdapterOptions<T>;
  /** One entry per ESC being flashed — but see the note on `adapters`. */
  readonly esc?: EscAdapterOptions<T>;
}

export interface HeliupAdapters<T extends AppLink> {
  readonly adapters: AdapterSet;
  readonly hooks: ApplyHooks;
  readonly fc?: FcDeviceAdapter<T>;
  readonly esc?: EscDeviceAdapter<T>;
}

/**
 * Adapters plus the hooks they need, for one plan run.
 *
 * ONE ESC ADAPTER PER ESC. A plan built from per-ESC readings carries a step
 * each (`esc-0`, `esc-1`), and `EscDeviceAdapter` fixes its `escIndex` at
 * construction — so a single shared instance would back up, write and verify
 * the SAME ESC twice while the report claimed two were done. On a helicopter
 * that is a tail motor left on old firmware and a report saying otherwise.
 *
 * They are built up front, from the plan, rather than lazily on resolve: the
 * `onActionStart` hook hands every adapter the action before the executor asks
 * for one, so an adapter that did not exist yet would miss it.
 */
export function heliupAdapters<T extends AppLink>(
  input: HeliupAdapterInput<T>,
): HeliupAdapters<T> {
  const aware: ActionAwareAdapter[] = [];
  const adapters: AdapterSet = {};
  let fc: FcDeviceAdapter<T> | undefined;
  let esc: EscDeviceAdapter<T> | undefined;

  if (input.fc !== undefined) {
    fc = new FcDeviceAdapter({
      // The plan owns the restore when it carries its own action for it;
      // otherwise the flash must, or the mass erase is unrecoverable.
      restoreAfterFlash: !planRestoresFcSettings(input.plan),
      ...input.fc,
    });
    adapters.fc = fc;
    aware.push(fc);
  }
  if (input.esc !== undefined) {
    const options = input.esc;
    // Every index the plan actually addresses. A plan built from a remembered
    // detection has one `esc` step and no `escIndex`, which falls back to the
    // index the caller chose — the old single-ESC behaviour, unchanged.
    const indexes = new Set<number>(
      input.plan.actions
        .filter((action) => action.device === 'esc')
        .map((action) => action.escIndex ?? options.escIndex),
    );
    if (indexes.size === 0) indexes.add(options.escIndex);
    const byIndex = new Map<number, EscDeviceAdapter<T>>();
    for (const index of indexes) {
      const adapter = new EscDeviceAdapter({ ...options, escIndex: index });
      byIndex.set(index, adapter);
      aware.push(adapter);
    }
    // The one the caller asked for, for callers that hold a handle.
    esc = byIndex.get(options.escIndex) ?? [...byIndex.values()][0];
    adapters.esc = (action) => byIndex.get(action.escIndex ?? options.escIndex);
  }

  return {
    adapters,
    hooks: {
      onActionStart: (action: PlanAction) => {
        for (const adapter of aware) adapter.beginAction(action);
      },
    },
    ...(fc !== undefined ? { fc } : {}),
    ...(esc !== undefined ? { esc } : {}),
  };
}
