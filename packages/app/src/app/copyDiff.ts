// SPDX-License-Identifier: GPL-3.0-only

import type { SettingsDiffLine, SettingsDiffSummary } from './settingsDiff.js';

/** Where a dump line applies: the switches, the whole board, or one profile. */
interface Scoped {
  readonly section: string;
  readonly key: string;
  readonly value: string;
}

const SLOT = /^(aux|adjfunc|servo|mixer (?:input|rule)|rxrange|serial)\s+(\S+)\s+(.*)$/;
const SET = /^set\s+(\S+)\s*=\s*(.*)$/;

/** An aux range with no width or an adjustment with no function does nothing. */
function isEmptySlot(key: string, value: string): boolean {
  const fields = value.split(/\s+/).map(Number);
  if (key.startsWith('aux ')) return !(fields[2]! < fields[3]!);
  return key.startsWith('adjfunc ') && fields[0] === 0;
}

function scopedLines(dump: string): Map<string, Scoped> {
  const out = new Map<string, Scoped>();
  let profile = 'General';
  for (const raw of dump.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || /^(batch|defaults|save)\b/.test(line)) continue;
    const scope = /^(profile|rateprofile)\s+(\d+)$/.exec(line);
    if (scope !== null) {
      // The CLI counts from 0; pilots and the configurator count from 1.
      profile = `${scope[1] === 'profile' ? 'Profile' : 'Rate profile'} ${Number(scope[2]) + 1}`;
      continue;
    }
    const set = SET.exec(line);
    const slot = SLOT.exec(line);
    const key = set?.[1] ?? (slot !== null ? `${slot[1]} ${slot[2]}` : line);
    const value = set?.[2] ?? slot?.[3] ?? 'on';
    if (isEmptySlot(key, value)) continue;
    const section = /^(aux|adjfunc) /.test(key) ? 'Switches' : profile;
    out.set(`${section}\n${key}`, { section, key, value });
  }
  return out;
}

const SECTION_ORDER = ['Switches', 'General', 'Profile', 'Rate profile'];

function sectionRank(section: string): number {
  return SECTION_ORDER.findIndex((name) => section === name || section.startsWith(`${name} `));
}

/** What a copy changes, as one `key: old → new` row under its profile. */
export function diffCopiedSettings(current: string, copied: string): SettingsDiffSummary {
  const before = scopedLines(current);
  const after = scopedLines(copied);
  const sections = new Map<string, SettingsDiffLine[]>();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(id);
    const to = after.get(id);
    if (from?.value === to?.value) continue;
    const { section, key } = (to ?? from)!;
    const rows = sections.get(section) ?? [];
    rows.push({ kind: 'context', text: `${key}: ${from?.value ?? 'default'} → ${to?.value ?? 'default'}` });
    sections.set(section, rows);
  }
  const ordered = [...sections].sort(
    ([a], [b]) => sectionRank(a) - sectionRank(b) || a.localeCompare(b),
  );
  const changedCount = ordered.reduce((n, [, rows]) => n + rows.length, 0);
  return {
    heading: `Changes (${changedCount})`,
    changedCount,
    lines: ordered.flatMap(([section, rows]) => [{ kind: 'header' as const, text: section }, ...rows]),
  };
}
