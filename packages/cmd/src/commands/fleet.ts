// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup fleet` and `heliup baselines` — the two questions that need no cable.
 *
 * `fleet` is `buildFleet` over the registry with no aircraft connected, which
 * is exactly the state it was designed for: the fleet is the subject, and a
 * live cable is one capability the fleet happens to have at the moment.
 * Everything is `not scanned yet`, and that is honest rather than a limitation
 * — a version read four days ago is evidence, not a verdict, and colouring one
 * from stale data states something heliup has not earned.
 */

import { AIRCRAFT_COMPONENTS, RADIO_COMPONENTS, buildFleet } from '@heliup/core';
import type { Cli } from '../context.js';
import { baselineRecords, fleetRecords, renderBaselines, renderFleet } from '../render/fleet.js';

/** The last-applied template per machine — HISTORY, printed beside the entry. */
async function templatesOf(cli: Cli): Promise<ReadonlyMap<string, string>> {
  const registry = await cli.openRegistry();
  const applied = new Map<string, string>();
  for (const aircraft of registry.listAircraft()) {
    if (aircraft.appliedTemplate !== undefined) {
      applied.set(aircraft.id, aircraft.appliedTemplate.templateId);
    }
  }
  // A radio takes a template in its OWN right, by the same field meaning the
  // same thing. It is never inherited from the helicopters linked to it — a
  // transmitter is set up on its own and bound in the field, so there is no
  // set of aircraft to consult.
  for (const radio of registry.listRadios()) {
    if (radio.appliedTemplate !== undefined) {
      applied.set(radio.id, radio.appliedTemplate.templateId);
    }
  }
  return applied;
}

export async function commandFleet(cli: Cli): Promise<number> {
  const registry = await cli.openRegistry();
  const fleet = buildFleet({
    aircraft: registry.listAircraft(),
    radios: registry.listRadios(),
  });
  const pins = await templatesOf(cli);
  cli.out.heading('Fleet');
  cli.out.lines(renderFleet(fleet, pins));
  for (const record of fleetRecords(fleet, pins)) cli.out.record(record);
  return 0;
}

export async function commandBaselines(cli: Cli): Promise<number> {
  // Every component, aircraft and radio alike: one manifest serves both, and a
  // baseline offered for one and not the other would be a hole an operator
  // could not see.
  const components = [...new Set([...AIRCRAFT_COMPONENTS, ...RADIO_COMPONENTS])];
  cli.out.heading('Baselines heliup can manage against');
  const latestStable = cli.manifest.latest('stable');
  cli.out.line(
    latestStable === undefined
      ? 'This manifest has no stable baseline.'
      : `Default for anything unpinned: ${latestStable.id}.`,
  );
  cli.out.lines(renderBaselines(cli.manifest, components));
  for (const record of baselineRecords(cli.manifest, components)) cli.out.record(record);
  return 0;
}
