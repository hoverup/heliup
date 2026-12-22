// SPDX-License-Identifier: GPL-3.0-only

/**
 * Light, dark, or whatever the machine says.
 *
 * heliup shipped dark mode as a bare `prefers-color-scheme` query, which means
 * the only way to choose it is to change the whole operating system. That is
 * the wrong granularity for this application: it runs on a bench, often in a
 * workshop with the lights off over a helicopter, next to a laptop whose OS is
 * set for an office. The room the tool is used in is not the room the rest of
 * the machine is used in.
 *
 * Three states, not two. `auto` is the default and stays the default — a
 * preference nobody expressed should follow the system rather than pick a side
 * — and it is a real value rather than the absence of one, so "I want it to
 * track my OS" is something an operator can go back to after trying both.
 *
 * Pure: no DOM, no storage. `applyTheme` in `ui/theme.ts` does the one attribute
 * write, and `app.css` does the rest.
 */

export const THEMES = ['auto', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export const DEFAULT_THEME: Theme = 'auto';

/** The key this is stored under. Named so a stray localStorage dump reads. */
export const THEME_STORAGE_KEY = 'heliup.theme';

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

/**
 * Read a stored choice, falling back to `auto` for anything unrecognised.
 *
 * Never throws. Storage can be absent (private mode, a locked-down profile) or
 * hold something from an older build, and a colour preference is not worth
 * taking the application down for — the fallback is the default, which is the
 * behaviour somebody who never chose would get anyway.
 */
export function readTheme(storage: Pick<Storage, 'getItem'> | undefined): Theme {
  try {
    const stored = storage?.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function storeTheme(storage: Pick<Storage, 'setItem'> | undefined, theme: Theme): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A preference that cannot be remembered still has to apply for this
    // session; failing the click would be worse than forgetting the choice.
  }
}

/** The next state when the control is pressed: auto → light → dark → auto. */
export function nextTheme(theme: Theme): Theme {
  const at = THEMES.indexOf(theme);
  return THEMES[(at + 1) % THEMES.length]!;
}

export interface ThemeLabel {
  /** On the button. Short enough for the link bar, which is always on screen. */
  readonly label: string;
  /** The tooltip: what pressing it will do, which the label cannot say. */
  readonly title: string;
}

/**
 * What the control says.
 *
 * It names the CURRENT state rather than the next one. A button labelled with
 * its own action ("Dark") while the screen is already dark is the oldest
 * ambiguity in this kind of control; the tooltip carries the action instead,
 * where there is room to be unambiguous about it.
 */
export function themeLabel(theme: Theme): ThemeLabel {
  switch (theme) {
    case 'light':
      return { label: '☀︎ Light', title: `Theme: light. Switch to ${nextTheme(theme)}.` };
    case 'dark':
      return { label: '☾ Dark', title: `Theme: dark. Switch to ${nextTheme(theme)}.` };
    default:
      return {
        label: '◐ Auto',
        title: 'Theme: follows this computer. Switch to light.',
      };
  }
}
