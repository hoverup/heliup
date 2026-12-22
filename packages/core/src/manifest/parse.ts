// SPDX-License-Identifier: GPL-3.0-only

import { isComponentId, type ComponentId } from '../devices.js';
import { isExactVersion, tryParseVersion } from '../version/version.js';
import { satisfies, tryParseRange } from '../version/range.js';
import type {
  ArtifactRef,
  Channel,
  ComponentArtifacts,
  Baseline,
  ComponentReleases,
  EscSettingsBundle,
  Manifest,
  ManifestReleases,
  Preset,
  VersionSpec,
} from './types.js';

export interface ManifestIssue {
  readonly path: string;
  readonly message: string;
}

export class ManifestError extends Error {
  constructor(readonly issues: readonly ManifestIssue[]) {
    super(
      `invalid manifest (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n` +
        issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n'),
    );
    this.name = 'ManifestError';
  }
}

const ID_RE = /^[a-z0-9][a-z0-9.-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const TARGET_RE = /^[A-Za-z0-9_-]+$/;
const CHANNELS: readonly Channel[] = ['stable', 'latest', 'candidate'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Issues {
  readonly list: ManifestIssue[] = [];
  add(path: string, message: string): void {
    this.list.push({ path, message });
  }
}

function parseSpec(value: unknown, path: string, issues: Issues): VersionSpec | undefined {
  let compatible: string;
  let recommended: string | undefined;
  if (typeof value === 'string') {
    compatible = value;
    recommended = isExactVersion(value) ? value : undefined;
  } else if (isRecord(value)) {
    if (typeof value.compatible !== 'string') {
      issues.add(`${path}.compatible`, 'must be a version range string');
      return undefined;
    }
    compatible = value.compatible;
    if (value.recommended !== undefined) {
      if (typeof value.recommended !== 'string') {
        issues.add(`${path}.recommended`, 'must be a version string');
        return undefined;
      }
      recommended = value.recommended;
    } else {
      recommended = isExactVersion(compatible) ? compatible : undefined;
    }
  } else {
    issues.add(path, 'must be a version range string or { compatible, recommended }');
    return undefined;
  }

  if (!tryParseRange(compatible)) {
    issues.add(`${path}.compatible`, `unparsable version range "${compatible}"`);
    return undefined;
  }
  if (recommended !== undefined) {
    if (!tryParseVersion(recommended)) {
      issues.add(`${path}.recommended`, `unparsable version "${recommended}"`);
      return undefined;
    }
    if (!satisfies(recommended, compatible)) {
      issues.add(
        `${path}.recommended`,
        `recommended version "${recommended}" does not satisfy compatible range "${compatible}"`,
      );
      return undefined;
    }
  }
  return recommended === undefined ? { compatible } : { compatible, recommended };
}

function parseArtifact(value: unknown, path: string, issues: Issues): ArtifactRef | undefined {
  if (!isRecord(value)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  const { sha256, redistributable, url, fetchFromVendorUrl, sizeBytes, escSettings } = value;
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    issues.add(`${path}.sha256`, 'must be a 64-character hex SHA-256 digest');
    return undefined;
  }
  if (typeof redistributable !== 'boolean') {
    issues.add(`${path}.redistributable`, 'must be a boolean');
    return undefined;
  }
  const artifact: {
    sha256: string;
    redistributable: boolean;
    url?: string;
    fetchFromVendorUrl?: string;
    sizeBytes?: number;
    escSettings?: readonly EscSettingsBundle[];
  } = { sha256: sha256.toLowerCase(), redistributable };
  for (const [key, raw] of [
    ['url', url],
    ['fetchFromVendorUrl', fetchFromVendorUrl],
  ] as const) {
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !/^https?:\/\//.test(raw)) {
      issues.add(`${path}.${key}`, 'must be an http(s) URL');
      return undefined;
    }
    artifact[key] = raw;
  }
  if (sizeBytes !== undefined) {
    if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
      issues.add(`${path}.sizeBytes`, 'must be a non-negative number');
      return undefined;
    }
    artifact.sizeBytes = sizeBytes;
  }
  if (escSettings !== undefined) {
    const bundles = parseEscSettings(escSettings, `${path}.escSettings`, issues);
    if (bundles === undefined) return undefined;
    artifact.escSettings = bundles;
  }
  return artifact;
}

