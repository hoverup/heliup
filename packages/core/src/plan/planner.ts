// SPDX-License-Identifier: GPL-3.0-only

import {
  RADIO_DEVICE_IDS,
  deviceComponentOf,
  deviceKindOf,
  escIndexOf,
  type AircraftDeviceId,
  type ComponentId,
  type DeviceId,
  type DeviceKind,
  type RadioDeviceId,
} from '../devices.js';
import type { ArtifactRef } from '../manifest/types.js';
import type { ResolvedManifest, ResolvedBaseline } from '../manifest/resolve.js';
import type { LibraryEntry } from '../library/types.js';
import { satisfies } from '../version/range.js';
import { tryParseVersion } from '../version/version.js';
import type { DeviceIntent, SettingsSnapshot } from '../registry/types.js';
import { formatVersionWithHash } from '../view/vocabulary.js';
import type { Plan, PlanAction, PlanWarning } from './types.js';
import { versionDirection } from './direction.js';

/**
 * One device's (reading, intent) pair, keyed by its device id in
 * {@link PlanAircraftInput.devices} — THE planner's whole input per device.
 */
export interface PlanDeviceReading {
  /** Absent means the device was addressed and gave no version. */
  readonly version?: string;
  /** What the device's firmware calls itself, where it says (AM32's name block). */
  readonly firmwareName?: string;
  /**
   * The intent GOVERNING this device (`intentFor` resolved — an `esc-N` entry
   * already carries the class slot's desire when it has no pin of its own).
   * Absent means nobody has said anything: heliup plans nothing for it.
   */
  readonly intent?: DeviceIntent;
  /**
   * SHA-256 of the newest verified firmware write recorded in the registry
   * journal for this device when no subsequent `observed` drift has occurred.
   */
  readonly installedSha256?: string;
}

export interface PlanAircraftInput {
  readonly id: string;
  readonly hardwareTarget?: string;
  /**
   * THE DEVICES' OWN READINGS, keyed by the one device-id vocabulary.
   *
   * `esc-0` / `esc-1` keys mean a scan has read each ESC individually and the
   * plan gets one step per ESC, each judged from its own version — the bench
   * aircraft, tail on 2.19 and main on 2.20, is exactly why one number cannot
   * stand for both. The COLLECTIVE `esc` key is what a remembered detection
   * has: one number, no indexes, one step covering every ESC fitted. Never
   * derive per-ESC keys from the collective — inventing an index would put a
   * real 4-way address on a guess.
   */
  readonly devices: Readonly<Partial<Record<AircraftDeviceId, PlanDeviceReading>>>;
}

export interface PlanRadioInput {
  readonly id: string;
  /** Readings keyed `fw` / `sd` / `rf`. */
  readonly devices: Readonly<Partial<Record<RadioDeviceId, PlanDeviceReading>>>;
  /** Templates of *other* aircraft sharing this radio; a Lua change must not break them. */
  readonly otherLinkedBaselines?: readonly ResolvedBaseline[];
}

export interface PlanUpgradeOptions {
  readonly aircraft?: PlanAircraftInput;
  readonly radio?: PlanRadioInput;
  /**
   * THE MANIFEST IS KNOWLEDGE, NOT THE TARGET. The plan is derived per device
   * from (reading, intent) alone — no baseline is threaded through — and the
   * manifest is consulted only for what it actually knows: artifact resolution
   * for a flash (guarded by the installs-the-named-version check) and the
   * `outside-compatible-range` warnings. Absent, a flash step simply warns
   * `artifact-missing`.
   */
  readonly manifest?: ResolvedManifest;
  /**
   * Library entries available for artifact resolution. When a device's intent
   * is `kind: 'library'`, the planner resolves its artifact from here rather
   * than from the manifest. Absent or empty means no library entries are
   * available and a library intent will warn `artifact-missing`.
   */
  readonly library?: readonly LibraryEntry[];
  readonly planId?: string;
  readonly now?: () => Date;
}

/**
 * THE BASELINE THAT INSTALLS A NAMED VERSION — the artifact lookup for a world
 * where the plan's target is an intent's copy rather than a live baseline.
 *
 * `artifactFor` has no version dimension, so resolving through the WRONG
 * baseline silently hands back the wrong firmware — the `artifact-mismatch`
 * rollback bug. Here the guard IS the search predicate: only a baseline whose
 * `installTarget(component)` equals the version being written may answer. The
 * intent's `templateId` is used as a HINT (tried first) and nothing more —
 * display-only history may order the search, never widen it.
 */
