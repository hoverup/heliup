// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup snapshot` — the aircraft's own settings, which have no upstream.
 *
 * A flight controller's `diff all` is DEVICE source-of-truth: there is no
 * version to resolve and nowhere to fetch it from, so heliup can never
 * "update" it and the only protection it has is a backup. That is why a
 * read-only slice still ships this command. A model or a config is years of
 * setup that exists nowhere else, and losing it is the worst data loss a heliup
 * user can suffer.
 *
 * ## `capture` touches the flight controller, and says so twice
 *
 * Reading the dump means entering the Rotorflight CLI, and LEAVING THE CLI
 * REBOOTS THE BOARD (`CliSession.exit`). Nothing is written to the FC — `diff
 * all` is a read — but the link is gone afterwards and the board re-enumerates
 * over USB. That cost is stated in the help and again in the output, before and
 * after, because a command that silently reboots a flight controller is a
 * command an operator cannot plan around.
 *
 * heliup does NOT replay `batch start`/`batch end` and does not restore
 * anything here; `restoreDump` and its arming gate are in the write half, which
 * this build does not have.
 */

import { captureSettingsSnapshot, exportFileBody, exportFileName } from '@heliup/flows';
import type { SettingsSnapshot } from '@heliup/core';
import { writeFile } from 'node:fs/promises';
import { stringOption } from '../args.js';
import type { Cli } from '../context.js';
import { resolveAircraft, withLink } from '../context.js';
import { CommandError, Refusal } from '../exit.js';
import { pairs } from '../render/text.js';
import { detectOnCable } from './detect.js';

const SUBCOMMANDS = ['capture', 'list', 'show', 'export'] as const;

export async function commandSnapshot(cli: Cli): Promise<number> {
  const [sub, ...rest] = cli.args.rest;
  switch (sub) {
    case undefined:
    case 'list':
      return list(cli);
    case 'capture':
      return capture(cli);
    case 'show':
      return show(cli, rest[0]);
    case 'export':
      return exportOne(cli, rest[0]);
    default:
      throw new CommandError(
        `heliup snapshot has no subcommand "${sub}". It has ${SUBCOMMANDS.join(', ')}.`,
      );
  }
}

async function capture(cli: Cli): Promise<number> {
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    const registry = await cli.openRegistry();
    cli.out.line(
      `Reading ${detect.aircraft.name}'s settings through the Rotorflight CLI. Leaving the CLI ` +
        'REBOOTS the flight controller, so this link will be gone when it finishes — that is ' +
        'expected, and nothing is written to the board.',
    );
    const snapshot = await captureSettingsSnapshot({
      transport: link.transport,
      registry,
      aircraftId: detect.aircraft.id,
      manifest: cli.manifest,
    });
    // The FC is rebooting. Walk away from the port rather than closing it —
    // see NodeSerialTransport.abandon for what is and is not known about that
    // under node.
    link.abandon();
    cli.out.heading('Captured');
    cli.out.lines(describeSnapshot(snapshot, detect.aircraft.name));
    cli.out.line();
    cli.out.line('The flight controller has rebooted and is re-enumerating over USB.');
    if (snapshot.baselineId === undefined) {
      // A snapshot with no baseline is safe and useless: a rollback has nothing
      // to resolve an image from.
      cli.out.line(
        'No baseline describes what this aircraft is running, so this snapshot records its ' +
          'settings but cannot be used as a firmware rollback target.',
      );
    }
    cli.out.record(snapshotRecord(snapshot, detect.aircraft.id, { withDump: false }));
    return 0;
  });
}

async function list(cli: Cli): Promise<number> {
  const registry = await cli.openRegistry();
  const aircraft = resolveAircraft(registry.listAircraft(), stringOption(cli.args, 'aircraft'));
  const snapshots = registry.listSnapshots(aircraft.id);
  cli.out.heading(`Snapshots of ${aircraft.name}`);
  if (snapshots.length === 0) {
    cli.out.line('None. `heliup snapshot capture` takes one — it reboots the flight controller.');
  }
  for (const snapshot of snapshots) {
    cli.out.line();
    cli.out.lines(describeSnapshot(snapshot, aircraft.name));
    cli.out.record(snapshotRecord(snapshot, aircraft.id, { withDump: false }));
  }
  return 0;
}

