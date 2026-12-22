// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup plan` — what an upgrade WOULD do, and nothing else.
 *
 * Plan/apply semantics are the founding brief's second product principle
 * ("never flash without showing a diff first"), and this is the plan half with
 * the apply half deliberately absent. There is no `heliup apply`, no
 * `--yes`, and no flag anywhere in this binary that turns this into a write.
 * The reason is not caution in the abstract: the flight-controller flash has
 * never run on a board with the board-configuration splice in place, and a
 * command line would be a THIRD door onto it — the browser already grew this
 * exact defect by having three doors to `flashImage` and fixing only one.
 *
 * ## `--detailed-exitcode`
 *
 * Borrowed from `terraform plan`, and worth having for the same reason: a fleet
 * of helicopters drifts, and the useful thing to run nightly is something that
 * exits 0 when nothing needs doing and 2 when something does. It is a REPORT of
 * the plan, never an instruction to act on it.
 *
 * ## `--fetch`
 *
 * Downloads and hash-verifies the images this plan would need, into
 * `<home>/artifacts/`. It writes to a disk cache and to nothing else — no
 * device is opened, no bootloader entered — and it exists because the first
 * product principle is that heliup must work at a flying field with no
 * connectivity. Fetching is what makes that true; it is not a step towards
 * flashing.
 */

import { planHasChanges, type ArtifactRef } from '@heliup/core';
import { fetchVerifiedArtifact, planAircraftJob } from '@heliup/flows';
import { artifactCache, FileByteStore, objectsPath } from '@heliup/node';
import { flag } from '../args.js';
import type { Cli } from '../context.js';
import { withLink } from '../context.js';
import { EXIT } from '../exit.js';
import { planRecords, renderPlan } from '../render/plan.js';
import { detectOnCable } from './detect.js';

export async function commandPlan(cli: Cli): Promise<number> {
  const detailed = flag(cli.args, 'detailed-exitcode');
  const fetching = flag(cli.args, 'fetch');

  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    const registry = await cli.openRegistry();
    // The plan is derived per device from (reading, intent) off the record;
    // the manifest is knowledge only (artifacts, compatible ranges).
    const job = planAircraftJob({
      detect,
      manifest: cli.manifest,
      library: registry.libraryEntries(),
    });

    const cache = artifactCache({
      home: cli.home,
      byteStore: new FileByteStore(objectsPath(cli.home)),
      ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
    });
    const cached = new Map<string, boolean>();
    for (const action of job.plan.actions) {
      if (action.artifact === undefined) continue;
      cached.set(action.id, await cache.isCached(action.artifact));
    }

    cli.out.heading(`Plan for ${detect.aircraft.name}`);
    const applied = detect.aircraft.appliedTemplate;
    cli.out.line(
      applied !== undefined
        ? `Template ${applied.templateId} applied ${applied.appliedAt.slice(0, 10)} — the plan ` +
            'derives from each device’s own intent.'
        : 'No template applied — heliup intends nothing, so nothing here can write. ' +
            '`heliup pin <template>` sets an intent on each device.',
    );
    cli.out.lines(renderPlan({ plan: job.plan, notes: job.notes, cached }));

    if (fetching) {
      cli.out.heading('Fetching artifacts');
      await fetchArtifacts(cli, job.plan.actions, cache, cached);
    }

    cli.out.line();
    cli.out.line('heliup wrote nothing. This command reads the aircraft and prints a plan;');
    cli.out.line('`heliup run` is the command that applies it.');
    for (const record of planRecords({ plan: job.plan, notes: job.notes, cached })) {
      cli.out.record(record);
    }

    if (!detailed) return EXIT.ok;
    return planHasChanges(job.plan) ? EXIT.changes : EXIT.ok;
  });
}

async function fetchArtifacts(
  cli: Cli,
  actions: readonly { id: string; artifact?: ArtifactRef }[],
  cache: ReturnType<typeof artifactCache>,
  cached: Map<string, boolean>,
): Promise<void> {
  const refs = actions.filter(
    (action): action is { id: string; artifact: ArtifactRef } => action.artifact !== undefined,
  );
  if (refs.length === 0) {
    cli.out.line('This plan resolves no artifacts, so there is nothing to fetch.');
    return;
  }
  for (const { id, artifact } of refs) {
    try {
      const bytes = await fetchVerifiedArtifact(artifact, cache.locate, cache.fetch);
      cached.set(id, true);
      cli.out.line(`${id}: ${bytes.length} bytes, sha256 verified against the manifest pin`);
    } catch (error) {
      // NOT fatal, and not a refusal either: a plan that could not fetch one
      // image is still a plan worth reading, and the failure belongs beside the
      // step it belongs to rather than replacing the whole report.
      cli.out.line(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
