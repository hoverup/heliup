// SPDX-License-Identifier: GPL-3.0-only

/**
 * Turning what heliup has detected into a JOB: a whole aircraft moving to a
 * known-good baseline, or back to a snapshot.
 *
 * This is the layer that was missing, and its absence is the gap between
 * heliup's story and heliup's behaviour. `packages/core/src/plan/` has held
 * `planUpgrade`, `planRollback` and a backup-first `applyPlan` since M0 — the
 * cross-device resolution and unit rollback the founding brief calls "the
 * differentiator" — and until now nothing in the app called any of it. Every
 * flow was per-device: flash the FC, then separately flash an ESC, with the
 * baseline used only to pick one image.
 *
 * Nothing here talks to hardware or the DOM. It reads app state, hands the
 * planner the shape it wants, and hands back the plan plus the things the
 * planner cannot know.
 */

import type {
  ActionResult,
  ApplyReport,
  DetectedDevices,
  DeviceId,
  DeviceIntent,
  LibraryEntry,
  Plan,
  PlanAircraftInput,
  PlanDeviceReading,
  Registry,
  ResolvedManifest,
  SettingsSnapshot,
} from '@heliup/core';
import type { EscScanResult } from '@heliup/upstream';
import { escIndexOf, intentFor, planRollback, planUpgrade, subsetPlan } from '@heliup/core';
import type { PlanSubset } from '@heliup/core';
import { summariseEscVersions } from '@heliup/upstream';
import type { DetectResult } from '../detect.js';

/**
 * Something true about the job that the planner has no way to see.
 *
 * Kept apart from `Plan.warnings` on purpose: those are the planner's own
 * findings and forging one here would put words in its mouth. A caller renders
 * both, and the distinction survives.
 */
export interface JobNote {
  readonly severity: 'info' | 'warning';
  readonly message: string;
}

export interface JobPlan {
  readonly plan: Plan;
  readonly notes: readonly JobNote[];
}

/**
 * The per-ESC readings the planner needs, from the sweep the operator ran —
 * as device-keyed entries (`esc-0`, `esc-1`, …), which is the shape
 * `planUpgrade` takes now that it reads the devices' own readings.
 *
 * This used to collapse them into ONE version — the oldest — because
 * `planUpgrade` took a single `am32` string and the registry had one slot for
 * it. That worked, in the sense that a job planned against the laggard brought
 * both ESCs up; but it planned a WRITE to an ESC that was already correct, and
 * the note had to admit heliup could not say which one changed. On a heli every
 * unnecessary flash is another erase and another window for a power loss to
 * land on a tail motor.
 *
 * Now each ESC gets its own step, judged from its own reading, so the healthy
 * one comes out `noop` and the operator can tick just the one that is behind.
 *
 * An ESC that did not answer is passed through WITHOUT a version rather than
 * dropped: `planUpgrade` then reports it as not detected, which is a fact about
 * that ESC, where omitting it would silently shorten the plan.
 */
function escDeviceReadings(
  devices: DetectedDevices,
  escs: EscScanResult | undefined,
  notes: JobNote[],
): PlanAircraftInput['devices'] | undefined {
  const merged = new Map<`esc-${number}`, PlanDeviceReading>();
  if (escs !== undefined) {
    for (const esc of escs.escs) {
      merged.set(`esc-${esc.index}`, {
        ...(esc.info?.version !== undefined ? { version: esc.info.version } : {}),
        ...(esc.info?.name !== undefined && esc.info.name.trim() !== ''
          ? { firmwareName: esc.info.name.trim() }
          : {}),
      });
    }
  }
  // `Registry.devices` is the authoritative SOT for device versions (updated by
  // both scans and flashes); `escs` (which may come from remembered storage)
  // only fills ESC indices or firmware names absent from the registry.
  for (const [id, reading] of Object.entries(devices)) {
    if (escIndexOf(id) === undefined || reading === undefined) continue;
    const key = id as `esc-${number}`;
    const existing = merged.get(key);
    const firmwareName = reading.firmwareName ?? existing?.firmwareName;
    merged.set(key, {
      version: reading.version,
      ...(firmwareName !== undefined ? { firmwareName } : {}),
    });
  }
  if (merged.size === 0) return undefined;
  const sorted = [...merged.entries()].sort(
    ([a], [b]) => (escIndexOf(a) ?? 0) - (escIndexOf(b) ?? 0),
  );
  const versions = sorted
    .map(([, reading]) => reading.version)
    .filter((version): version is string => version !== undefined);
  const distinct = [...new Set(versions)];
  if (distinct.length > 1) {
    notes.push({
      severity: 'info',
      message:
        `The ESCs are not running the same firmware (${distinct.join(', ')}). ` +
        'Each one has its own step in this plan, judged against what it is actually running, ' +
        'so you can run just the one that needs it.',
    });
  }
  return Object.fromEntries(sorted) as Partial<Record<`esc-${number}`, PlanDeviceReading>>;
}

