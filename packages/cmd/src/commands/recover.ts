// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup recover` — the RECOVERY DOOR, for a board already in its DFU
 * bootloader. The terminal form of the app's `Firmware files → Recover a
 * board in DFU…`, driving the SAME `recoverBoardInDfu` flow; nothing here
 * decides anything about a helicopter.
 *
 * ## Why there is no serial link at the start
 *
 * The board this exists for cannot speak: a failed flash left it with no
 * firmware, or the operator forced BOOT0. So — unlike every other hardware
 * command — this one starts from the REGISTRY: the operator names which
 * aircraft the board is (`--aircraft`, or the only one), and the record
 * supplies the fc intent, the MCU target, the board configuration and
 * the snapshot heliup offers back afterwards. A board heliup has never met
 * has no record to recover FROM; the honest remedy is the Rotorflight
 * Configurator, and the refusal says so.
 *
 * ## The one gate, and the no-backup fact
 *
 * The image is the intent-installing baseline's artifact for the record's MCU
 * target,
 * fetched and hash-verified through this host's read-through cache, and the
 * board configuration goes through `applyBoardConfig` INSIDE the flow — the
 * same gate as every other path to `flashImage`. There is deliberately no
 * snapshot step: the board has no firmware to ask, the confirmation states
 * it in plain words, and what makes that survivable is the
 * snapshot-before-erase property of every ORDINARY flash — the settings
 * exist because the flash that failed captured them first.
 *
 * ## Exit codes, exactly
 *
 * Everything up to and including the confirmation refuses with `3` — nothing
 * written, run it again. Once the erase starts, any failure is `4`
 * ({@link RecoveryIncompleteError}): the board may hold a partial image,
 * which is exactly the state this door recovers from, so the message says to
 * run `heliup recover` again — while it stays plugged in, no BOOT0 needed.
 * A restore that goes wrong AFTER a verified flash is also `4`, never `3`.
 */

import {
  RecoveryCancelledError,
  RecoveryIncompleteError,
  completeRestore,
  prepareArtifact,
  recoverBoardInDfu,
  recoveryBoardConfigSource,
  restoreSettings,
  type RecoverySnapshotOffer,
} from '@heliup/flows';
import {
  baselineInstalling,
  intentFor,
  type ArtifactRef,
  type ResolvedBaseline,
  type SettingsSnapshot,
} from '@heliup/core';
import { artifactCache } from '@heliup/node';
import { stringOption } from '../args.js';
import type { Cli } from '../context.js';
import { openLinkWhenBack, resolveAircraft, resolveRecoverDfu } from '../context.js';
import { EXIT, PartialWrite, Refusal, type ExitCode } from '../exit.js';
import { renderArmingGate } from '../render/job.js';
import { ask, requireInteractive } from '../tty.js';
import { detectOnCable } from './detect.js';

/** The artifact's human name — same derivation as the app's queue items. */
function artifactName(artifact: ArtifactRef): string {
  const url = artifact.url ?? artifact.fetchFromVendorUrl;
  return url?.split('/').pop() ?? `sha256 ${artifact.sha256.slice(0, 12)}`;
}

function newestSnapshotWithDump(
  snapshots: readonly SettingsSnapshot[],
): SettingsSnapshot | undefined {
  return [...snapshots]
    .filter((snapshot) => snapshot.settingsDump !== undefined && snapshot.settingsDump.trim() !== '')
    .sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1))[0];
}

export async function commandRecover(cli: Cli): Promise<ExitCode> {
  // Before anything else — a scripted invocation must refuse with the
  // hardware untouched, and this command's hardware is a board mid-recovery.
  requireInteractive(cli.terminal, 'heliup recover');

  const registry = await cli.openRegistry();
  const aircraft = resolveAircraft(registry.listAircraft(), stringOption(cli.args, 'aircraft'));

  // The record supplies what the dead board cannot say for itself: whichever
  // shipped baseline INSTALLS the record's fc intent (the intent is the only
  // statement of what should be on a board that answers no MSP), else the
  // newest stable — the app's recoveryBaselineFor, same derivation.
  const fcIntent = intentFor(aircraft.intents, 'fc');
  const baseline: ResolvedBaseline | undefined =
    (fcIntent !== undefined
      ? baselineInstalling(
          cli.manifest,
          'rotorflight',
          fcIntent.version,
          fcIntent.kind === 'desired' ? fcIntent.templateId : undefined,
        )
      : undefined) ?? cli.manifest.latest('stable');
  const target = aircraft.hardwareTarget;
  if (baseline === undefined || target === undefined) {
    throw new Refusal(
      `heliup has never read ${aircraft.name}'s MCU target, so it cannot say which image ` +
        'this board takes.',
      'Recover the board with the Rotorflight Configurator, then ' +
        '`heliup detect` it once it is back.',
    );
  }
  const artifact = baseline.artifactFor('rotorflight', target);
  if (artifact === undefined) {
    throw new Refusal(
      `${baseline.id} pins no rotorflight image for ${target}, so there is nothing to write.`,
      'Apply a template that carries one, or use the Rotorflight Configurator.',
    );
  }

  // Adoption FIRST, before any question: either the bootloader is on the bus
  // or the operator has a physical step to do, and finding out costs nothing.
  const acquire = await resolveRecoverDfu(cli);
  let dfu;
  try {
    dfu = await acquire(`recovering ${aircraft.name} with ${artifactName(artifact)}`);
  } catch (error) {
    throw new Refusal(error instanceof Error ? error.message : String(error));
  }
  cli.out.line('found an STM32 DFU bootloader (0483:df11) on the USB bus.');

  const cache = artifactCache({
    home: cli.home,
    ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
  });

  // Fetched and verified BEFORE the confirmation, so the lines shown describe
  // bytes heliup actually holds — and a bad download refuses at cost zero.
  const flat = await prepareArtifact(artifact, {
    locate: cache.locate,
    fetchImpl: cache.fetch,
    label: `${baseline.id} image for ${target}`,
    onLog: (message) => cli.out.line(`  ${message}`),
  });

  const boardConfig = recoveryBoardConfigSource(aircraft, baseline);
  const snapshot = newestSnapshotWithDump(registry.listSnapshots(aircraft.id));
  const offer: RecoverySnapshotOffer | undefined =
    snapshot !== undefined
      ? {
          id: snapshot.id,
          takenAt: snapshot.takenAt,
          ...(snapshot.versions.rotorflight !== undefined
            ? { rotorflightVersion: snapshot.versions.rotorflight }
            : {}),
        }
      : undefined;

  try {
    await recoverBoardInDfu({
      image: { ...flat, label: artifactName(artifact), sha256: artifact.sha256 },
      ...(boardConfig !== undefined ? { boardConfig } : {}),
      locate: cache.locate,
      fetchImpl: cache.fetch,
      acquireDfu: async () => dfu,
      aircraftName: aircraft.name,
      ...(offer !== undefined ? { snapshot: offer } : {}),
      confirm: (lines) =>
        ask(cli.terminal, cli.out, {
          title: 'Recover a board in DFU — erase and write',
          detail: lines,
          needs: ['props off', 'flight pack disconnected'],
        }),
      onLog: (message) => cli.out.line(`  ${message}`),
    });
  } catch (error) {
    if (error instanceof RecoveryCancelledError) {
      throw new Refusal(
        `recovery ${error.message}.`,
        'The board is still in its DFU bootloader, untouched. Run this again when ready.',
      );
    }
    if (error instanceof RecoveryIncompleteError) throw new PartialWrite(error.message);
    throw error;
  }
  cli.out.line('write complete — the board is rebooting into the written firmware.');

  return offerRestore(cli, aircraft.id, snapshot);
}