async function show(cli: Cli, id: string | undefined): Promise<number> {
  const { aircraft, snapshot } = await find(cli, id);
  cli.out.heading(`Snapshot ${snapshot.id}`);
  cli.out.lines(describeSnapshot(snapshot, aircraft.name));
  cli.out.heading('Settings dump');
  cli.out.lines((snapshot.settingsDump ?? '').split('\n'));
  cli.out.record(snapshotRecord(snapshot, aircraft.id, { withDump: true }));
  return 0;
}

/**
 * The dump itself, on stdout in BOTH modes.
 *
 * The deliberate exception to this binary's stream rule: `heliup snapshot
 * export ID > config.txt` has to produce the file and not a description of it,
 * so the commentary goes to stderr whatever `--json` says.
 */
async function exportOne(cli: Cli, id: string | undefined): Promise<number> {
  const { aircraft, snapshot } = await find(cli, id);
  const body = exportFileBody(snapshot, aircraft.name);
  const out = stringOption(cli.args, 'out');
  if (out !== undefined) {
    await writeFile(out, body, 'utf8');
    cli.out.problem(`wrote ${out} (${body.length} bytes)`);
  } else {
    cli.out.payload(body);
    cli.out.problem(`suggested file name: ${exportFileName(snapshot, aircraft.name)}`);
  }
  return 0;
}

async function find(
  cli: Cli,
  id: string | undefined,
): Promise<{ aircraft: { id: string; name: string }; snapshot: SettingsSnapshot }> {
  if (id === undefined) {
    throw new CommandError('this subcommand needs a snapshot id — see `heliup snapshot list`.');
  }
  const registry = await cli.openRegistry();
  const aircraft = resolveAircraft(registry.listAircraft(), stringOption(cli.args, 'aircraft'));
  const matches = registry.listSnapshots(aircraft.id).filter((snapshot) => snapshot.id === id);
  const exact = matches[0];
  if (exact !== undefined) return { aircraft, snapshot: exact };
  const prefixed = registry.listSnapshots(aircraft.id).filter((s) => s.id.startsWith(id));
  if (prefixed.length === 1) return { aircraft, snapshot: prefixed[0]! };
  if (prefixed.length > 1) {
    throw new Refusal(
      `"${id}" matches ${prefixed.length} of ${aircraft.name}'s snapshots.`,
      `Use a full id: ${prefixed.map((snapshot) => snapshot.id).join(', ')}`,
    );
  }
  throw new CommandError(`${aircraft.name} has no snapshot "${id}".`);
}

function describeSnapshot(snapshot: SettingsSnapshot, aircraftName: string): string[] {
  const versions = Object.entries(snapshot.versions)
    .map(([component, version]) => `${component} ${version}`)
    .join(' · ');
  return pairs([
    ['id', snapshot.id],
    ['aircraft', aircraftName],
    ['taken', snapshot.takenAt],
    ['origin', snapshot.origin ?? 'capture'],
    // An imported dump whose identity did not match is another helicopter's
    // servo trims and swashplate geometry. The warning is recorded at import
    // precisely so it reappears wherever the snapshot does.
    [
      'identity',
      snapshot.origin === 'import'
        ? snapshot.identityVerified === true
          ? 'the file matched this aircraft'
          : 'IMPORTED AND UNVERIFIED — this may be another helicopter’s settings'
        : 'read from this aircraft',
    ],
    ['baseline', snapshot.baselineId ?? 'none describes these versions'],
    ['versions', versions === '' ? 'none recorded' : versions],
    ['dump', `${(snapshot.settingsDump ?? '').split('\n').length} lines`],
    ['note', snapshot.note ?? 'none'],
  ]);
}

function snapshotRecord(
  snapshot: SettingsSnapshot,
  aircraftId: string,
  options: { withDump: boolean },
): Record<string, unknown> {
  return {
    type: 'snapshot',
    id: snapshot.id,
    aircraftId,
    takenAt: snapshot.takenAt,
    origin: snapshot.origin ?? 'capture',
    identityVerified: snapshot.identityVerified ?? null,
    baselineId: snapshot.baselineId ?? null,
    versions: snapshot.versions,
    note: snapshot.note ?? null,
    settingsDump: options.withDump ? (snapshot.settingsDump ?? null) : null,
  };
}