/**
 * The single `am32` version a ROLLBACK plans against.
 *
 * Kept single deliberately, unlike the upgrade path above. A rollback restores
 * a SNAPSHOT, and a snapshot records one version per component — there is no
 * per-ESC target in it to give each ESC a step of its own. Rolling one of two
 * ESCs back is a job for the byte-exact ESC backup, which knows which
 * ESC it was read from.
 *
 * So: the OLDEST, because a job that puts the aircraft back to a known state
 * has to bring the laggard with it, and it says plainly that they differ.
 */
function escRollbackBaseline(
  devices: DetectedDevices,
  escs: EscScanResult | undefined,
  notes: JobNote[],
): string | undefined {
  const versionByEsc = new Map<string, string>();
  if (escs !== undefined) {
    for (const esc of escs.escs) {
      if (esc.info?.version !== undefined) versionByEsc.set(`esc-${esc.index}`, esc.info.version);
    }
  }
  for (const [id, reading] of Object.entries(devices)) {
    if (escIndexOf(id) !== undefined && reading !== undefined) {
      versionByEsc.set(id, reading.version);
    }
  }
  if (versionByEsc.size > 0) {
    const versions = [...versionByEsc.values()];
    const distinct = [...new Set(versions)];
    if (distinct.length > 1) {
      notes.push({
        severity: 'warning',
        message:
          `The ESCs are not running the same firmware (${distinct.join(', ')}). ` +
          'This rollback is planned against the oldest, so both end up on the snapshot version — ' +
          'but a snapshot records one ESC version, so it cannot tell you which one changed.',
      });
    }
    // Sorted lexically rather than by semver: these are the strings the ESCs
    // reported, and one heliup cannot parse must not silently win.
    return [...versions].sort()[0];
  }
  const summary = escs !== undefined ? summariseEscVersions(escs) : undefined;
  return summary?.version ?? devices['esc']?.version;
}

export interface PlanJobInput {
  readonly detect: DetectResult;
  /** Knowledge only: artifact resolution and the compatible-range warnings. */
  readonly manifest?: ResolvedManifest;
  /** Library entries available for local build artifact resolution. */
  readonly library?: readonly LibraryEntry[];
  /** Verified firmware SHA-256 hashes from the registry journal, keyed by device id. */
  readonly installedSha256?: Readonly<Partial<Record<DeviceId, string>>>;
  /** The most recent ESC sweep, if one has been run this session. */
  readonly escs?: EscScanResult;
}

/**
 * Derive each aircraft device's last verified firmware SHA-256 written by
 * heliup when no subsequent `observed` drift (or other firmware journal entry)
 * supersedes it.
 */
export function installedFirmwareSha256Map(
  registry: Registry,
  aircraftId: string,
): Partial<Record<DeviceId, string>> {
  const aircraft = registry.getAircraft(aircraftId);
  const devices = new Set<DeviceId>([
    'fc',
    'rx',
    'esc',
    ...(Object.keys(aircraft.devices) as DeviceId[]),
    ...(Object.keys(aircraft.intents ?? {}) as DeviceId[]),
  ]);
  const result: Partial<Record<DeviceId, string>> = {};
  for (const device of devices) {
    // Ignore intent-only entries (`pin`, `template`): changing a target release
    // or touching a pin does not change what bytes are on the hardware.
    const newest = registry
      .journalEntries(aircraftId, { device, facet: 'firmware' })
      .find((entry) => entry.cause !== 'pin' && entry.cause !== 'template');
    if (
      newest !== undefined &&
      (newest.cause === 'write' || newest.cause === 'restore') &&
      newest.fingerprint.subject === 'firmware-image' &&
      newest.content.kind === 'artifact'
    ) {
      result[device] = newest.content.sha256;
    }
  }
  return result;
}