function parseEscSettings(value: unknown, path: string, issues: Issues): EscSettingsBundle[] | undefined {
  if (!Array.isArray(value)) {
    issues.add(path, 'must be an array');
    return undefined;
  }
  const bundles: EscSettingsBundle[] = [];
  const seen = new Set<number>();
  for (const [i, raw] of value.entries()) {
    const at = `${path}[${i}]`;
    if (!isRecord(raw)) {
      issues.add(at, 'must be an object');
      return undefined;
    }
    const { escIndex, fields, reason } = raw;
    if (typeof escIndex !== 'number' || !Number.isInteger(escIndex) || escIndex < 0) {
      issues.add(`${at}.escIndex`, 'must be a non-negative integer');
      return undefined;
    }
    if (seen.has(escIndex)) {
      issues.add(`${at}.escIndex`, `ESC ${escIndex} is listed twice`);
      return undefined;
    }
    seen.add(escIndex);
    if (typeof reason !== 'string' || reason.trim() === '') {
      issues.add(`${at}.reason`, 'must say why these settings go with the image');
      return undefined;
    }
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      issues.add(`${at}.fields`, 'must name at least one setting');
      return undefined;
    }
    const parsed: Record<string, number> = {};
    for (const [name, byte] of Object.entries(fields)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
        issues.add(`${at}.fields.${name}`, 'must be an AM32 setting name');
        return undefined;
      }
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        issues.add(`${at}.fields.${name}`, 'must be a byte (0-255)');
        return undefined;
      }
      parsed[name] = byte;
    }
    bundles.push({ escIndex, fields: parsed, reason });
  }
  return bundles;
}

function parseComponentArtifacts(
  value: unknown,
  path: string,
  issues: Issues,
): ComponentArtifacts | undefined {
  if (!isRecord(value) || !isRecord(value.targets)) {
    issues.add(path, 'must be an object with a "targets" map');
    return undefined;
  }
  const targets: Record<string, ArtifactRef> = {};
  for (const [target, raw] of Object.entries(value.targets)) {
    if (!TARGET_RE.test(target)) {
      issues.add(`${path}.targets`, `invalid hardware target key "${target}"`);
      continue;
    }
    const artifact = parseArtifact(raw, `${path}.targets.${target}`, issues);
    if (artifact) targets[target] = artifact;
  }

  /*
   * BOARD CONFIGURATIONS, WHICH THIS FUNCTION USED TO DROP ON THE FLOOR.
   *
   * `boardConfigs` is declared on `ComponentArtifacts`, present in the JSON
   * Schema, pinned for all 14 boards in the shipped manifest, and read by
   * `ResolvedBaseline.boardConfigFor` — and it did not survive parsing, because
   * this returned `{ targets }` and nothing else. So `boardConfigFor` answered
   * `undefined` for every board on every manifest loaded through
   * `loadManifest`, which is every manifest heliup actually uses.
   *
   * That made the whole custom-defaults chain inert. `applyBoardConfig` refuses
   * a unified image when no configuration is pinned — correctly, because
   * writing one blank produces an aircraft with no motor or servo pins, no gyro
   * orientation and no ESC telemetry. With this dropped it refused ALWAYS,
   * naming a board configuration that was in fact pinned three lines away in
   * the JSON. The refusal is the safe direction, which is exactly why nothing
   * caught it: no aircraft was ever damaged, the FC flash simply could not run,
   * and the error blamed the manifest.
   *
   * The key is `<manufacturerId>-<boardName>` (`boardConfigKey`), so it takes
   * the same character class as a target: both come off `MSP_BOARD_INFO` and
   * neither may contain a path separator or a quote.
   */
  const boardConfigs: Record<string, ArtifactRef> = {};
  if (value.boardConfigs !== undefined) {
    if (!isRecord(value.boardConfigs)) {
      issues.add(`${path}.boardConfigs`, 'must be an object mapping board keys to artifacts');
    } else {
      for (const [board, raw] of Object.entries(value.boardConfigs)) {
        if (!TARGET_RE.test(board)) {
          issues.add(`${path}.boardConfigs`, `invalid board key "${board}"`);
          continue;
        }
        const artifact = parseArtifact(raw, `${path}.boardConfigs.${board}`, issues);
        if (artifact) boardConfigs[board] = artifact;
      }
    }
  }

  return Object.keys(boardConfigs).length > 0 ? { targets, boardConfigs } : { targets };
}

