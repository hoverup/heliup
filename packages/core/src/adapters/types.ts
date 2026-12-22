// SPDX-License-Identifier: GPL-3.0-only

import type { ComponentId, DeviceKind } from '../devices.js';
import type { DetectionSource } from '../registry/types.js';
import type { PlanAction } from '../plan/types.js';

export interface DetectedVersion {
  readonly component: ComponentId;
  readonly version: string;
  readonly source: DetectionSource;
}

export interface BackupArtifact {
  readonly device: DeviceKind;
  readonly label: string;
  readonly takenAt: string;
  readonly data: string | Uint8Array;
}

export interface ApplyContext {
  readonly action: PlanAction;
  readonly onProgress?: (fraction: number, message?: string) => void;
}

/**
 * One adapter per flash target. Real implementations wrap a transport
 * (DFU, MSP/CLI, SD volume, passthrough); mocks implement the same surface,
 * which is what keeps the plan/apply engine unit-testable.
 */
export interface DeviceAdapter {
  readonly device: DeviceKind;
  detect(): Promise<DetectedVersion | null>;
  /** Returns null when the device genuinely has nothing to back up. */
  backup(): Promise<BackupArtifact | null>;
  apply(context: ApplyContext): Promise<void>;
  verify(expectedVersion: string): Promise<boolean>;
}

/**
 * How the executor gets an adapter for a step: one adapter for the device, or a
 * function handed the step.
 *
 * The function form exists because a device kind is not always ONE device. A
 * helicopter carries a main and a tail ESC, both `esc`, and a plan made from
 * per-ESC readings has a step each — so `backup()`, `apply()` and `verify()`
 * have to reach a different physical ESC per step. `PassthroughAdapter` fixes
 * its `escIndex` at construction, so a single shared instance would back up,
 * write and verify the SAME ESC twice while reporting two.
 *
 * Only `apply` sees the action (through `ApplyContext`); `backup` and `verify`
 * do not, and widening all three would churn every adapter and every mock for
 * a need exactly one device has. Resolving the adapter per step puts the choice
 * in one place instead.
 *
 * A resolver MUST be pure: the executor calls it once per action and uses the
 * result for all three phases, so an adapter that varies between calls would
 * back up one ESC and flash another.
 */
export type AdapterFor = DeviceAdapter | ((action: PlanAction) => DeviceAdapter | undefined);

export type AdapterSet = Partial<Record<DeviceKind, AdapterFor>>;

/** Resolve one step's adapter, whichever form was registered. */
export function adapterFor(
  adapters: AdapterSet,
  action: PlanAction,
): DeviceAdapter | undefined {
  const entry = adapters[action.device];
  return typeof entry === 'function' ? entry(action) : entry;
}
