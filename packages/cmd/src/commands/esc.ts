// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup esc` — the SINGLE-DEVICE writes, which is a different rule from a
 * job.
 *
 * `docs/ui-flows.md` §2.3 states it exactly, and it is not "one write button in
 * the app": **a multi-device operation with a dependency closure starts only in
 * the run bar; a single-device operation starts only on that device.** A
 * byte-exact ESC firmware restore is not a baseline operation — there is no
 * closure, nothing else moves, and the bytes came off this very ESC — so it
 * belongs here and not in `heliup run`. Blending them would put a plan behind a
 * device control, which is a closure nobody scoped.
 *
 * Every one of these calls a flow. `updateAircraftEsc` and `restoreAircraftEsc`
 * hold the whole safety envelope and none of it is re-made here:
 *
 *  - **The pack is read AT THE MOMENT passthrough is entered**
 *    (`enterPassthroughSamplingPack`), on the MSP client the flow already
 *    holds, microseconds before `MSP_SET_PASSTHROUGH` stops the FC answering.
 *    There is no `--battery`, no cached reading and no way for this file to
 *    supply one: a third way to answer that question was a third way to get it
 *    wrong, and it has been got wrong on real hardware twice.
 *  - **Never a flash without a successful backup.** `updateEscFirmware` takes a
 *    byte-exact copy of the application region first and treats a failed save
 *    as a reason not to flash at all.
 *  - **The write refuses to START below the cell floor**, rather than aborting
 *    a half-written ESC to save a pack.
 *  - **The settings page is read before and after** and reported: a flash that
 *    silently changed motor direction or timing is a crash on a heli's tail
 *    motor, not a cosmetic bug.
 *
 * ## A REPLUG MEANS THE FLIGHT BATTERY TOO
 *
 * Every instruction printed here says so. The FC is powered from the pack as
 * well as from USB, so pulling the USB cable alone does not reset it: it keeps
 * running and never leaves passthrough, whose only exit is a reboot. heliup's
 * own instructions said "unplug and replug USB" and would then wait forever for
 * a board that was working perfectly. This bites HARDEST here, where a pack is
 * not optional in the first place.
 */

import {
  Am32BackupError,
  Am32BatteryError,
  Am32ImageAddressError,
  Am32NotConfirmedError,
} from '@heliup/upstream';
import {
  EscBackupMismatchError,
  restoreAircraftEsc,
  restoreAircraftEscSettings,
  updateAircraftEsc,
  type EscUpdateOutcome,
} from '@heliup/flows';
import type { StoredEscBackup } from '@heliup/flows';
import { flag, stringOption } from '../args.js';
import type { Cli, LinkHandle } from '../context.js';
import { withLink } from '../context.js';
import { CommandError, PartialWrite, Refusal } from '../exit.js';
import { loadEscImage } from '../escImage.js';
import { pairs, wrap } from '../render/text.js';
import { ask, attest, requireInteractive } from '../tty.js';
import { detectOnCable } from './detect.js';

const SUBCOMMANDS = ['update', 'restore', 'backups'] as const;

/**
 * The errors `updateEscFirmware` raises BEFORE it erases anything.
 *
 * Identified by TYPE and not by message text. All four are thrown in steps 1-4
 * — the pack gate, the image's address, the backup read and store, the
 * operator's yes — and step 5 is the first that touches flash. A fifth error
 * class appearing upstream therefore defaults to "heliup cannot say", which is
 * the safe direction: a new refusal reported as a partial write costs a
 * needless re-scan, a new partial write reported as a refusal costs a flight.
 */
function isEscRefusal(error: unknown): error is Error {
  return (
    error instanceof Am32BatteryError ||
    error instanceof Am32NotConfirmedError ||
    error instanceof Am32ImageAddressError ||
    error instanceof Am32BackupError ||
    error instanceof EscBackupMismatchError
  );
}