/** Plan the whole aircraft onto its devices' INTENTS. */
export function planAircraftJob(input: PlanJobInput): JobPlan {
  const { detect } = input;
  const notes: JobNote[] = [];
  const devices = detect.aircraft.devices;
  const intents = detect.aircraft.intents;
  // The (reading, intent) pair per device — the intent resolved by
  // `intentFor`, so a per-ESC pin reaches only its own step while a class
  // slot's desire reaches every ESC.
  const paired = (
    id: DeviceId,
    version: string | undefined,
    firmwareName?: string,
  ): PlanDeviceReading => {
    const intent: DeviceIntent | undefined = intentFor(intents, id);
    const sha256 = input.installedSha256?.[id];
    return {
      ...(version !== undefined ? { version } : {}),
      ...(firmwareName !== undefined ? { firmwareName } : {}),
      ...(intent !== undefined ? { intent } : {}),
      ...(sha256 !== undefined ? { installedSha256: sha256 } : {}),
    };
  };

  const escs = escDeviceReadings(devices, input.escs, notes);
  // Falls back to the registry's COLLECTIVE `esc` record when no sweep has run
  // this session — a remembered detection has one number and no indexes.
  const am32 = devices['esc']?.version;
  if (escs === undefined && am32 === undefined) {
    notes.push({
      severity: 'info',
      message:
        'No ESC has been read on this aircraft, so nothing here plans an ESC change. ' +
        'Scan the ESCs first if you want them included.',
    });
  }

  const plan = planUpgrade({
    ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
    ...(input.library !== undefined ? { library: input.library } : {}),
    aircraft: {
      id: detect.aircraft.id,
      // Rotorflight artifacts are per-MCU unified images keyed by the target
      // name (STM32F405), NOT the board name — see CLAUDE.md.
      ...(detect.identity.targetName !== undefined
        ? { hardwareTarget: detect.identity.targetName }
        : {}),
      devices: {
        ...(devices['fc'] !== undefined ? { fc: paired('fc', devices['fc'].version) } : {}),
        ...(devices['rx'] !== undefined ? { rx: paired('rx', devices['rx'].version) } : {}),
        // The sweep's per-ESC readings win over the remembered collective: they
        // are the devices' own, and the plan should say which ESC. Each entry
        // gets its own (reading, intent) pair — a pinned tail turns ITS step
        // into a noop and no other's; a pin that no longer matches arrives as
        // a `pin-superseded` warning from the planner.
        ...(escs !== undefined
          ? Object.fromEntries(
              Object.entries(escs).map(([id, reading]) => [
                id,
                paired(id as DeviceId, reading?.version, reading?.firmwareName),
              ]),
            )
          : am32 !== undefined
            ? { esc: paired('esc', am32, devices['esc']?.firmwareName) }
            : {}),
      },
    },
  });
  // THE TUNE, said out loud. A firmware upgrade is only half of "bring the heli
  // to the latest supported state": the other half is its settings. heliup
  // ships no tune file for any airframe yet (manifest presets are metadata
  // only), so the honest answer today is that the helicopter's OWN settings
  // are restored and carried forward by the migration rules — and the operator
  // should hear that before agreeing, not discover it at the governor page.
  const fcFlash = plan.actions.find((action) => action.id === 'fc' && action.kind === 'flash');
  if (fcFlash !== undefined) {
    notes.push({
      severity: 'info',
      message:
        `Tune: heliup has no published tune for this helicopter, so its own settings (taken ` +
        `just before the flash) are restored onto ${fcFlash.target ?? 'the new firmware'}, and ` +
        'any setting the new firmware rejects is put to you with heliup’s migration rule for it.',
    });
  }
  return { plan, notes };
}

export interface RollbackJobInput {
  readonly detect: DetectResult;
  readonly snapshot: SettingsSnapshot;
  readonly escs?: EscScanResult;
  /**
   * Needed to resolve the flash artifacts for the snapshot's baseline. Without it
   * every rollback action warns `artifact-missing` — heliup would be offering
   * to put the aircraft back and have nothing to put back WITH.
   */
  readonly manifest?: ResolvedManifest;
}

/**
 * Plan the aircraft back to what a snapshot recorded.
 *
 * The half of the differentiator that has never existed in the app: a
 * snapshot already stores the component versions running when it was taken,
 * precisely so the whole aircraft can be put back as a unit rather than
 * device by device from memory.
 */
