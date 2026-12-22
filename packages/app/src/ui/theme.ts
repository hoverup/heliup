// SPDX-License-Identifier: GPL-3.0-only

/**
 * The theme, as the one attribute write it actually is.
 *
 * `state/theme.ts` holds the three states and the persistence and is pure. This
 * is the other half: the document-root attribute the stylesheet keys on, and
 * the button that says which state the screen is in. Both are DOM, so they live
 * here rather than in the app shell, and both take what they act on as parameters —
 * nothing here reads module state.
 */

import { themeLabel, type Theme } from '../state/theme.js';

/**
 * THE THEME, applied as one attribute on the document root.
 *
 * `auto` REMOVES the attribute rather than setting it to a value, so the
 * stylesheet's `prefers-color-scheme` query is the only thing in play — an
 * `auto` that wrote `data-theme="auto"` would need a third branch in CSS to say
 * "ignore me", which is a rule that exists to undo itself.
 *
 * The button is painted with it rather than separately: the attribute and the
 * label are two statements of one fact, and a caller that could do one without
 * the other is a caller that can make them disagree.
 */
export function applyTheme(theme: Theme, button: HTMLElement): void {
  const root = document.documentElement;
  if (theme === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  const { label, title } = themeLabel(theme);
  button.textContent = label;
  button.title = title;
  button.setAttribute('aria-label', title);
}