export function baselineInstalling(
  manifest: ResolvedManifest,
  component: ComponentId,
  version: string,
  hintId?: string,
): ResolvedBaseline | undefined {
  const hinted = hintId !== undefined ? manifest.tryBaseline(hintId) : undefined;
  const candidates =
    hinted !== undefined
      ? [hinted, ...manifest.baselines.filter((baseline) => baseline.id !== hinted.id)]
      : manifest.baselines;
  return candidates.find((baseline) => baseline.installTarget(component) === version);
}

/**
 * The aircraft's ESC SLOT, expanded: the per-ESC ids a scan produced (sorted by
 * index), or the collective `esc` when there are none — which also covers "no
 * ESC reading at all", so the not-detected warning still fires for it.
 */
/**
 * True when the manifest publishes images for this component and NONE under
 * this name. A manifest that publishes no image for the component at all knows
 * nothing about which builds exist, so it cannot call any of them a factory
 * build — that silence is not evidence either way.
 */
function publishesUnderOtherNamesOnly(
  manifest: ResolvedManifest,
  component: ComponentId,
  name: string,
): boolean {
  const published = new Set(
    manifest.baselines.flatMap((baseline) => baseline.artifactTargets(component)),
  );
  for (const group of Object.values(manifest.releases[component] ?? {})) {
    for (const target of Object.keys(group.targets)) published.add(target);
  }
  return published.size > 0 && !published.has(name);
}

function escSlotIds(
  devices: PlanAircraftInput['devices'],
): readonly AircraftDeviceId[] {
  const perEsc = (Object.keys(devices) as AircraftDeviceId[])
    .filter((id) => escIndexOf(id) !== undefined)
    .sort((a, b) => escIndexOf(a)! - escIndexOf(b)!);
  return perEsc.length > 0 ? perEsc : ['esc'];
}

interface DeviceContext {
  /** The device id — the action's id, verbatim. */
  readonly id: DeviceId;
  readonly detected: string | undefined;
  /** The intent governing this device, as stored. */
  readonly intent?: DeviceIntent;
  readonly hardwareTarget?: string;
  readonly firmwareName?: string;
  readonly installedSha256?: string;
}

interface InstalledFirmware {
  readonly version: string;
  readonly sha256?: string;
}

interface ResolvedFirmwareTarget {
  readonly version: string;
  readonly displayTarget: string;
  readonly expectedSha256?: string;
  /** True when version-string equality alone is never sufficient (e.g. a local library build). */
  readonly requireSha256Match: boolean;
  readonly artifact?: ArtifactRef;
  readonly missingArtifactWarning?: string;
  readonly noopReason: string;
}

/**
 * Single firmware-identity predicate used for every intent kind (manifest
 * release, version pin, and local library build):
 *
 * - When both installed and target SHA-256 are known, hashes MUST match.
 * - When the target requires an exact SHA-256 (a local library build) and no
 *   installed hash is known, it never matches by version string alone.
 * - Otherwise, fall back to version-string equality.
 */
function firmwareMatches(installed: InstalledFirmware, target: ResolvedFirmwareTarget): boolean {
  if (target.expectedSha256 !== undefined && installed.sha256 !== undefined) {
    return installed.sha256.toLowerCase() === target.expectedSha256.toLowerCase();
  }
  if (target.requireSha256Match) return false;
  return installed.version === target.version;
}

