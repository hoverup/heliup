// SPDX-License-Identifier: GPL-3.0-only

import { COMPONENT_IDS, type ComponentId } from '../devices.js';
import { compareVersions, tryParseVersion } from '../version/version.js';
import { satisfies } from '../version/range.js';
import { parseManifest } from './parse.js';
import type {
  ArtifactRef,
  Channel,
  Baseline,
  Manifest,
  ManifestReleases,
  Preset,
  VersionSpec,
} from './types.js';

export class UnknownBaselineError extends Error {
  constructor(readonly baselineId: string) {
    super(`unknown baseline "${baselineId}"`);
    this.name = 'UnknownBaselineError';
  }
}

export class ResolvedBaseline {
  constructor(readonly def: Baseline) {}

  get id(): string {
    return this.def.id;
  }

  get channel(): Channel {
    return this.def.channel;
  }

  /** The exact Rotorflight version this baseline installs; orders baselines within a channel. */
  get anchorVersion(): string {
    return this.def.components.rotorflight.recommended!;
  }

  componentSpec(component: ComponentId): VersionSpec | undefined {
    return this.def.components[component];
  }

  /** The exact version heliup would install for this component, if the baseline pins one. */
  installTarget(component: ComponentId): string | undefined {
    return this.def.components[component]?.recommended;
  }

  artifactFor(component: ComponentId, hardwareTarget: string): ArtifactRef | undefined {
    return this.def.artifacts?.[component]?.targets[hardwareTarget];
  }

  /**
   * The board configuration for a unified-target FC, keyed by
   * `<manufacturerId>-<boardName>` ({@link boardConfigKey}).
   *
   * Separate from {@link artifactFor} because it answers a different question:
   * that one is "which image for this MCU", this one is "which board is this".
   * A flash needs both, and heliup shipped only the first — writing a generic
   * STM32F405 image to a Goosky and losing its pin map, gyro orientation and
   * ESC telemetry with no warning at all.
   */
  boardConfigFor(component: ComponentId, boardKey: string): ArtifactRef | undefined {
    return this.def.artifacts?.[component]?.boardConfigs?.[boardKey];
  }

  /**
   * Every board this baseline has a config for. Exists for the one flow that
   * cannot read the key off the live board: DFU recovery, where a dead board
   * heliup has never detected leaves the operator to name it themselves.
   */
  boardConfigKeys(component: ComponentId): readonly string[] {
    return Object.keys(this.def.artifacts?.[component]?.boardConfigs ?? {});
  }

  /** Every target this baseline publishes an image for (MCU, AM32 firmware name, …). */
  artifactTargets(component: ComponentId): readonly string[] {
    return Object.keys(this.def.artifacts?.[component]?.targets ?? {});
  }
}

function compareVersionStringsDesc(a: string, b: string): number {
  const va = tryParseVersion(a);
  const vb = tryParseVersion(b);
  if (va !== null && vb !== null) return compareVersions(vb, va);
  if (va !== null) return -1;
  if (vb !== null) return 1;
  return b.localeCompare(a);
}

export class ResolvedManifest {
  private readonly byId = new Map<string, ResolvedBaseline>();
  readonly baselines: readonly ResolvedBaseline[];
  readonly presets: readonly Preset[];
  readonly releases: ManifestReleases;

  constructor(readonly manifest: Manifest) {
    this.baselines = manifest.baselines.map((def) => new ResolvedBaseline(def));
    for (const baseline of this.baselines) this.byId.set(baseline.id, baseline);
    this.presets = manifest.presets;
    this.releases = manifest.releases ?? {};
  }

  baseline(id: string): ResolvedBaseline {
    const found = this.byId.get(id);
    if (!found) throw new UnknownBaselineError(id);
    return found;
  }

  tryBaseline(id: string): ResolvedBaseline | undefined {
    return this.byId.get(id);
  }