/**
 * ONE LINE, AND ONLY THE PART THAT IS AN INSTRUCTION.
 *
 * Four lines stood at the head of every ESC command: that a pack is needed
 * (which the confirmation states, as `needs: ['flight battery']`, at the click
 * that charges it), and that a replug means the battery too (which is the part
 * that saves an operator waiting forever for a board that never resets — the
 * one sentence here that changes what somebody DOES).
 *
 * The rule is the codebase's own: costs stay where the click is decided,
 * mechanism moves to the act that needs it. Kept because it is an instruction,
 * shortened because it was wallpaper.
 */
const REPLUG = ['A replug here means USB AND the flight battery — the FC runs off both.'];

export async function commandEsc(cli: Cli): Promise<number> {
  const [sub, ...rest] = cli.args.rest;
  switch (sub) {
    case 'backups':
      return listBackups(cli);
    case 'update':
      return update(cli);
    case 'restore':
      return restore(cli, rest[0]);
    case undefined:
      throw new CommandError(
        `heliup esc needs a subcommand: ${SUBCOMMANDS.join(', ')}. ` +
          'To READ the ESCs without writing, use `heliup scan esc`.',
      );
    default:
      throw new CommandError(
        `heliup esc has no subcommand "${sub}". It has ${SUBCOMMANDS.join(', ')}.`,
      );
  }
}

/** Which motor output. Never guessed: 0 is the main and 1 is a heli's tail. */
function escIndexOf(cli: Cli): number {
  const raw = stringOption(cli.args, 'esc');
  if (raw === undefined) {
    throw new Refusal(
      'heliup will not guess which ESC to write to.',
      'Say which with --esc N (0 is the first motor output). `heliup scan esc` shows what is ' +
        'on each one. Nothing was written.',
    );
  }
  const index = Number(raw);
  if (!Number.isInteger(index) || index < 0) {
    throw new CommandError(`--esc must be a motor output index, not "${raw}"`);
  }
  return index;
}

async function listBackups(cli: Cli): Promise<number> {
  const registry = await cli.openRegistry();
  const store = cli.escBackups();
  cli.out.heading('ESC firmware backups');
  let any = false;
  for (const aircraft of registry.listAircraft()) {
    for (const backup of await store.list(aircraft.id)) {
      any = true;
      cli.out.line();
      cli.out.lines(
        pairs([
          ['id', backup.id],
          ['aircraft', `${aircraft.name} (${aircraft.id})`],
          ['esc', String(backup.escIndex)],
          ['taken', backup.takenAt],
          ['name', backup.escName ?? 'not read'],
          ['version', backup.version ?? 'not known'],
          ['bytes', String(backup.application.length)],
          ['sha256', backup.sha256],
        ]),
      );
      cli.out.record({
        type: 'esc-backup',
        id: backup.id,
        aircraftId: backup.aircraftId,
        escIndex: backup.escIndex,
        takenAt: backup.takenAt,
        escName: backup.escName ?? null,
        version: backup.version ?? null,
        bytes: backup.application.length,
        sha256: backup.sha256,
      });
    }
  }
  if (!any) {
    cli.out.line(
      'None. heliup takes one automatically before every ESC write, so this fills itself.',
    );
  }
  return 0;
}

