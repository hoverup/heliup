// SPDX-License-Identifier: GPL-3.0-only

/**
 * Version ranges with "era" semantics for partial versions.
 *
 * Grammar (subset of npm semver ranges): exact versions ("2.2.1"), wildcards
 * ("2.2.x", "*"), partials ("2.2"), comparators (">=2.10"), tilde ("~2.2.1"),
 * caret ("^2.2.1"), space-separated AND, and "||" OR.
 *
 * Prerelease handling deliberately differs from npm. Firmware users run RCs,
 * and an RC belongs to the release era it previews:
 *
 * - Bounds written as *partials or wildcards* ("2.2.x", ">=2.10") cover the
 *   era including prereleases: "2.2.0-RC3" satisfies "2.2.x", while
 *   "2.3.0-RC1" does not (it is 2.3-era firmware).
 * - Bounds written as *full versions* ("2.2.1", ">=2.10.0", "<2.3.0") use
 *   exact semver precedence: "2.10.0-RC1" does not satisfy ">=2.10.0", and
 *   "2.3.0-RC1" does satisfy "<2.3.0". Write partials to express era intent.
 */

import { compareVersions, tryParseVersion, type Version } from './version.js';

export type ComparatorOp = '>' | '>=' | '<' | '<=' | '=';

export interface Comparator {
  readonly op: ComparatorOp;
  readonly version: Version;
}

export interface VersionRange {
  readonly raw: string;
  /** Disjunction of conjunctions: satisfied when every comparator of any group matches. */
  readonly groups: readonly (readonly Comparator[])[];
}

export class RangeParseError extends Error {
  constructor(
    readonly range: string,
    reason: string,
  ) {
    super(`invalid range "${range}": ${reason}`);
    this.name = 'RangeParseError';
  }
}

interface PartialVersion {
  major: number | undefined;
  minor: number | undefined;
  patch: number | undefined;
  prerelease: readonly (string | number)[];
}

const PARTIAL_RE =
  /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function segment(value: string | undefined): number | undefined {
  if (value === undefined || value === 'x' || value === 'X' || value === '*') return undefined;
  return Number(value);
}

function parsePartial(token: string, raw: string): PartialVersion {
  const match = PARTIAL_RE.exec(token);
  if (!match) throw new RangeParseError(raw, `unrecognized token "${token}"`);
  const major = segment(match[1]);
  // A wildcard truncates everything after it: "2.x.1" is treated as "2.x".
  const minor = major === undefined ? undefined : segment(match[2]);
  const patch = minor === undefined ? undefined : segment(match[3]);
  const prerelease =
    match[4] === undefined
      ? []
      : match[4].split('.').map((id) => (/^(0|[1-9]\d*)$/.test(id) ? Number(id) : id));
  if (prerelease.length > 0 && patch === undefined) {
    throw new RangeParseError(raw, `prerelease identifiers require a full version in "${token}"`);
  }
  return { major, minor, patch, prerelease };
}

function exact(major: number, minor: number, patch: number, prerelease: readonly (string | number)[]): Version {
  const core = `${major}.${minor}.${patch}`;
  return {
    major,
    minor,
    patch,
    prerelease,
    raw: prerelease.length === 0 ? core : `${core}-${prerelease.join('.')}`,
  };
}

/** Lowest version of an era: X.Y.Z-0 sorts below every X.Y.Z prerelease and release. */
function eraFloor(major: number, minor: number, patch: number): Version {
  return { major, minor, patch, prerelease: [0], raw: `${major}.${minor}.${patch}-0` };
}

function eraBounds(partial: PartialVersion): { lower: Version; upper: Version } {
  const major = partial.major!;
  if (partial.minor === undefined) {
    return { lower: eraFloor(major, 0, 0), upper: eraFloor(major + 1, 0, 0) };
  }
  return {
    lower: eraFloor(major, partial.minor, 0),
    upper: eraFloor(major, partial.minor + 1, 0),
  };
}

function expandTilde(rest: string, raw: string): Comparator[] {
  const partial = parsePartial(rest, raw);
  if (partial.major === undefined) return [];
  if (partial.minor === undefined) {
    return [
      { op: '>=', version: eraFloor(partial.major, 0, 0) },
      { op: '<', version: eraFloor(partial.major + 1, 0, 0) },
    ];
  }
  const upper = eraFloor(partial.major, partial.minor + 1, 0);
  if (partial.patch === undefined) {
    return [
      { op: '>=', version: eraFloor(partial.major, partial.minor, 0) },
      { op: '<', version: upper },
    ];
  }
  return [
    { op: '>=', version: exact(partial.major, partial.minor, partial.patch, partial.prerelease) },
    { op: '<', version: upper },
  ];
}