function resolveFirmwareTarget(
  intent: DeviceIntent,
  ctx: DeviceContext,
  component: ComponentId,
  device: DeviceKind,
  manifest: ResolvedManifest | undefined,
  library: readonly LibraryEntry[] | undefined,
): ResolvedFirmwareTarget {
  if (intent.kind === 'library') {
    const displayTarget = formatVersionWithHash(intent.version, intent.sha256.slice(0, 8));
    const entry = library?.find((e) => e.sha256 === intent.sha256);
    return {
      version: intent.version,
      displayTarget,
      expectedSha256: intent.sha256,
      requireSha256Match: true,
      ...(entry !== undefined
        ? { artifact: { sha256: entry.sha256, sizeBytes: entry.bytes, redistributable: false } }
        : {
            missingArtifactWarning: `library entry ${intent.sha256.slice(0, 8)} is not in the library index`,
          }),
      noopReason: `library build ${intent.label} (${intent.sha256.slice(0, 8)}) is already installed`,
    };
  }

  const version = intent.version;
  const hintId = intent.kind === 'desired' ? intent.templateId : undefined;
  const targetBaseline =
    manifest !== undefined
      ? baselineInstalling(manifest, component, version, hintId)
      : undefined;
  const targetKey =
    device === 'fc' ? ctx.hardwareTarget : device === 'esc' ? ctx.firmwareName : undefined;
  const artifact =
    manifest === undefined || targetKey === undefined
      ? undefined
      : manifest.artifactForVersion(component, version, targetKey, hintId);
  const hasReleaseEntry = manifest?.releases[component]?.[version] !== undefined;
  const missingArtifactWarning =
    device === 'fc' && artifact === undefined
      ? ctx.hardwareTarget === undefined
        ? `no hardware target set for this aircraft; cannot resolve a ${component} artifact`
        : targetBaseline === undefined && !hasReleaseEntry
          ? `no shipped baseline or release installs ${component} ${version}, so heliup holds no image for it`
          : targetBaseline !== undefined
            ? `baseline ${targetBaseline.id} publishes no ${component} artifact for target ${ctx.hardwareTarget}`
            : `release ${component} ${version} publishes no artifact for target ${ctx.hardwareTarget}`
      : undefined;

  return {
    version,
    displayTarget: version,
    ...(artifact !== undefined ? { expectedSha256: artifact.sha256, artifact } : {}),
    requireSha256Match: false,
    ...(missingArtifactWarning !== undefined ? { missingArtifactWarning } : {}),
    noopReason:
      intent.kind === 'pinned'
        ? `pinned to ${version} by you; heliup leaves this device alone`
        : `${version} is already the intended version`,
  };
}