export function planRollbackJob(input: RollbackJobInput): JobPlan {
  const { detect, snapshot } = input;
  const notes: JobNote[] = [];
  const devices = detect.aircraft.devices;
  const am32 = escRollbackBaseline(devices, input.escs, notes);

  if (snapshot.origin === 'import' && snapshot.identityVerified === false) {
    // The import path records this precisely so the warning reappears here,
    // at the moment it would be written to a helicopter.
    notes.push({
      severity: 'warning',
      message:
        'This snapshot was imported and its identity did NOT match this aircraft. ' +
        "Its settings are another helicopter's servo trims and swashplate geometry.",
    });
  }

  const plan = planRollback({
    snapshot,
    ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
    aircraft: {
      id: detect.aircraft.id,
      ...(detect.identity.targetName !== undefined
        ? { hardwareTarget: detect.identity.targetName }
        : {}),
      devices: {
        ...(devices['fc'] !== undefined ? { fc: { version: devices['fc'].version } } : {}),
        ...(devices['rx'] !== undefined ? { rx: { version: devices['rx'].version } } : {}),
        // ONE collective `esc` reading, deliberately: a snapshot records one
        // version per component, so there is no per-ESC target to roll to.
        ...(am32 !== undefined ? { esc: { version: am32 } } : {}),
      },
    },
  });
  return { plan, notes };
}

/**
 * Where a job is, as ONE value.
 *
 * Deliberately a discriminated union rather than the flags this app reaches
 * for by habit. The original app shell carried fourteen module-level `let`s whose
 * invariants nothing enforces, and one of them — a pack reading that outlived
 * its aircraft — bypassed a safety gate. A job is the most complex workflow in
 * the product, so it gets a shape in which the illegal states cannot be
 * written: no report without a plan, no results without a job, and no way to
 * show a plan as though it were an outcome.
 */
export type JobPhase =
  | { readonly kind: 'none' }
  | { readonly kind: 'planned'; readonly job: JobPlan }
  | {
      readonly kind: 'running';
      readonly job: JobPlan;
      /** Per action, as the executor resolves them. */
      readonly results: ReadonlyMap<string, ActionResult>;
    }
  | { readonly kind: 'finished'; readonly job: JobPlan; readonly report: ApplyReport };

/** The plan a phase is about, when it has one. */
export function jobOf(phase: JobPhase): JobPlan | undefined {
  return phase.kind === 'none' ? undefined : phase.job;
}

/**
 * True while heliup is writing to hardware.
 *
 * Nothing else may take the link during this, and no second job may start —
 * the executor is sequential and assumes it owns every device in the plan.
 */
export function jobIsRunning(phase: JobPhase): boolean {
  return phase.kind === 'running';
}

/**
 * The plan ON THE TABLE, which is not the same as the last plan there was.
 *
 * A `finished` phase carries a plan that has already run: showing its steps as
 * the rail's intent would offer to run them again, and a "Run all 3 steps"
 * button beside a report is heliup proposing to erase a flight controller it
 * has just finished erasing. The report keeps its own surface; the rail goes
 * back to the baseline's intent and asks for a re-detect.
 *
 * Hence NOT {@link jobOf}, which answers the different question of which plan a
 * phase is describing — a report describes one, and must.
 */
export function planOnTheTable(phase: JobPhase | undefined): Plan | undefined {
  if (phase === undefined) return undefined;
  return phase.kind === 'planned' || phase.kind === 'running' ? phase.job.plan : undefined;
}

/**
 * What the tick-boxes resolve to: the selection plus its dependency closure,
 * with what the closure had to ADD reported separately.
 *
 * Recomputed on every paint rather than cached, because it is pure and cheap
 * and because a cached closure is a closure that can describe a plan that has
 * since changed. `pulledIn` is the whole reason this is on screen continuously
 * instead of in a dialog: an `fc` pulled in behind an `esc` tick is a mass
 * erase, and the moment to say so is the moment the tick lands.
 */
export function selectionOnTheTable(
  phase: JobPhase | undefined,
  selection: ReadonlySet<string>,
): PlanSubset | undefined {
  const plan = planOnTheTable(phase);
  if (plan === undefined || selection.size === 0) return undefined;
  return subsetPlan(plan, [...selection]);
}
