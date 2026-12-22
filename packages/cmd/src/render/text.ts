// SPDX-License-Identifier: GPL-3.0-only

/**
 * The small amount of typography a terminal gets.
 *
 * No colour, and that is a decision rather than an omission. The one place
 * heliup is used is a workshop bench next to a helicopter, often in daylight or
 * under a head torch, frequently over ssh from a phone, and `CLAUDE.md` already
 * records what a shifted hue costs there: the dot that vanishes first is the
 * red one, which is a fault heliup did not report. A word cannot vanish. Status
 * is therefore spelled out — `STATUS_TEXT` from core, the same strings the web
 * app puts in its tooltips — and the only visual structure is indentation.
 */

/** A label column that lines up, without pulling in a table library. */
export function pairs(rows: readonly (readonly [string, string])[], indent = ''): string[] {
  const width = Math.max(0, ...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${indent}${label.padEnd(width)}  ${value}`);
}

/**
 * Wrap prose so a note stays readable in an 80-column terminal.
 *
 * heliup's notes are paragraphs on purpose — every one of them explains a
 * refusal or a verdict somebody has to weigh — and a paragraph that runs off
 * the right edge is a paragraph nobody reads.
 */
export function wrap(text: string, width = 76, indent = ''): string[] {
  const words = text.split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current === '') current = word;
    else if (`${current} ${word}`.length + indent.length <= width) current = `${current} ${word}`;
    else {
      lines.push(indent + current);
      current = word;
    }
  }
  lines.push(indent + current);
  return lines;
}

/** `4.5.1 -> 4.6.0`, or a single version when nothing changes. */
export function transition(current: string | undefined, target: string | undefined): string {
  const from = current ?? 'not read';
  if (target === undefined || target === current) return from;
  return `${from} -> ${target}`;
}
