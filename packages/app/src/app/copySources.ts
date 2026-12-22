// SPDX-License-Identifier: GPL-3.0-only

import type { Aircraft } from '@heliup/core';

export interface CopySource {
  readonly name: string;
  readonly label: string;
  readonly dump: string;
}

/** Every other aircraft with recorded settings, newest recording of each. */
export function copySources(fleet: readonly Aircraft[], targetId: string): CopySource[] {
  return fleet.flatMap((aircraft) => {
    if (aircraft.id === targetId) return [];
    const newest = aircraft.snapshots
      .filter((s) => s.settingsDump !== undefined)
      .sort((a, b) => b.takenAt.localeCompare(a.takenAt))[0];
    if (newest?.settingsDump === undefined) return [];
    const shared = fleet.filter((a) => a.name === aircraft.name).length > 1;
    const name = shared ? `${aircraft.name} (${aircraft.id.replace(/^aircraft-/, '')})` : aircraft.name;
    return [{ name, label: `${name} · ${newest.takenAt.slice(0, 10)}`, dump: newest.settingsDump }];
  });
}
