// SPDX-License-Identifier: GPL-3.0-only

import {
  AIRCRAFT_DEVICE_IDS,
  Registry,
  appliedIntentOf,
  baselineInstalling,
  compareVersions,
  deviceComponentOf,
  firmwareFamilyLabel,
  intentFor,
  satisfies,
  tryParseRange,
  tryParseVersion,
  type Aircraft,
  type ComponentId,
  type DesiredIntent,
  type DeviceId,
  type DeviceIntents,
  type FcIdentity,
  type LibraryEntry,
  type Plan,
  type PlanAction,
  type Radio,
  type ResolvedBaseline,
  type ResolvedManifest,
} from '@heliup/core';
import {
  installedFirmwareSha256Map,
  planAircraftJob,
  type DetectResult,
  type JobPlan,
} from '@heliup/flows';

export type DotTone = 'ok' | 'warn' | 'err' | 'idle';

export type RowStatusKind =
  | 'up-to-date'
  | 'needs-update'
  | 'not-scanned'
  | 'no-target'
  | 'unknown';

export interface RowStatus {
  readonly kind: RowStatusKind;
  readonly label: string;
  readonly tone: DotTone;
}

export function rowNeedsChange(status: RowStatus): boolean {
  return status.kind === 'needs-update';
}

export function orderedBaselines(manifest: ResolvedManifest): readonly ResolvedBaseline[] {
  return [...manifest.baselines].reverse();
}

export function manifestVersionsForComponent(
  manifest: ResolvedManifest,
  component: ComponentId,
): readonly string[] {
  return manifest.versionsFor(component);
}

export function isDevicePinned(aircraft: Aircraft, deviceId: DeviceId): boolean {
  const kind = intentFor(aircraft.intents, deviceId)?.kind;
  return kind === 'pinned' || kind === 'library';
}

export function defaultRelease(manifest: ResolvedManifest): ResolvedBaseline | undefined {
  return (
    manifest.latest('latest') ??
    manifest.latest('stable') ??
    orderedBaselines(manifest)[0]
  );
}

export type ReleaseLabelScope = 'aircraft' | 'radio-sd' | 'radio-rf';

