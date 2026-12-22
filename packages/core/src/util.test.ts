// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { errorMessage, formatBytes, sleep, slugify } from './util.js';

describe('util', () => {
  it('sleep resolves after a short delay', async () => {
    await expect(sleep(1)).resolves.toBeUndefined();
  });

  it('errorMessage extracts Error.message and stringifies other values', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain string')).toBe('plain string');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(null)).toBe('null');
  });

  it('formatBytes formats SI and IEC units consistently', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(12 * 1024)).toBe('12 KB');
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB');
    expect(formatBytes(1536, 'iec')).toBe('1.5 KiB');
    expect(formatBytes(2.5 * 1024 * 1024, 'iec')).toBe('2.5 MiB');
  });

  it('slugify normalizes names and falls back when empty', () => {
    expect(slugify('Goosky S2 Ultra!')).toBe('goosky-s2-ultra');
    expect(slugify('  TX16S / MK2  ')).toBe('tx16s-mk2');
    expect(slugify('---', 'radio')).toBe('radio');
    expect(slugify('')).toBe('item');
  });
});
