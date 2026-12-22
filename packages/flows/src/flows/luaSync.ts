// SPDX-License-Identifier: GPL-3.0-only

/**
 * Installing the Rotorflight Lua suite onto a handset's SD card.
 *
 * Every piece of this has existed for a while and none of it was reachable: a
 * hash-verified artifact per baseline in the manifest, a ZIP reader
 * (`core/radio/zip.ts`), an ownership model that knows which files are the
 * pilot's, and a plan/apply engine with a backup hook. What was missing was the
 * twenty lines that put them in a row — so heliup shipped a Lua suite it could
 * resolve, fetch and verify, and could not install.
 *
 * This is that row:
 *
 *   baseline -> artifact -> fetch + verify sha256 -> unzip -> plan -> confirm -> apply
 *
 * ## Why the plan is confirmed and not just run
 *
 * The suite's source of truth is upstream, so heliup deletes and replaces its
 * own files freely — it can always fetch them again. But the card is not the
 * suite's: a pilot's models, sounds and their own scripts live on the same
 * volume, and the two are distinguished only by `Ownership`. Two of its values
 * mean the bytes belong to the pilot rather than upstream —
 * `heliup-receipt-modified` (heliup wrote it and someone edited it since) and
 * `none` (heliup has no record of writing it at all) — and `planLuaSync` warns
 * `overwrites-edits` when a sync would replace either.
 *
 * That warning is exactly the thing an operator must see BEFORE the write,
 * because those bytes exist nowhere else. So the plan is shown, the warnings
 * are shown, and nothing is written without a yes.
 *
 * ## The backup hook is not optional
 *
 * `applyLuaSync` calls `backup` once with everything it is about to destroy,
 * before writing a byte, and throwing from it aborts with the card untouched.
 * heliup's rule everywhere else is never write without a successful backup, and
 * a card is the one device where the operator's own irreplaceable work shares a
 * volume with managed files. The caller supplies somewhere to put it.
 */

import {
  applyLuaSync,
  describeLuaSyncPlan,
  fingerprintLuaFile,
  fingerprintLuaSuite,
  luaSyncHasChanges,
  planLuaSync,
  readZip,
  type LuaSuiteArtifact,
  type LuaSyncBackup,
  type LuaSyncPlan,
  type LuaSyncReport,
  type LuaSyncWarningCode,
  type Registry,
  type ResolvedBaseline,
} from '@heliup/core';
import {
  fetchVerifiedArtifact,
  type ArtifactFetch,
  type ArtifactLocator,
} from '../flash/artifacts.js';
import type { RadioMount } from './radio.js';

export class LuaSyncUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LuaSyncUnavailableError';
  }
}

/**
 * The manifest key for the suite. It is not an MCU: one ZIP serves every EdgeTX
 * radio, and a `Radio` carries no hardware target. `radio-sd` is the
 * `DeviceKind` whose `DEVICE_COMPONENT` entry is `lua-suite`.
 */
export const LUA_SUITE_TARGET = 'radio-sd';

/**
 * Fetch the suite the baseline pins, verify it, and unpack it into the shape the
 * sync engine wants.
 *
 * The version label comes from the BASELINE, never from the bytes. `planLuaSync`
 * cross-checks the artifact's version against the markers inside the files it
 * is about to install (`artifact-marker-mismatch`), and taking the label from
 * the archive would make that check compare a value with itself.
 */
export async function fetchLuaSuite(
  baseline: ResolvedBaseline,
  options: {
    /** Where this host keeps its copy — see `PrepareFirmwareOptions.locate`. */
    readonly locate: ArtifactLocator;
    readonly onLog?: (message: string) => void;
    readonly fetchImpl?: ArtifactFetch;
  },
): Promise<LuaSuiteArtifact> {
  const log = options.onLog ?? ((): void => undefined);
  const version = baseline.installTarget('lua-suite');
  if (version === undefined) {
    throw new LuaSyncUnavailableError(
      `${baseline.id} pins no installable Lua suite version — the suite is OPTIONAL, so a radio ` +
        'without it is a choice rather than a device that is out of date',
    );
  }
  const artifact = baseline.artifactFor('lua-suite', LUA_SUITE_TARGET);
  if (artifact === undefined) {
    throw new LuaSyncUnavailableError(
      `${baseline.id} names Lua suite ${version} but ships no artifact for it — heliup will not ` +
        'guess a download URL for files it is about to write onto your card',
    );
  }
  log(`fetching Lua suite ${version}…`);
  const bytes = await fetchVerifiedArtifact(artifact, options.locate, options.fetchImpl ?? fetch);
  log(`sha256 verified (${(bytes.length / 1024).toFixed(0)} KiB)`);
  const entries = await readZip(bytes);
  log(`unpacked ${entries.length} file(s)`);
  // Directory markers are zero-length entries the sync engine has no use for —
  // it creates parents as it writes — and passing them through would make every
  // plan carry phantom files.
  return {
    version,
    files: entries
      .filter((entry) => !entry.directory)
      .map((entry) => ({ path: entry.name, data: entry.data })),
  };
}

/**
 * The two warnings that mean the pilot's OWN bytes are at stake, as opposed to
 * the ones about markers, footprints and missing evidence. They are two halves
 * of a single question — what happens to files whose source of truth is this
 * card and nowhere else — split only by what heliup can prove:
 *
 *  - `overwrites-edits` names them, because a heliup receipt says which files
 *    it wrote and which have changed since;
 *  - `edits-indistinguishable` covers the card heliup did NOT install, which is
 *    every existing Rotorflight user. It names them too when the card is
 *    already on the target version (nothing to hide among), and otherwise says
 *    plainly that it cannot.
 *
 * Mutually exclusive in practice — one needs a receipt, the other fires only
 * without one — but both are handled, because a list that assumes they cannot
 * co-occur silently drops one if that ever stops being true.
 */