async function update(cli: Cli): Promise<number> {
  requireInteractive(cli.terminal, 'heliup esc update');
  const path = stringOption(cli.args, 'image');
  if (path === undefined) {
    throw new CommandError(
      'heliup esc update needs --image FILE. heliup vendors no AM32 builds — see ' +
        'docs/firmware-acquisition.md — so the firmware is a file you name.',
    );
  }
  const escIndex = escIndexOf(cli);
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    const image = await loadEscImage(path, escIndex, cli.manifest);
    cli.out.heading(`Writing ESC ${escIndex} on ${detect.aircraft.name}`);
    cli.out.lines(REPLUG);
    cli.out.line();
    cli.out.lines(
      pairs([
        ['image', image.path],
        [
          'bytes',
          `${image.image.length} → ${
            image.startAddress === undefined
              ? 'the variant’s own firmware start, read off the ESC'
              : `0x${image.startAddress.toString(16)}`
          }`,
        ],
        ['version', `${image.version ?? 'not known'} · ${image.versionSource}`],
      ]),
    );

    return runEscWrite(cli, link, detect.aircraft.id, async () =>
      updateAircraftEsc({
        transport: link.transport,
        aircraftId: detect.aircraft.id,
        escIndex,
        image: image.image,
        ...(image.startAddress !== undefined ? { imageStartAddress: image.startAddress } : {}),
        backups: cli.escBackups(),
        ...(image.version !== undefined ? { version: image.version } : {}),
        journal: { registry: await cli.openRegistry() },
        confirm: async (lines) =>
          ask(cli.terminal, cli.out, {
            title: `Flash ESC ${escIndex}?`,
            detail: lines,
            needs: ['flight battery'],
          }),
        confirmUnmeasuredPack: async (reason) => attest(cli.terminal, cli.out, reason),
        onLog: (message) => cli.out.line(`  ${message}`),
        onProgress: escProgress(cli),
      }),
    );
  });
}

/**
 * Bytes as they go down the wire, every 8 KB.
 *
 * ONE reporter for every ESC write, because this was written inline at the
 * update's call site and the restore's call site did not have it — so a
 * 27 KB restore printed nothing at all between "Agreed." and the verify,
 * roughly forty silent seconds (bench, 2026-08-07). Silence is worst on
 * exactly that path: a restore is what somebody runs when a write has
 * already gone wrong, and a progress line is how they tell a working flash
 * from a hung one before reaching for the pack.
 */
function escProgress(cli: Cli): (written: number, total: number) => void {
  return (written, total) => {
    if (written % 8192 === 0 || written === total) {
      cli.out.line(`  ${written} / ${total} bytes`);
    }
  };
}

