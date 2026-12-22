// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  isTheme,
  nextTheme,
  readTheme,
  storeTheme,
  themeLabel,
} from './theme.js';

const store = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    read: (key: string) => map.get(key),
  };
};

describe('theme', () => {
  it('defaults to following the machine', () => {
    // A preference nobody expressed should not pick a side.
    expect(DEFAULT_THEME).toBe('auto');
    expect(readTheme(store())).toBe('auto');
    expect(readTheme(undefined)).toBe('auto');
  });

  it('remembers an explicit choice', () => {
    const storage = store();
    storeTheme(storage, 'dark');
    expect(storage.read(THEME_STORAGE_KEY)).toBe('dark');
    expect(readTheme(storage)).toBe('dark');
  });

  it('falls back rather than throwing on storage it cannot use', () => {
    // Private mode, a locked-down profile, or a value from an older build. A
    // colour preference is not worth taking the application down for.
    const hostile = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(readTheme(hostile)).toBe('auto');
    expect(() => storeTheme(hostile, 'dark')).not.toThrow();
    expect(readTheme(store({ [THEME_STORAGE_KEY]: 'chartreuse' }))).toBe('auto');
  });

  it('cycles back to auto, so a choice can be taken back', () => {
    expect(nextTheme('auto')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('auto');
  });

  it('labels the state it IS, and puts the action in the tooltip', () => {
    // A button labelled with its own action ("Dark") while the screen is
    // already dark is the oldest ambiguity in this control.
    expect(themeLabel('dark').label).toContain('Dark');
    expect(themeLabel('dark').title).toContain('Switch to auto');
    expect(themeLabel('auto').label).toContain('Auto');
    expect(themeLabel('auto').title).toContain('follows this computer');
  });

  it('recognises only the three states', () => {
    expect(isTheme('auto')).toBe(true);
    expect(isTheme('dark')).toBe(true);
    expect(isTheme('DARK')).toBe(false);
    expect(isTheme(undefined)).toBe(false);
  });
});