function actionForDevice(
  ctx: DeviceContext,
  manifest: ResolvedManifest | undefined,
  library: readonly LibraryEntry[] | undefined,
  warnings: PlanWarning[],
): PlanAction | undefined {
  const { id, detected, intent } = ctx;
  const device = deviceKindOf(id);
  const escIndex = escIndexOf(id);
  const component = deviceComponentOf(id);
  if (detected === undefined) {
    if (intent !== undefined) {
      warnings.push({
        code: 'component-not-detected',
        component,
        device,
        message: `${component} (${id}) has not been detected; it is not part of this plan`,
      });
    }
    return undefined;
  }
  if (intent === undefined) {
    // NOBODY HAS SAID ANYTHING about this device, and heliup plans nothing for
    // it — the third intent state, made visible rather than silent, because a
    // reading with no verdict beside it must say why.
    warnings.push({
      code: 'no-intent',
      component,
      device,
      message: `nothing is intended for ${component} (${id}); leaving ${detected} in place`,
    });
    return {
      id,
      device,
      ...(escIndex !== undefined ? { escIndex } : {}),
      component,
      kind: 'noop',
      current: detected,
      reason: `nothing is intended for ${component}; apply a template or pin it`,
      dependsOn: [],
      requiresBackup: false,
    };
  }
  // THE COMPATIBLE RANGES ARE KNOWLEDGE, NOT A VERDICT. A reading outside a
  // known range is worth a warning — it is the one thing `evaluateBaseline`
  // still knows that an intent does not — and it changes no step.
  if (manifest !== undefined && intent.kind === 'desired' && tryParseVersion(detected) !== null) {
    const spec = manifest.tryBaseline(intent.templateId)?.componentSpec(component);
    if (spec !== undefined && !satisfies(detected, spec.compatible)) {
      warnings.push({
        code: 'outside-compatible-range',
        component,
        device,
        message:
          `${component} (${id}) reads ${detected}, outside what ${intent.templateId} names ` +
          `compatible (${spec.compatible})`,
      });
    }
  }
  // A FACTORY BUILD IS DEVICE SOT. An AM32 artifact is published under the
  // firmware's own name, and a name no shipped baseline publishes is a build
  // only its vendor has — a stock Goosky S2's `GSK_3S_F421`. Writing the
  // nearest upstream image over it would be a guess about the pin mapping the
  // factory build hard-codes, so heliup plans nothing and says why, rather than
  // a step that "could not run" and a pin to make it go away.
  if (
    intent.kind === 'desired' &&
    component === 'am32' &&
    detected !== intent.version &&
    ctx.firmwareName !== undefined &&
    manifest !== undefined &&
    publishesUnderOtherNamesOnly(manifest, component, ctx.firmwareName)
  ) {
    warnings.push({
      code: 'no-upstream-image',
      component,
      device,
      message:
        `${id} runs ${ctx.firmwareName} ${detected}, a build no shipped template publishes an ` +
        `image for (a vendor's own firmware); heliup leaves it on ${detected}`,
    });
    return {
      id,
      device,
      ...(escIndex !== undefined ? { escIndex } : {}),
      component,
      kind: 'noop',
      current: detected,
      reason:
        `${ctx.firmwareName} is a factory build with no upstream image, so there is nothing ` +
        `to upgrade it to; heliup leaves ${detected} in place`,
      dependsOn: [],
      requiresBackup: false,
    };
  }

  const installed: InstalledFirmware = {
    version: detected,
    ...(ctx.installedSha256 !== undefined ? { sha256: ctx.installedSha256 } : {}),
  };
  const resolved = resolveFirmwareTarget(intent, ctx, component, device, manifest, library);

  if (firmwareMatches(installed, resolved)) {
    return {
      id,
      device,
      ...(escIndex !== undefined ? { escIndex } : {}),
      component,
      kind: 'noop',
      current: detected,
      target: resolved.displayTarget,
      reason: resolved.noopReason,
      dependsOn: [],
      requiresBackup: false,
    };
  }

  const verb = device === 'radio-sd' ? 'sync' : 'flash';
  const sameVersionHashMismatch =
    !resolved.requireSha256Match &&
    detected === resolved.version &&
    installed.sha256 !== undefined &&
    resolved.expectedSha256 !== undefined;
  const currentLabel =
    sameVersionHashMismatch && installed.sha256 !== undefined
      ? `${detected} (${installed.sha256.slice(0, 6)})`
      : detected;
  const reason =
    intent.kind === 'library'
      ? `library build ${intent.label} (${intent.sha256.slice(0, 8)}); ` +
        'heliup cannot verify the installed sha256, so it plans the write'
      : sameVersionHashMismatch && installed.sha256 !== undefined && resolved.expectedSha256 !== undefined
        ? `${detected} (${installed.sha256.slice(0, 6)}) does not match the official ` +
          `${resolved.version} build (${resolved.expectedSha256.slice(0, 6)}); ${verb} ${resolved.version}`
        : versionDirection(detected, resolved.version) === 'backward'
          ? `${detected} is NEWER than the intended ${resolved.version}; ${
              device === 'radio-sd' ? 'syncing' : 'flashing'
            } it moves this device BACKWARDS to ${resolved.version}`
          : `${detected} is not the intended ${resolved.version}; ${verb} ${resolved.version}`;

  if (resolved.missingArtifactWarning !== undefined) {
    warnings.push({
      code: 'artifact-missing',
      component,
      device,
      message: resolved.missingArtifactWarning,
    });
  }

  return {
    id,
    device,
    ...(escIndex !== undefined ? { escIndex } : {}),
    component,
    kind: device === 'radio-sd' ? 'sync-files' : 'flash',
    current: currentLabel,
    target: resolved.displayTarget,
    reason,
    dependsOn: [],
    requiresBackup: true,
    ...(resolved.artifact !== undefined ? { artifact: resolved.artifact } : {}),
  };
}

/**
 * Compute the actions needed to move an aircraft (and optionally its radio)
 * onto its devices' INTENTS. Pure: no detection, no flashing, no persistence,
 * and no baseline threading — the plan is derived per device from
 * (reading, intent), with the manifest consulted only as knowledge
 * ({@link PlanUpgradeOptions.manifest}).
 *
 * Ordering encodes real-world constraints: the FC is flashed first, and
 * passthrough targets (ESC, ELRS receiver) depend on it — if the FC flash
 * fails, the aircraft stays coherent on its previous versions for rollback.
 */