async function restore(cli: Cli, backupId: string | undefined): Promise<number> {
  requireInteractive(cli.terminal, 'heliup esc restore');
  if (backupId === undefined) {
    throw new CommandError(
      'heliup esc restore needs a backup id — see `heliup esc backups`.',
    );
  }
  const settingsOnly = flag(cli.args, 'settings');
  const backup = await cli.escBackups().get(backupId);
  if (backup === undefined) {
    throw new CommandError(`heliup has no ESC backup "${backupId}".`);
  }
  // The backup knows which ESC it came off, and `restoreAircraftEsc` refuses a
  // mismatch — so `--esc` is an override to be checked, never the source.
  const requested = stringOption(cli.args, 'esc');
  if (requested !== undefined && !/^\d+$/.test(requested)) {
    throw new CommandError(`--esc must be a motor output index, not "${requested}"`);
  }
  const escIndex = requested === undefined ? backup.escIndex : Number(requested);
  if (escIndex !== backup.escIndex) {
    throw new Refusal(
      `that backup was taken from ESC ${backup.escIndex} and --esc says ${escIndex}.`,
      'The two ESCs on a helicopter are a main and a tail. Nothing was written.',
    );
  }

  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    if (backup.aircraftId !== detect.aircraft.id) {
      throw new Refusal(
        `that backup was taken from aircraft ${backup.aircraftId} and this cable has ` +
          `${detect.aircraft.id}.`,
        'Nothing was written.',
      );
    }
    cli.out.heading(
      settingsOnly
        ? `Restoring ESC ${escIndex}'s SETTINGS PAGE on ${detect.aircraft.name}`
        : `Restoring ESC ${escIndex}'s firmware on ${detect.aircraft.name}`,
    );
    cli.out.lines(REPLUG);
    cli.out.line();
    cli.out.lines(describeBackup(backup, settingsOnly));

    if (settingsOnly) {
      // A DIFFERENT OPERATION from a firmware restore, deliberately kept apart.
      // Firmware changes what code runs and is verified byte for byte; the
      // settings page changes HOW A MOTOR BEHAVES — direction, timing, the CAN
      // identity — and a silently wrong direction on a heli's tail is a crash.
      const outcome = await restoreAircraftEscSettings({
        transport: link.transport,
        escIndex,
        page: backup.settings,
        journal: {
          registry: await cli.openRegistry(),
          aircraftId: detect.aircraft.id,
          note: `restored settings page from backup ${backup.id}`,
        },
        confirm: async (lines) =>
          ask(cli.terminal, cli.out, {
            title: `Write ESC ${escIndex}'s settings page?`,
            detail: lines,
            needs: ['flight battery'],
          }),
        onLog: (message) => cli.out.line(`  ${message}`),
      });
      cli.out.lines(
        pairs([
          ['bytes written', String(outcome.bytesWritten)],
          ['read back', outcome.verified ? 'matched' : 'DID NOT MATCH'],
        ]),
      );
      cli.out.record({
        type: 'esc-settings-restore',
        aircraftId: detect.aircraft.id,
        escIndex,
        backupId: backup.id,
        bytesWritten: outcome.bytesWritten,
        verified: outcome.verified,
      });
      if (!outcome.verified) {
        throw new PartialWrite(
          `the settings page heliup wrote to ESC ${escIndex} did not read back the same.`,
          'Read it again before flying. This is not a refusal — bytes were written.',
        );
      }
      return 0;
    }

    return runEscWrite(cli, link, detect.aircraft.id, async () =>
      restoreAircraftEsc({
        transport: link.transport,
        aircraftId: detect.aircraft.id,
        escIndex,
        backup,
        backups: cli.escBackups(),
        journal: { registry: await cli.openRegistry() },
        confirm: async (lines) =>
          ask(cli.terminal, cli.out, {
            title: `Restore ESC ${escIndex}'s firmware?`,
            detail: lines,
            needs: ['flight battery'],
          }),
        confirmUnmeasuredPack: async (reason) => attest(cli.terminal, cli.out, reason),
        onLog: (message) => cli.out.line(`  ${message}`),
        onProgress: escProgress(cli),
      }),
    );
  });
}

function describeBackup(backup: StoredEscBackup, settingsOnly: boolean): string[] {
  return [
    ...pairs([
      ['backup', `${backup.id} · ESC ${backup.escIndex}`],
      ['taken', backup.takenAt],
      ...(backup.escName !== undefined
        ? ([['name', backup.escName]] as [string, string][])
        : []),
      ['version', backup.version ?? 'not known'],
      [
        'writing',
        settingsOnly
          ? `${backup.settings.length} bytes · the settings page only`
          : `${backup.application.length} bytes · the application region only`,
      ],
      ['sha256', backup.sha256],
    ]),
    '',
    // What the operation does NOT touch, in a sentence of its own rather than
    // crammed into the value beside the byte count — and for the settings page,
    // what those bytes MEAN, which is the thing worth reading twice.
    ...wrap(
      settingsOnly
        ? 'The settings page is motor direction, timing, the startup tune and the CAN identity. ' +
            'The firmware is not touched.'
        : 'The application region is the firmware. The settings page is not touched.',
      78,
    ),
  ];
}

/**
 * Run an ESC write and turn its outcome into an exit code.
 *
 * The three facts the flow reports are three separate claims and they are
 * printed as three. `reset` false is the one that is NOT a failure: the reset
 * is what makes the ESC leave its bootloader and it comes LAST, after the image
 * is written AND verified, so a failed reset means a good flash that needs a
 * power cycle. heliup shipped reset-before-verify once and reported its first
 * complete hardware flash as a failure.
 */
