// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup rollback <snapshot-id>` — the app's **Put it back**.
 *
 * The half of the founding brief's differentiator that nothing else on the
 * market does: a helicopter moved BACK to a known-good set of versions AND its
 * settings AND, when it applies, its suite, as a unit. The machinery is
 * identical to an upgrade — a different planner call and the same executor —
 * which is exactly why the engine was built this way.
 *
 * ## The refusal on a mismatched snapshot is INFORMATION, not a missing command
 *
 * `ResolvedBaseline.artifactFor` has no version dimension: it answers "this
 * baseline's image for this MCU", so asking a baseline for an artifact never
 * checks that the baseline installs the version you wanted. A snapshot whose
 * `baselineId` and whose `versions` came from opposite sides of an upgrade
 * therefore resolved the WRONG FIRMWARE silently — a rollback naming 4.5.1
 * carrying the 4.6.0 image, which would mass erase the FC, write 4.6.0, fail
 * `verify('4.5.1')` and then SKIP the settings restore as a failed dependency.
 * A wiped board on defaults with nothing put back.
 *
 * `planRollback` catches that (`artifact-mismatch` + `artifact-missing`), which
 * arrives here as a blocker and therefore as exit 3 with the reason printed.
 * The subcommand exists and refuses; it does not quietly not exist. A refusal
 * is information, and a missing command is a bug the operator will report.
 *
 * The `--aircraft` selector is the same one `snapshot` takes, and the snapshot
 * must belong to the aircraft ON THE CABLE — restoring one helicopter's
 * swashplate geometry onto another is the worst thing this command could do,
 * and an id prefix is an easy way to ask for it by accident.
 */

import type { SettingsSnapshot } from '@heliup/core';
import { stringOption } from '../args.js';
import type { Cli } from '../context.js';
import { withSession } from '../context.js';
import { CommandError, Refusal, type ExitCode } from '../exit.js';
import { requireInteractive } from '../tty.js';
import { parseSelection, runJobOnCable } from './run.js';

export async function commandRollback(cli: Cli): Promise<number> {
  requireInteractive(cli.terminal, 'heliup rollback');
  const [snapshotId] = cli.args.rest;
  if (snapshotId === undefined) {
    throw new CommandError(
      'heliup rollback needs the snapshot to put back — see `heliup snapshot list`.',
    );
  }
  const selection = parseSelection(stringOption(cli.args, 'only'));
  const escImagePath = stringOption(cli.args, 'esc-image');

  return withSession(cli, async (handle): Promise<ExitCode> => {
    const registry = await cli.openRegistry();
    // Resolved against the aircraft ON THE CABLE rather than a `--aircraft`
    // selector: a rollback writes to the board in front of the operator, so the
    // snapshot has to be that board's. `withSession` has already opened the
    // link, and `runJobOnCable` detects on it — but the snapshot must be found
    // BEFORE the job, because a bad id is a refusal with nothing written.
    const aircraft = registry
      .listAircraft()
      .find((entry) => registry.listSnapshots(entry.id).some((s) => s.id === snapshotId));
    if (aircraft === undefined) {
      throw new CommandError(
        `heliup has no snapshot "${snapshotId}". \`heliup snapshot list\` shows what it has.`,
      );
    }
    const snapshot = registry
      .listSnapshots(aircraft.id)
      .find((entry) => entry.id === snapshotId) as SettingsSnapshot;

    cli.out.heading(`Putting ${aircraft.name} back to ${snapshot.id}`);
    cli.out.line(
      `Taken ${snapshot.takenAt}, recording ` +
        `${Object.entries(snapshot.versions)
          .map(([component, version]) => `${component} ${version}`)
          .join(' · ')}.`,
    );
    if (snapshot.origin === 'import' && snapshot.identityVerified !== true) {
      // Recorded at import precisely so it reappears at the moment it would be
      // written to a helicopter.
      cli.out.line(
        'IMPORTED AND UNVERIFIED — this file’s mcu_id never matched an aircraft, so these may ' +
          'be another helicopter’s servo trims and swashplate geometry.',
      );
    }

    return runJobOnCable(cli, handle, {
      selection,
      escImagePath,
      plan: (runner, session) => {
        if (session.aircraftId !== aircraft.id) {
          // The board on the cable is not the one this snapshot came off.
          throw new Refusal(
            `snapshot ${snapshot.id} was taken from ${aircraft.name} (${aircraft.id}), and the ` +
              `aircraft on this cable is ${session.aircraftId}.`,
            'Nothing was written. Connect the helicopter this snapshot belongs to — an aircraft ' +
              'id is the STM32 96-bit uid, so it is the board itself.',
          );
        }
        return runner.rollback(session, snapshot);
      },
      heading: (name) => `Rollback plan for ${name}`,
    });
  });
}