function expandCaret(rest: string, raw: string): Comparator[] {
  const partial = parsePartial(rest, raw);
  if (partial.major === undefined) return [];
  const { major } = partial;
  if (partial.minor === undefined) {
    return [
      { op: '>=', version: eraFloor(major, 0, 0) },
      { op: '<', version: eraFloor(major + 1, 0, 0) },
    ];
  }
  if (partial.patch === undefined) {
    const upper = major > 0 ? eraFloor(major + 1, 0, 0) : eraFloor(0, partial.minor + 1, 0);
    return [
      { op: '>=', version: eraFloor(major, partial.minor, 0) },
      { op: '<', version: upper },
    ];
  }
  const upper =
    major > 0
      ? eraFloor(major + 1, 0, 0)
      : partial.minor > 0
        ? eraFloor(0, partial.minor + 1, 0)
        : eraFloor(0, 0, partial.patch + 1);
  return [
    { op: '>=', version: exact(major, partial.minor, partial.patch, partial.prerelease) },
    { op: '<', version: upper },
  ];
}

function expandComparator(op: ComparatorOp, rest: string, raw: string): Comparator[] {
  const partial = parsePartial(rest, raw);
  if (partial.major === undefined) {
    throw new RangeParseError(raw, `wildcard with operator is not supported in "${op}${rest}"`);
  }
  if (partial.minor !== undefined && partial.patch !== undefined) {
    return [{ op, version: exact(partial.major, partial.minor, partial.patch, partial.prerelease) }];
  }
  const { lower, upper } = eraBounds(partial);
  switch (op) {
    case '>=':
      return [{ op: '>=', version: lower }];
    case '<':
      return [{ op: '<', version: lower }];
    case '>':
      return [{ op: '>=', version: upper }];
    case '<=':
      return [{ op: '<', version: upper }];
    case '=':
      return [
        { op: '>=', version: lower },
        { op: '<', version: upper },
      ];
  }
}

function expandPlain(token: string, raw: string): Comparator[] {
  const partial = parsePartial(token, raw);
  if (partial.major === undefined) return [];
  if (partial.minor !== undefined && partial.patch !== undefined) {
    return [{ op: '=', version: exact(partial.major, partial.minor, partial.patch, partial.prerelease) }];
  }
  const { lower, upper } = eraBounds(partial);
  return [
    { op: '>=', version: lower },
    { op: '<', version: upper },
  ];
}

const OP_RE = /^(>=|<=|>|<|=)/;

function expandToken(token: string, raw: string): Comparator[] {
  if (token === '*' || token === 'x' || token === 'X') return [];
  if (token.startsWith('~')) return expandTilde(token.slice(1), raw);
  if (token.startsWith('^')) return expandCaret(token.slice(1), raw);
  const opMatch = OP_RE.exec(token);
  if (opMatch) {
    return expandComparator(opMatch[1] as ComparatorOp, token.slice(opMatch[1]!.length), raw);
  }
  return expandPlain(token, raw);
}

export function parseRange(raw: string): VersionRange {
  const trimmed = raw.trim();
  if (trimmed === '') throw new RangeParseError(raw, 'empty range');
  const groups = trimmed.split(/\s*\|\|\s*/).map((part) => {
    const tokens = part.split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0) throw new RangeParseError(raw, 'empty alternative');
    return tokens.flatMap((token) => expandToken(token, raw));
  });
  return { raw, groups };
}

export function tryParseRange(raw: string): VersionRange | null {
  try {
    return parseRange(raw);
  } catch {
    return null;
  }
}

function matches(cmp: -1 | 0 | 1, op: ComparatorOp): boolean {
  switch (op) {
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    case '=':
      return cmp === 0;
  }
}

/**
 * True when the version satisfies the range. An unparsable version never
 * satisfies anything (firmware can report garbage); an unparsable range throws.
 */
export function satisfies(version: Version | string, range: VersionRange | string): boolean {
  const v = typeof version === 'string' ? tryParseVersion(version) : version;
  if (!v) return false;
  const r = typeof range === 'string' ? parseRange(range) : range;
  return r.groups.some((group) => group.every((c) => matches(compareVersions(v, c.version), c.op)));
}