const LOSS_WARNINGS: readonly LuaSyncWarningCode[] = [
  'overwrites-edits',
  'edits-indistinguishable',
];

/**
 * What the operator reads with the pointer over the button.
 *
 * The plan's own lines first, then the ordinary warnings, then — LAST, each
 * after a blank line and followed by whatever paths it can name — the ones
 * above. Last because it is the final thing read before a yes, and a warning
 * about somebody's irreplaceable work is worth that position.
 *
 * Pure, and separated from `syncRadioSuite` for exactly that reason: reaching
 * this ordering through the flow needs a fetch, a real ZIP and a mounted card,
 * so the ordering used to be the one part of the confirmation nothing checked.
 */
export function syncConfirmationLines(plan: LuaSyncPlan): string[] {
  const loss = plan.warnings.filter((warning) => LOSS_WARNINGS.includes(warning.code));
  return [
    ...describeLuaSyncPlan(plan),
    ...plan.warnings.filter((w) => !LOSS_WARNINGS.includes(w.code)).map((w) => w.message),
    ...loss.flatMap((warning) => [
      '',
      warning.message,
      ...(warning.paths ?? []).map((path) => `  ${path}`),
    ]),
  ];
}

export interface LuaSyncOutcome {
  readonly plan: LuaSyncPlan;
  /** Absent when the plan changed nothing, or the operator said no. */
  readonly report?: LuaSyncReport;
  readonly ranWrites: boolean;
}

export interface SyncRadioSuiteInput {
  readonly mount: RadioMount;
  readonly baseline: ResolvedBaseline;
  /** Shown with the plan's own lines and warnings. Must return an explicit yes. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  /**
   * Handed everything the sync is about to destroy, before anything is written.
   * Throwing aborts with the card untouched — which is the correct response to
   * "I could not store this", not something to swallow.
   */
  readonly saveBackup: (backup: LuaSyncBackup) => Promise<void>;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (done: number, total: number, path: string) => void;
  /** Where this host keeps its copy — see `PrepareFirmwareOptions.locate`. */
  readonly locate: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  /**
   * Record a completed install in the card's journal (`sd`, packages
   * facet). The RECEIPT ON THE CARD stays the ownership evidence — `mayDelete`
   * and the sync's warnings read the card, never this — the journal entry is
   * heliup's own copy of the install record, which is exactly what a packages
   * facet is: upstream-SOT content whose install record is the evidence.
   */
  readonly journal?: { readonly registry: Registry };
  readonly now?: () => Date;
}

/**
 * Bring a card's Lua suite to what the baseline pins.
 *
 * Returns without writing when there is nothing to do — a card already on the
 * right version is not an error and must not produce a confirmation dialog that
 * teaches the operator to click through them.
 */
export async function syncRadioSuite(input: SyncRadioSuiteInput): Promise<LuaSyncOutcome> {
  const log = input.onLog ?? ((): void => undefined);
  const { mount, baseline } = input;

  const target = await fetchLuaSuite(baseline, {
    locate: input.locate,
    onLog: log,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });

  const plan = planLuaSync({
    installed: mount.suite,
    target,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });

  for (const line of describeLuaSyncPlan(plan)) log(line);
  for (const warning of plan.warnings) log(`WARNING [${warning.code}]: ${warning.message}`);

  if (!luaSyncHasChanges(plan)) {
    log('nothing to do — the card already holds this suite');
    return { plan, ranWrites: false };
  }

  if (!(await input.confirm(syncConfirmationLines(plan)))) {
    log('cancelled — nothing was written');
    return { plan, ranWrites: false };
  }

  const report = await applyLuaSync(mount.volume, plan, target, {
    backup: input.saveBackup,
    baselineId: baseline.id,
    ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const failures = report.results.filter((result) => result.status === 'failed');
  log(
    `Lua suite ${target.version} ${report.ok ? 'installed' : 'INCOMPLETE'}: ` +
      `${report.results.length} file(s) touched, ${report.backedUp} backed up, ` +
      `${failures.length} failed`,
  );
  for (const note of report.notes) log(note);
  for (const failure of failures) log(`FAILED ${failure.path}: ${failure.detail ?? 'no detail'}`);
  if (report.ok && input.journal !== undefined) {
    const files = await Promise.all(
      target.files.map(async (file) => ({
        path: file.path,
        fingerprint: await fingerprintLuaFile(file.path, file.data),
      })),
    );
    await input.journal.registry.appendJournal(mount.radio.id, {
      device: 'sd',
      facet: 'packages',
      cause: 'write',
      provenance: `heliup installed Lua suite ${target.version} from ${baseline.id} onto the card`,
      fingerprint: await fingerprintLuaSuite(files),
      // The install record, content-addressed like everything else — enough to
      // say later exactly which paths this install touched and how.
      content: {
        kind: 'text',
        text: JSON.stringify(
          {
            version: target.version,
            baselineId: baseline.id,
            files: report.results.map((result) => ({
              path: result.path,
              status: result.status,
            })),
          },
          null,
          2,
        ),
      },
      version: target.version,
    });
    await input.journal.registry.recordRadioDetection(mount.radio.id, [
      { device: 'sd', version: target.version, source: 'sd' },
    ]);
  }
  return { plan, report, ranWrites: true };
}