async function runEscWrite(
  cli: Cli,
  link: LinkHandle,
  aircraftId: string,
  write: () => Promise<EscUpdateOutcome>,
): Promise<number> {
  let outcome: EscUpdateOutcome;
  try {
    outcome = await write();
  } catch (error) {
    // THE FOUR ERRORS THAT ARE REFUSALS, and they are not guessed at from the
    // message: `updateEscFirmware` raises all four BEFORE step 5, which is the
    // first thing that erases anything. A flat pack, an image that would land
    // outside the application region, a backup that could not be read or
    // stored, a plan the operator declined — in every one of them the ESC has
    // been read and nothing else, so "nothing was written" is literally true.
    //
    // Anything ELSE reached the write loop, or might have. heliup does not get
    // to claim a device is untouched on a maybe, so it says exit 4 and asks for
    // a re-read. That is the whole reason 4 exists.
    if (isEscRefusal(error)) {
      throw new Refusal(
        error.message,
        'Nothing was written to the ESC — heliup refuses before the first erase, never part ' +
          'way through one.',
      );
    }
    throw new PartialWrite(
      `the ESC write stopped: ${error instanceof Error ? error.message : String(error)}`,
      'heliup cannot say from here whether anything reached the ESC. Replug USB AND the flight ' +
        'battery, then run `heliup scan esc` before flying.',
    );
  }

  // A VALUE, THEN ITS CAVEAT — never a paragraph inside a cell. Each row
  // states what happened in a few words; the qualifications that matter are
  // gathered below, once, where they read as guidance rather than as part of
  // a value. The bench called the old block "a dog's breakfast": four cells
  // carrying whole sentences, then a fifth paragraph after them.
  cli.out.heading('Result');
  cli.out.lines(
    pairs([
      ['backup', outcome.backupId === '' ? 'none taken' : outcome.backupId],
      ['read back', outcome.verified ? 'matched byte for byte' : 'DID NOT MATCH'],
      ['settings page', outcome.settingsIntact ? 'unchanged' : 'CHANGED — see below'],
      ['reset', outcome.reset ? 'sent' : 'NOT sent — see below'],
    ]),
  );
  cli.out.line();
  const caveats: string[] = [];
  if (outcome.verified) {
    caveats.push(
      'The read-back happened inside the same 4-way session — the flash checking its own ' +
        'work, not an independent read.',
    );
  }
  if (!outcome.settingsIntact) {
    caveats.push(
      'THE SETTINGS PAGE CHANGED. Motor direction and timing live there; do not fly until ' +
        'you have checked them.',
    );
  }
  if (!outcome.reset) {
    caveats.push(
      'The reset was NOT sent. The image is written and verified; power-cycle the aircraft ' +
        '(USB AND the flight battery) to run it.',
    );
  }
  caveats.push(
    'Next: power-cycle, then `heliup scan esc`. Only the running firmware stamps its version ' +
      'into the settings page, so the version changing there is the one reading in the whole ' +
      'ESC path that says the firmware is ALIVE rather than merely present.',
  );
  for (const caveat of caveats) cli.out.lines(wrap(caveat, 78));
  cli.out.record({
    type: 'esc-write',
    aircraftId,
    escIndex: outcome.escIndex,
    backupId: outcome.backupId === '' ? null : outcome.backupId,
    verified: outcome.verified,
    settingsIntact: outcome.settingsIntact,
    reset: outcome.reset,
  });
  // The link went to the 4-way interface and the flow left it; the FC is
  // speaking MSP again, but nothing here needs it, and a close on a device that
  // may be mid-reset is the thing to avoid.
  link.abandon();

  if (!outcome.verified || !outcome.settingsIntact) {
    throw new PartialWrite(
      !outcome.verified
        ? `ESC ${outcome.escIndex} did not read back what heliup wrote.`
        : `ESC ${outcome.escIndex}'s settings page changed during the flash.`,
      `The backup is ${outcome.backupId || 'not available'} — \`heliup esc restore <id>\` puts ` +
        'it back. Do not fly this aircraft.',
    );
  }
  return 0;
}