export function planUpgrade(options: PlanUpgradeOptions): Plan {
  const { aircraft, radio, manifest } = options;
  const warnings: PlanWarning[] = [];
  const actions: PlanAction[] = [];

  if (aircraft) {
    // A list rather than a map keyed by device: the ESC is no longer one
    // device, so a map by `DeviceKind` cannot hold the plan any more.
    const aircraftActions: PlanAction[] = [];
    // ONE STEP PER ESC when a scan has read them individually (`esc-0`,
    // `esc-1`, … keys). Each is judged from its OWN (reading, intent), so a
    // stale tail can no longer hide behind a current main — the plan says
    // which ESC, and `escIndex` carries the address the write actually needs.
    // The caller resolves each id's intent (`intentFor`), so a per-ESC PIN
    // reaches only its own step while the class slot's desire reaches them
    // all; the COLLECTIVE `esc` slot carries the class desire and never a
    // per-device pin — one step covers every ESC fitted, and honouring
    // `esc-1`'s pin there would hold the main motor back too.
    const slots: readonly AircraftDeviceId[] = ['fc', ...escSlotIds(aircraft.devices), 'rx'];
    for (const id of slots) {
      const hardware =
        aircraft.hardwareTarget !== undefined ? { hardwareTarget: aircraft.hardwareTarget } : {};
      const reading = aircraft.devices[id];
      const action = actionForDevice(
        {
          id,
          detected: reading?.version,
          ...(reading?.intent !== undefined ? { intent: reading.intent } : {}),
          ...(reading?.firmwareName !== undefined ? { firmwareName: reading.firmwareName } : {}),
          ...(reading?.installedSha256 !== undefined
            ? { installedSha256: reading.installedSha256 }
            : {}),
          ...hardware,
        },
        manifest,
        options.library,
        warnings,
      );
      if (action) aircraftActions.push(action);
    }
    const fcAction = aircraftActions.find((action) => action.id === 'fc');
    if (fcAction && fcAction.kind === 'flash') {
      for (const [index, action] of aircraftActions.entries()) {
        if (action.device === 'fc' || action.kind !== 'flash') continue;
        // Every passthrough action depends on the FC flash, and with several
        // ESC steps that is several dependents rather than one.
        aircraftActions[index] = { ...action, dependsOn: ['fc'] };
      }
    }
    actions.push(...aircraftActions);
  }

  if (radio) {
    for (const id of RADIO_DEVICE_IDS) {
      const reading = radio.devices[id];
      const action = actionForDevice(
        {
          id,
          detected: reading?.version,
          ...(reading?.intent !== undefined ? { intent: reading.intent } : {}),
          ...(reading?.installedSha256 !== undefined
            ? { installedSha256: reading.installedSha256 }
            : {}),
        },
        manifest,
        options.library,
        warnings,
      );
      if (!action) continue;
      actions.push(action);
      if (id === 'sd' && action.kind === 'sync-files' && action.target !== undefined) {
        for (const other of radio.otherLinkedBaselines ?? []) {
          const otherSpec = other.componentSpec('lua-suite');
          if (otherSpec && !satisfies(action.target, otherSpec.compatible)) {
            warnings.push({
              code: 'shared-lua-conflict',
              component: 'lua-suite',
              device: 'radio-sd',
              message: `lua-suite ${action.target} would break linked aircraft on baseline ${other.id} (needs ${otherSpec.compatible})`,
            });
          }
        }
      }
    }
  }

  return {
    id: options.planId ?? 'plan-intents',
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    ...(aircraft !== undefined ? { aircraftId: aircraft.id } : {}),
    ...(radio !== undefined ? { radioId: radio.id } : {}),
    actions,
    warnings,
  };
}

export interface PlanRollbackOptions {
  readonly snapshot: SettingsSnapshot;
  readonly aircraft: PlanAircraftInput;
  /** Used to look up flash artifacts for the snapshot's baseline, when available. */
  readonly manifest?: ResolvedManifest;
  readonly planId?: string;
  readonly now?: () => Date;
}

/**
 * Plan a unit rollback of an aircraft to a settings snapshot: reflash every
 * component whose version drifted from the snapshot, then restore the
 * settings dump. The radio's Lua suite is planned separately by pointing
 * planUpgrade at the snapshot's baseline.
 */