/**
 * The door's second half: the recovered board is up and running defaults;
 * put its settings back. Every path that does not restore returns `ok` WITH
 * ITS REASON PRINTED — the flash above is already complete and verified, and
 * an exit code that called it a failure would be the lie the browser's
 * cancelled-chooser bug taught this project about.
 */
async function offerRestore(
  cli: Cli,
  aircraftId: string,
  snapshot: SettingsSnapshot | undefined,
): Promise<ExitCode> {
  if (snapshot?.settingsDump === undefined) {
    cli.out.line(
      'no stored snapshot for this aircraft — the board is on defaults. Restore settings ' +
        'from your own backup, or configure it in the Rotorflight Configurator.',
    );
    return EXIT.ok;
  }

  try {
    // Phase one: the board back from manifestation — verify it IS the named
    // aircraft, ask, replay the dump. The restore's save reboots the FC, so
    // this link is dead the moment it succeeds.
    const restored = await (async (): Promise<
      { report: Awaited<ReturnType<typeof restoreSettings>> } | undefined
    > => {
      const link = await openLinkWhenBack(cli, 'flash complete');
      try {
        const { detect } = await detectOnCable(cli, { transport: link.transport });
        if (detect.aircraft.id !== aircraftId) {
          // Another helicopter's servo trims and swashplate geometry. The
          // flash was this board's own image; the SETTINGS must not be
          // guessed.
          cli.out.line(
            `the board that came back is ${detect.aircraft.name} (${detect.aircraft.id}), not ` +
              'the aircraft this recovery named — settings NOT restored.',
          );
          return undefined;
        }
        const yes = await ask(cli.terminal, cli.out, {
          title: `Restore settings from ${snapshot.id}?`,
          detail: [
            'The recovered board is running defaults. The newest stored snapshot puts its ' +
              'configuration back; arming stays withheld until every rejection is settled.',
            `Snapshot ${snapshot.id}, taken ${snapshot.takenAt}` +
              (snapshot.versions.rotorflight !== undefined
                ? ` (Rotorflight ${snapshot.versions.rotorflight})`
                : ''),
          ],
        });
        if (!yes) {
          cli.out.line(
            'settings not restored — the board is on defaults. `heliup rollback` can do it later.',
          );
          return undefined;
        }
        const report = await restoreSettings({
          transport: link.transport,
          dump: snapshot.settingsDump!,
          ...(detect.aircraft.stm32Uid !== undefined
            ? {
                accCalibration: {
                  stm32Uid: detect.aircraft.stm32Uid,
                  firmwareVersion: detect.identity.fcVersion,
                },
              }
            : {}),
          onLog: (message) => cli.out.line(`  ${message}`),
        });
        cli.out.line(
          `restore committed: ${report.errors.length} rejected, arming withheld ` +
            `(${report.heldBack.length} line(s)). The FC is rebooting after the save.`,
        );
        return { report };
      } finally {
        // Dead after a successful restore save, live after a no — abandon
        // covers both without touching a rebooting device.
        link.abandon();
      }
    })();
    if (restored === undefined) return EXIT.ok;
    const { report } = restored;

    if (report.errors.length === 0 && report.heldBack.length > 0) {
      // Nothing to settle, so completing is the gate's own green path — the
      // same auto-completion the web app performs — not a way past it. The
      // completion save reboots the FC once more, over a fresh link.
      const link = await openLinkWhenBack(cli, 'restore saved');
      try {
        const completed = await completeRestore({
          transport: link.transport,
          armingLines: report.heldBack,
          fixes: [],
          unresolvedCount: 0,
        });
        cli.out.line(
          completed.errors.length === 0
            ? 'arming re-enabled and saved — restore complete. The FC is rebooting.'
            : `completion finished with ${completed.errors.length} rejected line(s).`,
        );
      } finally {
        link.abandon();
      }
    } else if (report.errors.length > 0) {
      cli.out.heading('This aircraft CANNOT ARM');
      cli.out.lines(renderArmingGate(report));
      cli.out.record({
        type: 'arming-gate',
        aircraftId,
        rejected: report.errors.length,
        heldBack: report.heldBack.length,
        canArm: false,
      });
    }
  } catch (error) {
    // The FLASH is done and verified; a restore that could not run does not
    // un-write it. Say exactly what happened and leave the exit honest: the
    // aircraft is on defaults, which heliup DID choose, so this is not `4`.
    cli.out.problem(
      `the settings restore did not run: ${error instanceof Error ? error.message : String(error)}. ` +
        'The board is flashed and on defaults — `heliup rollback` or the web app can restore it.',
    );
  }
  return EXIT.ok;
}
