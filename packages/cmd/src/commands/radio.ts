// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup radio` — the handset's card: read it, and sync the Lua suite onto it.
 *
 * ## THE RADIO IS READ OVER USB, NOT BY PULLING ITS CARD
 *
 * A TX15S has no removable card: the handset goes into USB storage mode and
 * appears as a drive. heliup's own copy said "take it out of the handset" once
 * and sent an operator looking for a slot that is not there, so `--volume`
 * names a MOUNT POINT and the help says so.
 *
 * ## A radio is pinned in its own right
 *
 * `Radio.pinnedBaselineId` is the same field as an aircraft's, meaning the same
 * thing. It is NOT inherited from the helicopters bound to it — that modelled a
 * coupling that does not exist (a transmitter is set up on its own and bound in
 * the field, to a new airframe or somebody else's), and because nothing ever
 * created a link, the old resolver answered for no radio at all and the sync
 * always refused. `heliup pin <baseline> --radio ID` is how it is set, and this
 * command reads it.
 *
 * ## What `sync` does not decide
 *
 * All of it is `syncRadioSuite`: resolve the baseline's artifact, fetch it,
 * verify the sha256, unzip, plan against what is on the card, show the plan AND
 * its warnings, take a backup of everything about to be destroyed, then write.
 * The two warnings that matter are the ones about the PILOT'S OWN BYTES —
 * `overwrites-edits` (heliup has a receipt and can name the files) and
 * `edits-indistinguishable` (heliup has only the suite's manifest, so it knows
 * which PATHS are the suite's and nothing about whether the CONTENTS are stock).
 * Both are printed whole, never summarised: on the majority card — a pilot who
 * installed the suite by unzipping it — the second is the only one that can
 * fire, and it is a confession rather than a warning.
 *
 * The suite is OPTIONAL. A radio without it is a choice, not a device that is
 * out of date, so a baseline that pins no installable version is a refusal with
 * that sentence in it rather than an error.
 */

import { describeLuaSyncPlan, isRead, luaSyncHasChanges, type Observed } from '@heliup/core';
import {
  LuaSyncUnavailableError,
  NotARadioCardError,
  describeRadioMount,
  mountRadio,
  syncRadioSuite,
} from '@heliup/flows';
import { artifactCache, openSdVolume } from '@heliup/node';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringOption } from '../args.js';
import { appliedIntentOf, baselineInstalling, intentFor } from '@heliup/core';
import type { Cli } from '../context.js';
import { CommandError, PartialWrite, Refusal } from '../exit.js';
import { pairs, wrap } from '../render/text.js';
import { ask, requireInteractive } from '../tty.js';

const SUBCOMMANDS = ['read', 'sync'] as const;

export async function commandRadio(cli: Cli): Promise<number> {
  const [sub] = cli.args.rest;
  switch (sub) {
    case 'read':
      return read(cli);
    case 'sync':
      return sync(cli);
    case undefined:
      throw new CommandError(`heliup radio needs a subcommand: ${SUBCOMMANDS.join(', ')}.`);
    default:
      throw new CommandError(
        `heliup radio has no subcommand "${sub}". It has ${SUBCOMMANDS.join(', ')}.`,
      );
  }
}

async function volumeOf(cli: Cli): Promise<ReturnType<typeof openSdVolume>> {
  const path = stringOption(cli.args, 'volume');
  if (path === undefined) {
    throw new CommandError(
      'heliup radio needs --volume DIR: where the handset is mounted. Put the radio into USB ' +
        'storage mode and it appears as a drive — most handsets have no removable card.',
    );
  }
  return openSdVolume(path);
}

/**
 * Read the card. WRITES ONE FILE, and says so.
 *
 * `mountRadio` mints and writes `HELIUP_RADIO_FILE` on a card it has never
 * seen, because a handset has no serial number heliup can read and that file is
 * the only durable link between a card and its registry entry. Every pinned
 * baseline and every install receipt hangs off it. It is never overwritten and
 * never replaces one heliup could not parse.
 */
async function read(cli: Cli): Promise<number> {
  const volume = await volumeOf(cli);
  const registry = await cli.openRegistry();
  let mount;
  try {
    mount = await mountRadio({
      volume,
      registry,
      onLog: (message) => cli.out.line(`  ${message}`),
    });
  } catch (error) {
    if (error instanceof NotARadioCardError) {
      throw new Refusal(
        error.message,
        'heliup will not write its id file into a directory that is not a radio. Point --volume ' +
          'at the drive the handset appears as in USB storage mode. Nothing was written.',
      );
    }
    throw error;
  }
  cli.out.heading(mount.radio.name);
  cli.out.line(describeRadioMount(mount));
  const applied = mount.radio.appliedTemplate;
  const sdIntent = intentFor(mount.radio.intents, 'sd');
  cli.out.lines(
    pairs([
      ['radio id', mount.radio.id],
      ['card id', mount.radio.sdId ?? 'none'],
      ['first sight', mount.firstSight ? 'yes — heliup wrote its id file' : 'no'],
      // `Observed` and not a string: "heliup could not read it" and "it is not
      // there" are different answers, and flattening them to a dash is the
      // failure the everything-page exists to prevent.
      ['lua suite', suiteVersion(mount.suite.version) ?? 'not installed'],
      [
        'intent',
        sdIntent === undefined
          ? 'nothing intended — `heliup pin <template> --transmitter ' + mount.radio.id + '` sets one'
          : `${sdIntent.kind === 'pinned' ? 'pinned' : 'intended'} ${sdIntent.version}` +
            (applied !== undefined
              ? ` (template ${applied.templateId}, applied ${applied.appliedAt.slice(0, 10)})`
              : ''),
      ],
    ]),
  );
  if (mount.boardChanged !== undefined) {
    cli.out.lines(
      wrap(
        `This card records board ${mount.boardChanged.recorded} and the handset says ` +
          `${mount.boardChanged.current}. The card has moved between handsets, or the handset ` +
          'was replaced under it — either way heliup’s entry may describe a different radio.',
        78,
      ),
    );
  }
  cli.out.record({
    type: 'radio',
    id: mount.radio.id,
    name: mount.radio.name,
    sdId: mount.radio.sdId ?? null,
    appliedTemplate: applied?.templateId ?? null,
    intendedLuaSuite: sdIntent?.version ?? null,
    luaSuiteVersion: suiteVersion(mount.suite.version) ?? null,
    firstSight: mount.firstSight,
    boardChanged: mount.boardChanged ?? null,
  });
  return 0;
}

/**
 * The suite version, only when the card actually answered with one.
 *
 * `Observed` distinguishes read / absent / unreadable / not-inspected, and
 * `isRead` is the only way through. "heliup could not read it" is not "it is
 * not there", and collapsing the two would be exactly the failure the
 * everything-page's absent-is-a-value rule exists to prevent.
 */
function suiteVersion(observed: Observed<string>): string | undefined {
  return isRead(observed) ? observed.value : undefined;
}

async function sync(cli: Cli): Promise<number> {
  requireInteractive(cli.terminal, 'heliup radio sync');
  const volume = await volumeOf(cli);
  const registry = await cli.openRegistry();
  const mount = await mountRadio({ volume, registry, onLog: (m) => cli.out.line(`  ${m}`) });

  // THE HANDSET'S OWN INTENT decides what a sync installs; the baseline that
  // INSTALLS that version supplies the artifact (the artifact-mismatch guard
  // as the search predicate, `baselineInstalling`).
  const intent = appliedIntentOf(
    intentFor(mount.radio.intents, 'sd'),
    suiteVersion(mount.suite.version),
  );
  const baseline =
    intent === undefined
      ? undefined
      : baselineInstalling(
          cli.manifest,
          'lua-suite',
          intent.version,
          intent.kind === 'desired' ? intent.templateId : undefined,
        );
  if (baseline === undefined) {
    throw new Refusal(
      intent === undefined
        ? `nothing is intended for ${mount.radio.name}'s Lua suite, so heliup has no version to ` +
          'install.'
        : `no baseline this build ships installs Lua suite ${intent.version}, so heliup holds ` +
          'no artifact for it.',
      `Apply a template with \`heliup pin <template-id> --transmitter ${mount.radio.id}\` (alias: --radio) — a transmitter ` +
        'takes a template in its own right, never inherited from the helicopters bound to it. ' +
        'Nothing was written.',
    );
  }

  const cache = artifactCache({
    home: cli.home,
    ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
  });
  const backupDir = join(cli.home, 'lua-backups');

  cli.out.heading(`Syncing ${mount.radio.name}'s Lua suite against ${baseline.id}`);
  try {
    const outcome = await syncRadioSuite({
      mount,
      baseline,
      journal: { registry },
      locate: cache.locate,
      ...(cli.deps.fetchImpl !== undefined ? { fetchImpl: cli.deps.fetchImpl } : {}),
      confirm: async (lines) =>
        ask(cli.terminal, cli.out, {
          title: `Sync the Lua suite to ${mount.radio.name}?`,
          detail: lines,
          needs: ['transmitter storage'],
        }),
      // `applyLuaSync` hands this EVERYTHING it is about to destroy, before a
      // byte is written, and throwing aborts with the card untouched. A card is
      // the one device where the pilot's own irreplaceable work shares a volume
      // with managed files, so a backup that cannot be stored is a reason not
      // to sync — never something to swallow.
      saveBackup: async (backup) => {
        await mkdir(backupDir, { recursive: true });
        const file = join(backupDir, `lua-${backup.planId}.json`);
        await writeFile(
          file,
          `${JSON.stringify(
            {
              planId: backup.planId,
              takenAt: backup.takenAt,
              radioId: mount.radio.id,
              files: backup.files.map((entry) => ({
                path: entry.path,
                base64: Buffer.from(entry.data).toString('base64'),
              })),
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
        cli.out.line(`  saved ${backup.files.length} file(s) this sync will overwrite → ${file}`);
      },
      onLog: (message) => cli.out.line(`  ${message}`),
      onProgress: (done, total, path) => {
        if (done === total || done % 25 === 0) cli.out.line(`  ${done}/${total} ${path}`);
      },
    });

    cli.out.heading('Result');
    if (!outcome.ranWrites) {
      cli.out.lines(
        luaSyncHasChanges(outcome.plan)
          ? ['Nothing was written — the sync was not agreed to.']
          : ['Nothing to do — the card already holds this suite. heliup wrote nothing.'],
      );
      cli.out.record({
        type: 'lua-sync',
        radioId: mount.radio.id,
        targetVersion: outcome.plan.targetVersion,
        ranWrites: false,
        written: null,
        failed: null,
        backedUp: null,
      });
      // Zero either way, and deliberately. A card already on the target is not
      // an error, and neither is an operator saying no — heliup refused
      // nothing, it asked and was answered. The two are told apart in the
      // sentence above, not in the exit code.
      return 0;
    }
    const report = outcome.report;
    const failures = report?.results.filter((result) => result.status === 'failed') ?? [];
    cli.out.lines(describeLuaSyncPlan(outcome.plan));
    cli.out.lines(
      pairs([
        ['files touched', String(report?.results.length ?? 0)],
        ['backed up first', String(report?.backedUp ?? 0)],
        ['failed', String(failures.length)],
      ]),
    );
    for (const failure of failures) {
      cli.out.line(`  FAILED ${failure.path}: ${failure.detail ?? 'no detail'}`);
    }
    cli.out.record({
      type: 'lua-sync',
      radioId: mount.radio.id,
      targetVersion: outcome.plan.targetVersion,
      ranWrites: true,
      written: report?.results.length ?? null,
      failed: failures.length,
      backedUp: report?.backedUp ?? null,
    });
    if (failures.length > 0) {
      throw new PartialWrite(
        `${failures.length} file(s) of the Lua suite were not written.`,
        `The card now holds a MIX of versions. The files heliup replaced are backed up under ` +
          `${backupDir}. Run the sync again, or restore from that backup.`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof LuaSyncUnavailableError) {
      throw new Refusal(
        error.message,
        'The Lua suite is OPTIONAL — a radio without it is a choice, not a device that is out ' +
          'of date. Nothing was written.',
      );
    }
    throw error;
  }
}