  /**
   * Ordered list of baselines matching `hintBaselineId` first, then the rest.
   */
  private orderedBaselinesWithHint(hintBaselineId?: string): readonly ResolvedBaseline[] {
    const hinted = hintBaselineId !== undefined ? this.tryBaseline(hintBaselineId) : undefined;
    return hinted !== undefined
      ? [hinted, ...this.baselines.filter((baseline) => baseline.id !== hinted.id)]
      : this.baselines;
  }

  /**
   * Every known installable version for `component`, deduplicated across
   * `baselines` and `releases`, sorted newest-first by version precedence.
   */
  versionsFor(component: ComponentId): readonly string[] {
    const seen = new Set<string>();
    for (const baseline of this.baselines) {
      const version = baseline.installTarget(component);
      if (version !== undefined) seen.add(version);
    }
    for (const version of Object.keys(this.releases[component] ?? {})) {
      seen.add(version);
    }
    return [...seen].sort(compareVersionStringsDesc);
  }

  /**
   * Resolve a target artifact for an exact `(component, version, target)`
   * triple, checking matching baselines first (hinted baseline first) and
   * falling back to `releases[component]?.[version]`.
   */
  artifactForVersion(
    component: ComponentId,
    version: string,
    target: string,
    hintBaselineId?: string,
  ): ArtifactRef | undefined {
    for (const baseline of this.orderedBaselinesWithHint(hintBaselineId)) {
      if (baseline.installTarget(component) !== version) continue;
      const found = baseline.artifactFor(component, target);
      if (found !== undefined) return found;
    }
    return this.releases[component]?.[version]?.targets[target];
  }

  /**
   * Resolve a board configuration artifact for an exact `(component, version, boardKey)`
   * triple, checking matching baselines first (hinted baseline first) and
   * falling back to `releases[component]?.[version]`.
   */
  boardConfigForVersion(
    component: ComponentId,
    version: string,
    boardKey: string,
    hintBaselineId?: string,
  ): ArtifactRef | undefined {
    for (const baseline of this.orderedBaselinesWithHint(hintBaselineId)) {
      if (baseline.installTarget(component) !== version) continue;
      const found = baseline.boardConfigFor(component, boardKey);
      if (found !== undefined) return found;
    }
    return this.releases[component]?.[version]?.boardConfigs?.[boardKey];
  }

  /**
   * Newest baseline in a channel, ordered by anchor (Rotorflight) version.
   * On an anchor tie the earliest-listed baseline wins, so ordering is stable.
   */
  latest(channel: Channel): ResolvedBaseline | undefined {
    let best: ResolvedBaseline | undefined;
    for (const baseline of this.baselines) {
      if (baseline.channel !== channel) continue;
      if (!best || compareVersions(baseline.anchorVersion, best.anchorVersion) > 0) best = baseline;
    }
    return best;
  }

  presetsFor(baselineId: string): Preset[] {
    return this.presets.filter((p) => p.appliesTo === baselineId);
  }
}

/** Parse raw manifest JSON and index it for resolution. */
export function loadManifest(input: unknown): ResolvedManifest {
  return new ResolvedManifest(parseManifest(input));
}

/**
 * Look up whether a raw artifact SHA-256 already matches an official pinned
 * artifact in the signed manifest for `component`, returning its manifest
 * version if so (checking newest-listed baselines first, then `releases`
 * newest-first).
 */
export function findManifestVersionBySha256(
  manifest: ResolvedManifest,
  component: ComponentId,
  sha256: string,
): string | undefined {
  const needle = sha256.toLowerCase();
  for (const baseline of [...manifest.baselines].reverse()) {
    const version = baseline.installTarget(component);
    if (version === undefined) continue;
    const byTarget = baseline.def.artifacts?.[component]?.targets;
    if (byTarget === undefined) continue;
    for (const artifact of Object.values(byTarget)) {
      if (artifact.sha256.toLowerCase() === needle) return version;
    }
  }
  const releaseMap = manifest.releases[component];
  if (releaseMap !== undefined) {
    const sortedVersions = Object.keys(releaseMap).sort(compareVersionStringsDesc);
    for (const version of sortedVersions) {
      const byTarget = releaseMap[version]?.targets;
      if (byTarget === undefined) continue;
      for (const artifact of Object.values(byTarget)) {
        if (artifact.sha256.toLowerCase() === needle) return version;
      }
    }
  }
  return undefined;
}