function parseBaseline(value: unknown, path: string, issues: Issues): Baseline | undefined {
  if (!isRecord(value)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  const { id, channel, components, artifacts, notes } = value;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    issues.add(`${path}.id`, 'must be a lowercase alphanumeric id (dots and dashes allowed)');
    return undefined;
  }
  if (typeof channel !== 'string' || !(CHANNELS as readonly string[]).includes(channel)) {
    issues.add(`${path}.channel`, `must be one of: ${CHANNELS.join(', ')}`);
    return undefined;
  }
  if (!isRecord(components)) {
    issues.add(`${path}.components`, 'must be an object');
    return undefined;
  }

  const parsedComponents: Partial<Record<ComponentId, VersionSpec>> = {};
  for (const [key, raw] of Object.entries(components)) {
    if (!isComponentId(key)) {
      issues.add(`${path}.components.${key}`, 'unknown component');
      continue;
    }
    const spec = parseSpec(raw, `${path}.components.${key}`, issues);
    if (spec) parsedComponents[key] = spec;
  }

  const rotorflight = parsedComponents.rotorflight;
  if (!rotorflight) {
    issues.add(
      `${path}.components.rotorflight`,
      'every baseline must include a rotorflight spec',
    );
    return undefined;
  }
  if (rotorflight.recommended === undefined) {
    issues.add(
      `${path}.components.rotorflight`,
      'rotorflight must pin an exact version or provide "recommended" (it anchors the baseline)',
    );
    return undefined;
  }

  let parsedArtifacts: Partial<Record<ComponentId, ComponentArtifacts>> | undefined;
  if (artifacts !== undefined) {
    if (!isRecord(artifacts)) {
      issues.add(`${path}.artifacts`, 'must be an object');
      return undefined;
    }
    parsedArtifacts = {};
    for (const [key, raw] of Object.entries(artifacts)) {
      if (!isComponentId(key)) {
        issues.add(`${path}.artifacts.${key}`, 'unknown component');
        continue;
      }
      const componentArtifacts = parseComponentArtifacts(raw, `${path}.artifacts.${key}`, issues);
      if (componentArtifacts) parsedArtifacts[key] = componentArtifacts;
    }
  }
  if (notes !== undefined && typeof notes !== 'string') {
    issues.add(`${path}.notes`, 'must be a string');
    return undefined;
  }

  return {
    id,
    channel: channel as Channel,
    components: parsedComponents as Baseline['components'],
    ...(parsedArtifacts !== undefined ? { artifacts: parsedArtifacts } : {}),
    ...(typeof notes === 'string' ? { notes } : {}),
  };
}

function parsePreset(value: unknown, path: string, issues: Issues): Preset | undefined {
  if (!isRecord(value)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  const { id, appliesTo, description, notes } = value;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    issues.add(`${path}.id`, 'must be a lowercase alphanumeric id (dots and dashes allowed)');
    return undefined;
  }
  if (typeof appliesTo !== 'string') {
    issues.add(`${path}.appliesTo`, 'must be a baseline id');
    return undefined;
  }
  if (typeof description !== 'string' || description.length === 0) {
    issues.add(`${path}.description`, 'must be a non-empty string');
    return undefined;
  }
  if (notes !== undefined && typeof notes !== 'string') {
    issues.add(`${path}.notes`, 'must be a string');
    return undefined;
  }
  return { id, appliesTo, description, ...(typeof notes === 'string' ? { notes } : {}) };
}

/**
 * Validate raw JSON into a normalized {@link Manifest}. Unknown top-level
 * fields (like "$schema") are ignored so consumers stay forward-compatible;
 * the JSON Schema in packages/manifest is the strict producer-side check.
 * Throws {@link ManifestError} listing every problem found.
 */
