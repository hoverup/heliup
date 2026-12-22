// SPDX-License-Identifier: GPL-3.0-only

import { escIndexOf, facetLabel, type DeviceId } from '@heliup/core';
import type { JobProgressEvent, ProgressPhase } from '@heliup/flows';

export const ActivityPhase = {
  Refreshing: 'refreshing',
  Scanning: 'scanning',
  Reconnecting: 'reconnecting',
  PreparingUpdate: 'preparing-update',
  PreparingSettings: 'preparing-settings',
  ReadingSettings: 'reading-settings',
  RecordingSettings: 'recording-settings',
  BackingUpSettings: 'backing-up-settings',
  BackingUpUserData: 'backing-up-user-data',
  RestoringSettings: 'restoring-settings',
  RestoringArming: 'restoring-arming',
  WritingFirmware: 'writing-firmware',
  FlashingFirmware: 'flashing-firmware',
  ErasingFirmware: 'erasing-firmware',
  VerifyingFirmware: 'verifying-firmware',
  FinishingFirmware: 'finishing-firmware',
  RestoringFirmware: 'restoring-firmware',
  SyncingPackages: 'syncing-packages',
  Updating: 'updating',
} as const;
export type ActivityPhase = (typeof ActivityPhase)[keyof typeof ActivityPhase];

export function activityLabel(phase: ActivityPhase): string {
  switch (phase) {
    case ActivityPhase.Refreshing:
      return 'Refreshing…';
    case ActivityPhase.Scanning:
      return 'Scanning…';
    case ActivityPhase.Reconnecting:
      return 'Reconnecting…';
    case ActivityPhase.PreparingUpdate:
      return 'Preparing update…';
    case ActivityPhase.PreparingSettings:
      return 'Preparing settings…';
    case ActivityPhase.ReadingSettings:
      return 'Reading settings…';
    case ActivityPhase.RecordingSettings:
      return 'Recording settings…';
    case ActivityPhase.BackingUpSettings:
      return 'Backing up settings…';
    case ActivityPhase.BackingUpUserData:
      return `Backing up ${facetLabel('user-data').toLowerCase()}…`;
    case ActivityPhase.RestoringSettings:
      return 'Restoring settings…';
    case ActivityPhase.RestoringArming:
      return 'Restoring arming…';
    case ActivityPhase.WritingFirmware:
      return 'Writing firmware…';
    case ActivityPhase.FlashingFirmware:
      return 'Flashing firmware…';
    case ActivityPhase.ErasingFirmware:
      return 'Erasing firmware…';
    case ActivityPhase.VerifyingFirmware:
      return 'Verifying firmware…';
    case ActivityPhase.FinishingFirmware:
      return 'Finishing firmware…';
    case ActivityPhase.RestoringFirmware:
      return 'Restoring firmware…';
    case ActivityPhase.SyncingPackages:
      return 'Syncing Lua scripts…';
    case ActivityPhase.Updating:
      return 'Updating…';
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export interface DeviceActivity {
  readonly targetId: string; // aircraft.id or radio.id
  readonly deviceId: DeviceId;
  readonly phase: ActivityPhase;
  readonly percent?: number;
}

export type BusyState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'global';
      readonly label: string;
      readonly percent?: number;
    }
  | {
      readonly kind: 'device';
      readonly activity: DeviceActivity;
    };

export const IDLE_BUSY: BusyState = { kind: 'idle' };

export function busyActivity(state: BusyState): DeviceActivity | undefined {
  return state.kind === 'device' ? state.activity : undefined;
}

export interface ParsedJobProgress {
  readonly deviceId?: DeviceId;
  readonly phase: ActivityPhase;
  readonly percent?: number;
}

function progressPhaseToActivity(
  phase: ProgressPhase,
  facet: 'firmware' | 'settings',
): ActivityPhase {
  if (facet === 'settings') {
    switch (phase) {
      case 'backing-up':
        return ActivityPhase.BackingUpSettings;
      case 'restoring':
        return ActivityPhase.RestoringSettings;
      case 'verifying':
        return ActivityPhase.VerifyingFirmware;
      case 'writing':
      case 'erasing':
      case 'finishing':
      case 'flashing':
      case 'updating':
        return ActivityPhase.RestoringSettings;
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
    }
  }
  switch (phase) {
    case 'writing':
      return ActivityPhase.WritingFirmware;
    case 'erasing':
      return ActivityPhase.ErasingFirmware;
    case 'verifying':
      return ActivityPhase.VerifyingFirmware;
    case 'finishing':
      return ActivityPhase.FinishingFirmware;
    case 'flashing':
      return ActivityPhase.FlashingFirmware;
    case 'restoring':
      return ActivityPhase.RestoringFirmware;
    case 'backing-up':
      return ActivityPhase.BackingUpSettings;
    case 'updating':
      return ActivityPhase.Updating;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function activityFromProgress(event: JobProgressEvent): ParsedJobProgress {
  const phase = progressPhaseToActivity(event.phase, event.facet);
  const indeterminate = event.phase === 'verifying' || event.phase === 'finishing';
  return {
    ...(event.deviceId !== undefined ? { deviceId: event.deviceId } : {}),
    phase,
    ...(indeterminate ? {} : { percent: Math.round(event.fraction * 100) }),
  };
}

export function activityMatchesRow(
  activity: DeviceActivity | undefined,
  entityId: string,
  rowDeviceId: DeviceId,
): boolean {
  if (activity === undefined || activity.targetId !== entityId) return false;
  if (activity.deviceId === rowDeviceId) return true;
  if (rowDeviceId === 'esc' && escIndexOf(activity.deviceId) !== undefined) return true;
  if (activity.deviceId === 'esc' && escIndexOf(rowDeviceId) !== undefined) return true;
  return false;
}
