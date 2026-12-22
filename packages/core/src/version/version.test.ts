// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  VersionParseError,
  compareVersions,
  formatVersion,
  isExactVersion,
  parseVersion,
  tryParseVersion,
} from './version.js';
import { satisfies } from './range.js';

describe('tryParseVersion', () => {
  it('parses full versions', () => {
    expect(parseVersion('2.2.1')).toMatchObject({ major: 2, minor: 2, patch: 1, prerelease: [] });
  });

  it('accepts a v prefix', () => {
    expect(parseVersion('v4.5.1')).toMatchObject({ major: 4, minor: 5, patch: 1 });
  });

  it('zero-fills partial versions (EdgeTX reports "2.10")', () => {
    expect(parseVersion('2.10')).toMatchObject({ major: 2, minor: 10, patch: 0 });
    expect(parseVersion('3')).toMatchObject({ major: 3, minor: 0, patch: 0 });
  });

  it('parses prerelease identifiers, numeric ones as numbers', () => {
    expect(parseVersion('2.2.0-RC1').prerelease).toEqual(['RC1']);
    expect(parseVersion('1.0.0-alpha.7').prerelease).toEqual(['alpha', 7]);
  });

  it('ignores build metadata', () => {
    expect(parseVersion('2.2.1+build.5')).toMatchObject({ major: 2, minor: 2, patch: 1, prerelease: [] });
  });

  it('rejects garbage', () => {
    // Four parts are a version now (Rotorflight Lua 2.3.0.1); five are not.
    for (const bad of ['', 'abc', '1.2.3.4.5', '2.x', '>=2.2', 'v', '1.2-']) {
      expect(tryParseVersion(bad), bad).toBeNull();
    }
    expect(() => parseVersion('abc')).toThrow(VersionParseError);
  });
});

describe('compareVersions', () => {
  it('orders by major, minor, patch', () => {
    expect(compareVersions('2.2.1', '2.2.0')).toBe(1);
    expect(compareVersions('2.2.1', '2.3.0')).toBe(-1);
    expect(compareVersions('2.2.1', '2.2.1')).toBe(0);
    expect(compareVersions('2.10.0', '2.9.9')).toBe(1);
  });

  it('sorts prereleases before the release', () => {
    expect(compareVersions('2.2.0-RC1', '2.2.0')).toBe(-1);
    expect(compareVersions('2.2.0', '2.2.0-RC9')).toBe(1);
  });

  it('follows semver spec prerelease precedence', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(ordered[i]!, ordered[i + 1]!), `${ordered[i]} < ${ordered[i + 1]}`).toBe(-1);
    }
  });

  it('treats v-prefixed and partial forms consistently', () => {
    expect(compareVersions('v2.10', '2.10.0')).toBe(0);
  });
});

describe('four-part versions (Rotorflight Lua suite maintenance releases)', () => {
  it('parses 2.3.0.1 instead of rejecting it', () => {
    const v = tryParseVersion('2.3.0.1');
    expect(v).not.toBeNull();
    expect(v?.revision).toBe(1);
    expect(tryParseVersion('release/2.3.0.1')).toBeNull(); // the tag, not a version
    expect(tryParseVersion('2.3.0.1.2')).toBeNull();
  });

  it('orders the fourth part between patch releases', () => {
    expect(compareVersions('2.3.0', '2.3.0.1')).toBe(-1);
    expect(compareVersions('2.3.0.1', '2.3.1')).toBe(-1);
    expect(compareVersions('2.3.0.1', '2.3.0.1')).toBe(0);
    expect(compareVersions('2.3.0.0', '2.3.0')).toBe(0);
    expect(compareVersions('2.3.0.2', '2.3.0.10')).toBe(-1);
  });

  it('is exact, formats back, and sits inside its era', () => {
    expect(isExactVersion('2.3.0.1')).toBe(true);
    expect(formatVersion(parseVersion('2.3.0.1'))).toBe('2.3.0.1');
    expect(formatVersion(parseVersion('2.3.0'))).toBe('2.3.0');
    expect(satisfies('2.3.0.1', '2.3.x')).toBe(true);
    expect(satisfies('2.3.0.1', '>=2.3.0 <2.3.1')).toBe(true);
    expect(satisfies('2.3.0.1', '2.2.x')).toBe(false);
  });
});

describe('formatVersion', () => {
  it('formats core and prerelease', () => {
    expect(formatVersion(parseVersion('v2.10'))).toBe('2.10.0');
    expect(formatVersion(parseVersion('2.3.0-RC2'))).toBe('2.3.0-RC2');
  });
});

describe('isExactVersion', () => {
  it('accepts only fully specified versions', () => {
    expect(isExactVersion('2.2.1')).toBe(true);
    expect(isExactVersion('v2.2.1-RC2')).toBe(true);
    expect(isExactVersion('2.2')).toBe(false);
    expect(isExactVersion('2.2.x')).toBe(false);
    expect(isExactVersion('>=2.10')).toBe(false);
  });
});