function releaseLabelEntries(scope: ReleaseLabelScope): readonly (readonly [DeviceId, ComponentId])[] {
  switch (scope) {
    case 'aircraft':
      return [
        ['fc', 'rotorflight'],
        ['esc', 'am32'],
      ];
    case 'radio-sd':
      return [['sd', 'lua-suite']];
    case 'radio-rf':
      return [
        ['fw', 'edgetx'],
        ['rf', 'elrs'],
      ];
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

export function channelLabel(baseline: ResolvedBaseline): string {
  return baseline.channel === 'latest'
    ? 'Latest'
    : baseline.channel === 'stable'
      ? 'Current'
      : baseline.channel === 'candidate'
        ? 'RC'
        : baseline.channel;
}

const CHANNEL_ORDER: Readonly<Record<string, number>> = {
  stable: 0,
  latest: 1,
  candidate: 2,
};

export function orderedChannelBaselines(
  baselines: readonly ResolvedBaseline[],
): readonly ResolvedBaseline[] {
  return [...baselines].sort((a, b) => {
    const rankA = CHANNEL_ORDER[a.channel] ?? 99;
    const rankB = CHANNEL_ORDER[b.channel] ?? 99;
    return rankA - rankB;
  });
}

export function releaseLabel(
  baseline: ResolvedBaseline,
  scope: ReleaseLabelScope = 'aircraft',
): string {
  const versions = releaseLabelEntries(scope)
    .map(([deviceId, componentId]) => {
      const version = baseline.installTarget(componentId);
      return version !== undefined ? `${firmwareFamilyLabel(deviceId)} ${version}` : undefined;
    })
    .filter((v): v is string => v !== undefined)
    .join(' · ');
  const tag = channelLabel(baseline);
  return versions !== '' ? `${versions} (${tag})` : `${tag} (${baseline.id})`;
}

export function effectiveAircraftBaseline(
  aircraft: Aircraft,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const id = aircraft.appliedTemplate?.templateId;
  return (id !== undefined ? manifest.tryBaseline(id) : undefined) ?? defaultRelease(manifest);
}

export function effectiveRadioBaseline(
  radio: Radio | undefined,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const id = radio?.appliedTemplate?.templateId;
  return (id !== undefined ? manifest.tryBaseline(id) : undefined) ?? defaultRelease(manifest);
}

export function effectiveIntentFor(
  intents: Aircraft['intents'] | Radio['intents'],
  deviceId: DeviceId,
  installed: string | undefined,
  fallbackBaseline: ResolvedBaseline | undefined,
): ReturnType<typeof appliedIntentOf> {
  const existing = appliedIntentOf(intentFor(intents, deviceId), installed);
  if (existing !== undefined) return existing;
  const componentId = deviceComponentOf(deviceId);
  const target = fallbackBaseline?.installTarget(componentId);
  if (target === undefined || fallbackBaseline === undefined) return undefined;
  return {
    kind: 'desired',
    version: target,
    templateId: fallbackBaseline.id,
    appliedAt: '',
  };
}

export function activeTargetVersion(
  intents: Aircraft['intents'] | Radio['intents'],
  deviceId: DeviceId,
  installed: string | undefined,
  fallbackBaseline?: ResolvedBaseline,
): string | undefined {
  const intent = effectiveIntentFor(intents, deviceId, installed, fallbackBaseline);
  if (intent === undefined) return undefined;
  if (intent.kind === 'library') {
    return `${intent.label} (${intent.sha256.slice(0, 6)})`;
  }
  return intent.version;
}

/**
 * Return a shallow view of `aircraft` with desired intents derived from
 * `fallback` for any unset class slots, without mutating `aircraft` or
 * `Registry`. Pinned intents are preserved intact.
 */
export function withFallbackIntents(aircraft: Aircraft, fallback: ResolvedBaseline): Aircraft {
  const intents: DeviceIntents = { ...(aircraft.intents ?? {}) };
  for (const slot of AIRCRAFT_DEVICE_IDS) {
    const target = fallback.installTarget(deviceComponentOf(slot));
    const desired: DesiredIntent | undefined =
      target !== undefined
        ? { kind: 'desired', version: target, templateId: fallback.id, appliedAt: '' }
        : undefined;
    const current = intents[slot];
    if (current?.kind === 'pinned' || current?.kind === 'library') {
      const { displaced: _displaced, ...pin } = current;
      intents[slot] = desired !== undefined ? { ...pin, displaced: desired } : pin;
    } else if (current === undefined && desired !== undefined) {
      intents[slot] = desired;
    }
  }
  return { ...aircraft, intents };
}

function synthesizeIdentity(aircraft: Aircraft): FcIdentity {
  return {
    variant: 'RTFL',
    fcVersion: aircraft.devices.fc?.version ?? '',
    apiVersion: '',
    uid: aircraft.stm32Uid ?? '',
    ...(aircraft.hardwareTarget !== undefined ? { targetName: aircraft.hardwareTarget } : {}),
    ...(aircraft.boardName !== undefined ? { boardName: aircraft.boardName } : {}),
    ...(aircraft.manufacturerId !== undefined ? { manufacturerId: aircraft.manufacturerId } : {}),
  };
}

/**
 * Return a shallow preview view of `aircraft` with desired intents replaced
 * from `target` for every class slot, without mutating `aircraft` or
 * `Registry`. Pinned intents are preserved intact, with their `displaced`
 * desire updated.
 */
export function withTargetIntents(aircraft: Aircraft, target: ResolvedBaseline): Aircraft {
  const intents: DeviceIntents = { ...(aircraft.intents ?? {}) };
  for (const slot of AIRCRAFT_DEVICE_IDS) {
    const ver = target.installTarget(deviceComponentOf(slot));
    const desired: DesiredIntent | undefined =
      ver !== undefined
        ? { kind: 'desired', version: ver, templateId: target.id, appliedAt: '' }
        : undefined;
    const current = intents[slot];
    if (current?.kind === 'pinned' || current?.kind === 'library') {
      const { displaced: _displaced, ...pin } = current;
      intents[slot] = desired !== undefined ? { ...pin, displaced: desired } : pin;
    } else if (desired !== undefined) {
      intents[slot] = desired;
    } else if (current?.kind === 'desired') {
      delete intents[slot];
    }
  }
  return { ...aircraft, intents };
}

/**
 * Compute the Overview plan using the exact same `planAircraftJob` planner
 * that `Update All` executes via `createJobRunner`.
 */
export function planAircraftView(input: {
  readonly aircraft: Aircraft;
  readonly manifest: ResolvedManifest;
  readonly targetBaseline?: ResolvedBaseline;
  readonly identity?: FcIdentity;
  readonly library?: readonly LibraryEntry[];
  readonly registry?: Registry;
}): JobPlan {
  const { aircraft, manifest, targetBaseline, registry } = input;
  let plannedAircraft = aircraft;
  if (targetBaseline !== undefined && targetBaseline.id !== aircraft.appliedTemplate?.templateId) {
    plannedAircraft = withTargetIntents(aircraft, targetBaseline);
  } else if (aircraft.appliedTemplate === undefined) {
    const fallback = defaultRelease(manifest);
    if (fallback !== undefined) plannedAircraft = withFallbackIntents(aircraft, fallback);
  }
  const detect: DetectResult = {
    identity: input.identity ?? synthesizeIdentity(aircraft),
    aircraft: plannedAircraft,
    changes: [],
    raw: [],
  };
  const library = input.library ?? registry?.libraryEntries();
  const installedSha256 =
    registry !== undefined ? installedFirmwareSha256Map(registry, aircraft.id) : undefined;
  return planAircraftJob({
    detect,
    manifest,
    ...(library !== undefined ? { library } : {}),
    ...(installedSha256 !== undefined ? { installedSha256 } : {}),
  });
}

export type CommitButtonState =
  | { readonly kind: 'update'; readonly label: string }
  | { readonly kind: 'apply'; readonly label: string }
  | { readonly kind: 'up-to-date'; readonly label: string };

export function commitButtonState(
  changes: readonly PlanAction[],
  _previewBaselineId?: string | undefined,
  _activeTemplateId?: string | undefined,
): CommitButtonState {
  if (changes.length > 0) {
    const allUpgrades = changes.every((action) => {
      if (action.current === undefined) return true;
      if (action.target === undefined) return false;
      const cmp = safeCompareVersion(action.current, action.target);
      return cmp !== undefined && cmp < 0;
    });
    return allUpgrades
      ? { kind: 'update', label: `Update (${changes.length})` }
      : { kind: 'apply', label: `Apply (${changes.length})` };
  }
  return { kind: 'up-to-date', label: 'Up to date' };
}

export function actionableChanges(plan: Plan): readonly PlanAction[] {
  return plan.actions.filter((a) => a.kind !== 'noop');
}

export function baselineForElrsAircraft(
  aircraft: Aircraft,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const rxIntent = appliedIntentOf(intentFor(aircraft.intents, 'rx'), aircraft.devices.rx?.version);
  const fcIntent = appliedIntentOf(intentFor(aircraft.intents, 'fc'), aircraft.devices.fc?.version);
  return (
    (rxIntent !== undefined
      ? baselineInstalling(
          manifest,
          'elrs',
          rxIntent.version,
          rxIntent.kind === 'desired' ? rxIntent.templateId : undefined,
        )
      : undefined) ??
    (fcIntent !== undefined
      ? baselineInstalling(
          manifest,
          'rotorflight',
          fcIntent.version,
          fcIntent.kind === 'desired' ? fcIntent.templateId : undefined,
        )
      : undefined) ??
    effectiveAircraftBaseline(aircraft, manifest)
  );
}

export function baselineForElrsRadio(
  radio: Radio | undefined,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const rfIntent = appliedIntentOf(intentFor(radio?.intents, 'rf'), radio?.devices.rf?.version);
  return (
    (rfIntent !== undefined
      ? baselineInstalling(
          manifest,
          'elrs',
          rfIntent.version,
          rfIntent.kind === 'desired' ? rfIntent.templateId : undefined,
        )
      : undefined) ?? effectiveRadioBaseline(radio, manifest)
  );
}

export function baselineForRadioLua(
  radio: Radio,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const sdIntent = appliedIntentOf(intentFor(radio.intents, 'sd'), radio.devices.sd?.version);
  if (sdIntent !== undefined) {
    const resolved = baselineInstalling(
      manifest,
      'lua-suite',
      sdIntent.version,
      sdIntent.kind === 'desired' ? sdIntent.templateId : undefined,
    );
    if (resolved !== undefined) return resolved;
  }
  return effectiveRadioBaseline(radio, manifest);
}

export function baselineForRadioFw(
  radio: Radio,
  manifest: ResolvedManifest,
): ResolvedBaseline | undefined {
  const fwIntent = appliedIntentOf(intentFor(radio.intents, 'fw'), radio.devices.fw?.version);
  if (fwIntent !== undefined) {
    const resolved = baselineInstalling(
      manifest,
      'edgetx',
      fwIntent.version,
      fwIntent.kind === 'desired' ? fwIntent.templateId : undefined,
    );
    if (resolved !== undefined) return resolved;
  }
  return effectiveRadioBaseline(radio, manifest);
}

export function safeCompareVersion(
  installed: string | undefined,
  target: string | undefined,
): number | undefined {
  if (installed === undefined || target === undefined) return undefined;
  const va = tryParseVersion(installed);
  const vb = tryParseVersion(target);
  if (va === null || vb === null) return installed === target ? 0 : undefined;
  return compareVersions(va, vb);
}

export function rowStatus(installed: string | undefined, target: string | undefined): RowStatus {
  if (installed === undefined) return { kind: 'not-scanned', label: 'Not scanned', tone: 'idle' };
  if (target === undefined) return { kind: 'no-target', label: 'No target', tone: 'idle' };
  const installedVer = tryParseVersion(installed);
  const targetVer = tryParseVersion(target);
  if (targetVer !== null) {
    if (installedVer === null) {
      return installed === target
        ? { kind: 'up-to-date', label: 'Up to date', tone: 'ok' }
        : { kind: 'unknown', label: 'Unknown version', tone: 'idle' };
    }
    return compareVersions(installedVer, targetVer) === 0
      ? { kind: 'up-to-date', label: 'Up to date', tone: 'ok' }
      : { kind: 'needs-update', label: 'Needs update', tone: 'warn' };
  }
  const range = tryParseRange(target);
  if (range !== null) {
    if (installedVer === null) return { kind: 'unknown', label: 'Unknown version', tone: 'idle' };
    return satisfies(installedVer, range)
      ? { kind: 'up-to-date', label: 'Up to date', tone: 'ok' }
      : { kind: 'needs-update', label: 'Needs update', tone: 'warn' };
  }
  return installed === target
    ? { kind: 'up-to-date', label: 'Up to date', tone: 'ok' }
    : { kind: 'needs-update', label: 'Needs update', tone: 'warn' };
}

export interface DeviceRowPresentation {
  readonly status: RowStatus;
  readonly displayInstalled: string | undefined;
  readonly displayTarget: string | undefined;
}

/**
 * Single presentation model for every Overview device row (Aircraft & Radio).
 *
 * - `live: true`  — hardware is connected right now; `ok`/`warn` tones apply.
 * - `live: false` — cached reading from an offline device; never renders live
 *   green/amber status dots, always muted `idle` with honest "Last seen …".
 */
export function deviceRowPresentation(input: {
  readonly installed: string | undefined;
  readonly target: string | undefined;
  readonly action?: PlanAction;
  readonly live: boolean;
}): DeviceRowPresentation {
  const { installed, target, action, live } = input;
  let base: RowStatus;
  let displayInstalled = installed;
  let displayTarget = target;

  if (action?.kind === 'noop') {
    base = { kind: 'up-to-date', label: 'Up to date', tone: 'ok' };
    displayTarget = installed;
  } else if (action?.kind === 'flash' || action?.kind === 'sync-files') {
    displayInstalled = action.current ?? installed;
    base = { kind: 'needs-update', label: 'Needs update', tone: 'warn' };
  } else {
    base = rowStatus(installed, target);
  }

  if (!live) {
    return {
      status: {
        kind: base.kind,
        label: base.kind === 'up-to-date' ? 'Last seen up to date' : base.label,
        tone: 'idle',
      },
      displayInstalled,
      displayTarget,
    };
  }
  return { status: base, displayInstalled, displayTarget };
}