export type ComponentStatus =
  | 'ok'
  | 'mismatch'
  | 'not-detected'
  | 'not-in-set'
  /**
   * Something was detected, and heliup cannot judge it.
   *
   * NOT a synonym for `mismatch`. `satisfies` returns false for anything it
   * cannot parse, so folding the two together renders a reading heliup never
   * understood as "out of date" — which invites a flash chosen on the strength
   * of a version nobody read. The device-tree layer has refused that comparison
   * since it was written; this is the same refusal at the level that actually
   * produces the verdict.
   */
  | 'unknown-version';

export interface ComponentEvaluation {
  readonly component: ComponentId;
  readonly status: ComponentStatus;
  readonly detected?: string;
  readonly spec?: VersionSpec;
}

export interface BaselineEvaluation {
  readonly baselineId: string;
  /** True when nothing detected contradicts the baseline (missing detections don't fail it). */
  readonly ok: boolean;
  readonly components: readonly ComponentEvaluation[];
}

/** Compare detected component versions against a baseline's compatibility ranges. */
export interface EvaluateBaselineOptions {
  /** Restrict the verdict to these components. Defaults to all five. */
  readonly components?: readonly ComponentId[];
}

export function evaluateBaseline(
  baseline: ResolvedBaseline,
  detected: Readonly<Partial<Record<ComponentId, string>>>,
  options: EvaluateBaselineOptions = {},
): BaselineEvaluation {
  const components: ComponentEvaluation[] = [];
  // Default to every component, so planners that reason about a whole system
  // are unchanged. A caller looking at ONE aircraft passes AIRCRAFT_COMPONENTS,
  // because there is no route through that USB cable by which the radio's
  // EdgeTX or Lua suite could ever be detected — reporting them as
  // "not detected yet" under a heading about one helicopter states something
  // false about the helicopter.
  for (const component of options.components ?? COMPONENT_IDS) {
    const spec = baseline.componentSpec(component);
    const version = detected[component];
    if (spec === undefined) {
      if (version !== undefined) {
        components.push({ component, status: 'not-in-set', detected: version });
      }
      continue;
    }
    if (version === undefined) {
      components.push({ component, status: 'not-detected', spec });
      continue;
    }
    if (tryParseVersion(version) === null) {
      // `tryParseVersion` returns null, not undefined — a `=== undefined`
      // guard here would silently never fire.
      components.push({ component, status: 'unknown-version', detected: version, spec });
      continue;
    }
    components.push({
      component,
      status: satisfies(version, spec.compatible) ? 'ok' : 'mismatch',
      detected: version,
      spec,
    });
  }
  return {
    baselineId: baseline.id,
    ok: components.every((c) => c.status !== 'mismatch'),
    components,
  };
}

export interface SharedComponentConflict {
  readonly baselineId: string;
  readonly compatible: string;
}

export interface SharedComponentEvaluation {
  readonly component: ComponentId;
  readonly version: string;
  readonly ok: boolean;
  readonly conflicts: readonly SharedComponentConflict[];
}

/**
 * Check a candidate version of a shared component (typically the radio's Lua
 * suite) against every baseline that depends on it. A radio linked to
 * several aircraft must carry a Lua suite that satisfies all of them.
 */
export function evaluateSharedComponent(
  component: ComponentId,
  version: string,
  baselines: readonly ResolvedBaseline[],
): SharedComponentEvaluation {
  const conflicts: SharedComponentConflict[] = [];
  for (const baseline of baselines) {
    const spec = baseline.componentSpec(component);
    if (!spec) continue;
    if (!satisfies(version, spec.compatible)) {
      conflicts.push({ baselineId: baseline.id, compatible: spec.compatible });
    }
  }
  return { component, version, ok: conflicts.length === 0, conflicts };
}
