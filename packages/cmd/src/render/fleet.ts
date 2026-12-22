// SPDX-License-Identifier: GPL-3.0-only

/**
 * The fleet and the manifest's baselines, printed.
 *
 * `buildFleet` decides what each entry says; this arranges it. The one thing
 * worth pointing out is what the fleet does NOT colour: only the aircraft on
 * the cable has a judged status, because every other entry holds remembered
 * versions that nothing has re-read, and stating a verdict from stale data is
 * stating a verdict heliup has not earned. The renderer prints exactly what
 * `buildFleet` gave it — `not scanned yet` — rather than reaching into the
 * registry to do better.
 */

import {
  STATUS_TEXT,
  type ComponentId,
  type Fleet,
  type FleetEntry,
  type ResolvedManifest,
} from '@heliup/core';
import { pairs, wrap } from './text.js';

export function renderFleet(fleet: Fleet, pins: ReadonlyMap<string, string>): string[] {
  if (fleet.empty) {
    return [
      'None yet.',
      'Connect a flight controller and run `heliup detect` to add its helicopter.',
    ];
  }
  const lines: string[] = [];
  const section = (title: string, entries: readonly FleetEntry[]): void => {
    if (entries.length === 0) return;
    lines.push(title);
    for (const entry of entries) {
      lines.push('');
      lines.push(
        ...pairs(
          [
            ['name', `${entry.name}${entry.connected ? '  (on the cable now)' : ''}`],
            ['id', entry.id],
            ['running', entry.summary],
            ['status', STATUS_TEXT[entry.status]],
            ['pinned to', pins.get(entry.id) ?? 'nothing — heliup picks the newest stable baseline'],
          ],
          '  ',
        ),
      );
    }
  };
  section('Aircraft', fleet.aircraft);
  if (fleet.aircraft.length > 0 && fleet.radios.length > 0) lines.push('');
  section('Transmitters', fleet.radios);
  return lines;
}

export function fleetRecords(
  fleet: Fleet,
  pins: ReadonlyMap<string, string>,
): Record<string, unknown>[] {
  return [...fleet.aircraft, ...fleet.radios].map((entry) => ({
    type: 'fleet-entry',
    kind: entry.kind,
    id: entry.id,
    name: entry.name,
    summary: entry.summary,
    status: entry.status,
    statusText: STATUS_TEXT[entry.status],
    connected: entry.connected,
    pinnedBaselineId: pins.get(entry.id) ?? null,
  }));
}

/**
 * The baselines heliup can manage against.
 *
 * `compatible` and `recommended` are printed as two separate facts and never
 * merged, because they answer different questions: `compatible` says what will
 * not break, `recommended` says what the baseline INSTALLS. Treating anything
 * inside `compatible` as nothing-to-do once put a green dot beside an arrow
 * reading `2.19 -> 2.20` on the same row.
 */
export function renderBaselines(
  manifest: ResolvedManifest,
  components: readonly ComponentId[],
): string[] {
  const lines: string[] = [];
  for (const baseline of manifest.baselines) {
    lines.push('');
    lines.push(`${baseline.id}  (${baseline.channel})`);
    const rows: (readonly [string, string])[] = [];
    for (const component of components) {
      const spec = baseline.componentSpec(component);
      if (spec === undefined) continue;
      const recommended = spec.recommended;
      rows.push([
        component,
        `compatible ${spec.compatible}` +
          (recommended !== undefined ? ` · installs ${recommended}` : ' · nothing to install'),
      ]);
    }
    lines.push(...pairs(rows, '    '));
    if (baseline.def.notes !== undefined) lines.push(...wrap(baseline.def.notes, 76, '    '));
  }
  return lines;
}

export function baselineRecords(
  manifest: ResolvedManifest,
  components: readonly ComponentId[],
): Record<string, unknown>[] {
  return manifest.baselines.map((baseline) => ({
    type: 'baseline',
    id: baseline.id,
    channel: baseline.channel,
    anchorVersion: baseline.anchorVersion,
    notes: baseline.def.notes ?? null,
    components: Object.fromEntries(
      components.map((component) => {
        const spec = baseline.componentSpec(component);
        return [
          component,
          spec === undefined
            ? null
            : { compatible: spec.compatible, recommended: spec.recommended ?? null },
        ];
      }),
    ),
  }));
}