export function planRollback(options: PlanRollbackOptions): Plan {
  const { snapshot, aircraft } = options;
  const warnings: PlanWarning[] = [];
  const actions: PlanAction[] = [];
  const baseline =
    snapshot.baselineId === undefined
      ? undefined
      : options.manifest?.tryBaseline(snapshot.baselineId);

  let fcFlashPlanned = false;
  // A rollback restores a SNAPSHOT, and a snapshot records one version per
  // component — so the ESC slot is always the COLLECTIVE `esc`, whatever a
  // sweep read: there is no per-ESC target in a snapshot to give each ESC a
  // step of its own.
  const rollbackSlots: readonly AircraftDeviceId[] = ['fc', 'esc', 'rx'];
  for (const id of rollbackSlots) {
    const device = deviceKindOf(id);
    const component = deviceComponentOf(id);
    const target = snapshot.versions[component];
    if (target === undefined) continue;
    const current = aircraft.devices[id]?.version;
    if (current === target) {
      actions.push({
        id,
        device,
        component,
        kind: 'noop',
        current,
        target,
        reason: `already at snapshot version ${target}`,
        dependsOn: [],
        requiresBackup: false,
      });
      continue;
    }
    const dependsOn = id !== 'fc' && fcFlashPlanned ? ['fc'] : [];
    let artifact = undefined;
    if (id === 'fc') {
      fcFlashPlanned = true;
      artifact =
        baseline !== undefined && aircraft.hardwareTarget !== undefined
          ? baseline.artifactFor(component, aircraft.hardwareTarget)
          : undefined;
      // **THE BASELINE MUST ACTUALLY INSTALL THE VERSION BEING ROLLED BACK TO.**
      //
      // `artifactFor` has no version dimension — it answers "this baseline's
      // image for this MCU" — so a snapshot whose `baselineId` and whose
      // `versions` come from opposite sides of an upgrade resolves an artifact that is the
      // WRONG FIRMWARE, silently. That is not hypothetical: the app pinned the
      // aircraft to the upgrade TARGET before planning, so a pre-flash snapshot
      // taken on 4.5.1 was stamped `baselineId: rf-2.3`, and a rollback to 4.5.1
      // carried the 4.6.0 image with no warning at all. Running it would mass
      // erase the FC, write the wrong firmware, fail `verify('4.5.1')`, and
      // then SKIP the settings restore as a failed dependency — leaving a
      // wiped flight controller on defaults with nothing put back.
      //
      // Checked here rather than only at the call site because this is the
      // point of harm: every route to a wrong `baselineId` passes through it.
      const installs = baseline?.installTarget(component);
      if (artifact !== undefined && installs !== undefined && installs !== target) {
        warnings.push({
          code: 'artifact-mismatch',
          component,
          device,
          message:
            `snapshot ${snapshot.id} names baseline ${snapshot.baselineId ?? '(none)'}, which installs ` +
            `${component} ${installs} — not the ${target} this rollback is for. Refusing to ` +
            'flash a version the plan does not name.',
        });
        artifact = undefined;
      }
      if (artifact === undefined) {
        warnings.push({
          code: 'artifact-missing',
          component,
          device,
          message: `no ${component} artifact available for rolling back to ${target}`,
        });
      }
    }
    actions.push({
      // No `escIndex`, ever: rolling one of two ESCs back is a job for the
      // byte-exact ESC backup, which knows which ESC it came off — staged as
      // its own `restore-image` step (`plan/restore.ts`).
      id,
      device,
      component,
      kind: 'flash',
      ...(current !== undefined ? { current } : {}),
      target,
      ...(artifact !== undefined ? { artifact } : {}),
      reason: `roll back to snapshot version ${target}`,
      dependsOn,
      requiresBackup: true,
    });
  }

  if (snapshot.settingsDump !== undefined) {
    actions.push({
      id: 'fc-settings',
      device: 'fc',
      component: 'rotorflight',
      kind: 'restore-settings',
      snapshotId: snapshot.id,
      reason: `restore settings from snapshot ${snapshot.id}`,
      dependsOn: fcFlashPlanned ? ['fc'] : [],
      requiresBackup: true,
    });
  }

  return {
    id: options.planId ?? `rollback-${snapshot.id}`,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    targetBaselineId: snapshot.baselineId ?? `snapshot-${snapshot.id}`,
    aircraftId: aircraft.id,
    actions,
    warnings,
  };
}