export function parseManifest(input: unknown): Manifest {
  const issues = new Issues();
  if (!isRecord(input)) {
    throw new ManifestError([{ path: '$', message: 'manifest must be a JSON object' }]);
  }
  if (input.schemaVersion !== 1) {
    issues.add('$.schemaVersion', 'must be 1');
  }
  let sequence: number | undefined;
  if (input.sequence !== undefined) {
    if (typeof input.sequence !== 'number' || !Number.isInteger(input.sequence) || input.sequence < 1) {
      issues.add('$.sequence', 'must be a positive integer');
    } else {
      sequence = input.sequence;
    }
  }
  // Accept a legacy top-level "sets" key as well as "baselines". The concept
  // was renamed from "set" to "baseline"; a manifest written before the rename
  // would otherwise parse as having no baselines at all, which is heliup
  // silently forgetting every version it manages. Nothing about the SHAPE
  // changed, so `schemaVersion` stays 1.
  const rawBaselines = input.baselines !== undefined ? input.baselines : input.sets;
  const baselinesPath = input.baselines !== undefined ? '$.baselines' : '$.sets';
  const baselines: Baseline[] = [];
  if (!Array.isArray(rawBaselines)) {
    issues.add('$.baselines', 'must be an array');
  } else {
    rawBaselines.forEach((raw, i) => {
      const baseline = parseBaseline(raw, `${baselinesPath}[${i}]`, issues);
      if (baseline) baselines.push(baseline);
    });
  }
  const presets: Preset[] = [];
  if (input.presets !== undefined) {
    if (!Array.isArray(input.presets)) {
      issues.add('$.presets', 'must be an array');
    } else {
      input.presets.forEach((raw, i) => {
        const preset = parsePreset(raw, `$.presets[${i}]`, issues);
        if (preset) presets.push(preset);
      });
    }
  }
  let updatedAt: string | undefined;
  if (input.updatedAt !== undefined) {
    if (typeof input.updatedAt !== 'string') {
      issues.add('$.updatedAt', 'must be a string');
    } else {
      updatedAt = input.updatedAt;
    }
  }
  let releases: Partial<Record<ComponentId, ComponentReleases>> | undefined;
  if (input.releases !== undefined) {
    if (!isRecord(input.releases)) {
      issues.add('$.releases', 'must be an object mapping components to version maps');
    } else {
      releases = {};
      for (const [component, rawVersions] of Object.entries(input.releases)) {
        if (!isComponentId(component)) {
          issues.add(`$.releases.${component}`, 'unknown component');
          continue;
        }
        if (!isRecord(rawVersions)) {
          issues.add(`$.releases.${component}`, 'must be an object mapping versions to artifacts');
          continue;
        }
        const parsedVersions: Record<string, ComponentArtifacts> = {};
        for (const [version, rawArtifacts] of Object.entries(rawVersions)) {
          if (tryParseVersion(version) === null) {
            issues.add(`$.releases.${component}.${version}`, `unparsable version "${version}"`);
            continue;
          }
          const componentArtifacts = parseComponentArtifacts(
            rawArtifacts,
            `$.releases.${component}.${version}`,
            issues,
          );
          if (componentArtifacts) parsedVersions[version] = componentArtifacts;
        }
        releases[component] = parsedVersions;
      }
    }
  }

  const baselineIds = new Set<string>();
  for (const baseline of baselines) {
    if (baselineIds.has(baseline.id)) {
      issues.add('$.baselines', `duplicate baseline id "${baseline.id}"`);
    }
    baselineIds.add(baseline.id);
  }
  const presetIds = new Set<string>();
  for (const preset of presets) {
    if (presetIds.has(preset.id)) issues.add('$.presets', `duplicate preset id "${preset.id}"`);
    presetIds.add(preset.id);
    if (!baselineIds.has(preset.appliesTo)) {
      issues.add(
        `$.presets`,
        `preset "${preset.id}" applies to unknown baseline "${preset.appliesTo}"`,
      );
    }
  }

  if (issues.list.length > 0) throw new ManifestError(issues.list);
  return {
    schemaVersion: 1,
    ...(sequence !== undefined ? { sequence } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    baselines,
    presets,
    ...(releases !== undefined ? { releases: releases as ManifestReleases } : {}),
  };
}
