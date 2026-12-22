// SPDX-License-Identifier: GPL-3.0-only

/**
 * Version parsing and comparison for firmware version strings.
 *
 * Firmware ecosystems are semver-ish but not strict: EdgeTX reports "2.10",
 * release tags carry a "v" prefix, AM32 uses plain MAJOR.MINOR. This parser
 * accepts those forms (missing parts are zero-filled) while keeping full
 * semver precedence rules, including prerelease ordering
 * ("2.2.0-RC1" < "2.2.0"). Build metadata ("+abc") is accepted and ignored.
 */

export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /**
   * A fourth numeric part, when the string has one. Rotorflight's Lua suite
   * numbers maintenance releases this way (`release/2.3.0.1`, whose
   * `rf2.lua` says `luaVersion = "2.3.0.1"`), and before this existed heliup
   * parsed that as nothing — so the card read `unknown`, the manifest could
   * not pin it, and nothing could be judged against it. Absent means 0 for
   * ordering: `2.3.0` < `2.3.0.1` < `2.3.1`.
   */
  readonly revision?: number;
  /** Dot-separated prerelease identifiers; numeric identifiers are stored as numbers. */
  readonly prerelease: readonly (string | number)[];
  readonly raw: string;
}

const VERSION_RE =
  /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export class VersionParseError extends Error {
  constructor(readonly input: string) {
    super(`invalid version: "${input}"`);
    this.name = 'VersionParseError';
  }
}

function parseIdentifier(id: string): string | number {
  return /^(0|[1-9]\d*)$/.test(id) ? Number(id) : id;
}

export function tryParseVersion(input: string): Version | null {
  const trimmed = input.trim();
  const match = VERSION_RE.exec(trimmed);
  if (!match || match[1] === undefined) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    ...(match[4] === undefined ? {} : { revision: Number(match[4]) }),
    prerelease: match[5] === undefined ? [] : match[5].split('.').map(parseIdentifier),
    raw: trimmed,
  };
}

export function parseVersion(input: string): Version {
  const version = tryParseVersion(input);
  if (!version) throw new VersionParseError(input);
  return version;
}

export function formatVersion(version: Version): string {
  const revision = version.revision !== undefined && version.revision !== 0 ? `.${version.revision}` : '';
  const core = `${version.major}.${version.minor}.${version.patch}${revision}`;
  return version.prerelease.length === 0 ? core : `${core}-${version.prerelease.join('.')}`;
}

function comparePrereleaseIds(a: string | number, b: string | number): number {
  const aNum = typeof a === 'number';
  const bNum = typeof b === 'number';
  if (aNum && bNum) return a === b ? 0 : a < b ? -1 : 1;
  if (aNum) return -1;
  if (bNum) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Semver precedence: -1 if a < b, 0 if equal, 1 if a > b. Accepts strings or parsed versions. */
export function compareVersions(a: Version | string, b: Version | string): -1 | 0 | 1 {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;
  const ra = va.revision ?? 0;
  const rb = vb.revision ?? 0;
  if (ra !== rb) return ra < rb ? -1 : 1;
  const pa = va.prerelease;
  const pb = vb.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const cmp = comparePrereleaseIds(pa[i]!, pb[i]!);
    if (cmp !== 0) return cmp < 0 ? -1 : 1;
  }
  if (pa.length === pb.length) return 0;
  return pa.length < pb.length ? -1 : 1;
}

/**
 * True when the string is a fully specified version ("2.2.1", "2.2.1-RC2",
 * "2.3.0.1"), not a partial or range.
 */
export function isExactVersion(input: string): boolean {
  return /^v?\d+\.\d+\.\d+(\.\d+)?(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
    input.trim(),
  );
}
