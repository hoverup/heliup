// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { describeAge } from './deviceReadings.js';

describe('describeAge', () => {
  const at = (isoMinutesAgo: number): string =>
    new Date(Date.UTC(2026, 7, 5, 2, 0, 0) - isoMinutesAgo * 60_000).toISOString();
  const now = new Date(Date.UTC(2026, 7, 5, 2, 0, 0));

  it('is coarse on purpose', () => {
    // "3 minutes 42 seconds" and "4 minutes" lead to the same decision, and
    // precision heliup has no use for reads as precision it is claiming.
    expect(describeAge(at(0), now)).toBe('just now');
    expect(describeAge(at(1), now)).toBe('just now');
    expect(describeAge(at(4), now)).toBe('4 minutes ago');
    expect(describeAge(at(60), now)).toBe('an hour ago');
    expect(describeAge(at(60 * 5), now)).toBe('5 hours ago');
    expect(describeAge(at(60 * 24), now)).toBe('yesterday');
    expect(describeAge(at(60 * 24 * 4), now)).toBe('4 days ago');
  });

  it('never renders a future or unreadable timestamp as a negative age', () => {
    // Clocks disagree; a reading from "-3 minutes ago" would read as a bug in
    // the aircraft rather than a bug in the clock.
    expect(describeAge(at(-10), now)).toBe('just now');
    expect(describeAge('not a date', now)).toBe('at an unknown time');
  });
});
