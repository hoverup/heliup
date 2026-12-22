// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { RangeParseError, parseRange, satisfies, tryParseRange } from './range.js';

function check(version: string, range: string, expected: boolean): void {
  expect(satisfies(version, range), `"${version}" vs "${range}"`).toBe(expected);
}

describe('satisfies: exact and wildcard ranges', () => {
  it('matches exact versions exactly', () => {
    check('2.2.1', '2.2.1', true);
    check('v2.2.1', '2.2.1', true);
    check('2.2.2', '2.2.1', false);
    check('2.2.1-RC2', '2.2.1', false);
  });

  it('matches wildcard and partial ranges', () => {
    check('2.2.0', '2.2.x', true);
    check('2.2.9', '2.2.x', true);
    check('2.3.0', '2.2.x', false);
    check('2.1.9', '2.2.x', false);
    check('2.2.5', '2.2', true);
    check('2.5.0', '2', true);
    check('3.0.0', '2', false);
    check('1.2.3', '*', true);
    check('0.0.1', 'x', true);
  });
});

describe('satisfies: era semantics for prereleases', () => {
  it('a prerelease belongs to the era it previews', () => {
    check('2.2.0-RC3', '2.2.x', true);
    check('2.3.0-RC1', '2.2.x', false);
    check('2.3.0-RC1', '2.3.x', true);
  });

  it('partial comparator bounds use era semantics', () => {
    check('2.10.0-RC1', '>=2.10', true);
    check('2.10.4', '>=2.10', true);
    check('2.9.9', '>=2.10', false);
    check('2.3.0-RC1', '<2.3', false);
    check('2.2.9', '<2.3', true);
    check('2.3.0-RC1', '>2.2', true);
    check('2.2.9', '>2.2', false);
    check('2.2.0-RC1', '<=2.2', true);
  });

  it('fully specified comparator bounds use exact semver precedence', () => {
    check('2.10.0-RC1', '>=2.10.0', false);
    check('2.10.0', '>=2.10.0', true);
    check('2.3.0-RC1', '<2.3.0', true);
    check('2.3.0', '<2.3.0', false);
  });
});

describe('satisfies: comparators, tilde, caret', () => {
  it('handles plain comparators', () => {
    check('2.2.1', '>=2.2.1', true);
    check('2.2.0', '>=2.2.1', false);
    check('2.2.1', '>2.2.1', false);
    check('2.2.2', '>2.2.1', true);
    check('2.2.1', '<=2.2.1', true);
    check('2.2.1', '<2.2.1', false);
    check('2.2.1', '=2.2.1', true);
  });

  it('handles tilde', () => {
    check('2.2.1', '~2.2.1', true);
    check('2.2.9', '~2.2.1', true);
    check('2.3.0', '~2.2.1', false);
    check('2.2.0', '~2.2.1', false);
    check('2.2.5', '~2.2', true);
    check('2.3.0-RC1', '~2.2', false);
  });

  it('handles caret', () => {
    check('2.9.9', '^2.2.1', true);
    check('3.0.0', '^2.2.1', false);
    check('2.2.0', '^2.2.1', false);
    check('0.3.9', '^0.3.1', true);
    check('0.4.0', '^0.3.1', false);
    check('0.0.3', '^0.0.3', true);
    check('0.0.4', '^0.0.3', false);
  });

  it('combines comparators with AND and OR', () => {
    check('2.3.0', '>=2.2 <2.4', true);
    check('2.4.0', '>=2.2 <2.4', false);
    check('1.5.0', '1.x || 2.x', true);
    check('2.5.0', '1.x || 2.x', true);
    check('3.0.0', '1.x || 2.x', false);
  });
});

describe('satisfies: input hygiene', () => {
  it('an unparsable version satisfies nothing', () => {
    check('garbage', '*', false);
    check('', '2.2.x', false);
  });

  it('an unparsable range throws', () => {
    expect(() => parseRange('')).toThrow(RangeParseError);
    expect(() => parseRange('not-a-range')).toThrow(RangeParseError);
    expect(() => parseRange('>= 2.2 &&')).toThrow(RangeParseError);
    expect(() => parseRange('>=x')).toThrow(RangeParseError);
    expect(() => parseRange('~2.2-RC1')).toThrow(RangeParseError);
    expect(tryParseRange('not-a-range')).toBeNull();
    expect(tryParseRange('2.2.x')).not.toBeNull();
  });

  it('accepts spaces around || and comparator groups', () => {
    check('2.2.1', '2.1.x || 2.2.x', true);
    check('2.0.0', '2.1.x || 2.2.x', false);
  });
});
