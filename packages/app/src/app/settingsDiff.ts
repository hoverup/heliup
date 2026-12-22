// SPDX-License-Identifier: GPL-3.0-only

import { deviceLabel, facetLabel, firmwareFamilyLabel, type DeviceId } from '@heliup/core';
import { formatAm32Setting } from '@heliup/flows';
import { AM32_EEPROM_FIELD, parseAm32SettingsMap } from '@heliup/upstream';

export interface SettingsDiffLine {
  readonly kind: 'add' | 'remove' | 'context' | 'header';
  readonly text: string;
}

export interface SettingsDiffSummary {
  readonly heading: string;
  readonly lines: readonly SettingsDiffLine[];
  readonly changedCount: number;
}

export interface EscSettingsPageInput {
  readonly index: number;
  readonly bytes: Uint8Array;
}

export interface EscSettingsDiffSummary {
  readonly lines: readonly SettingsDiffLine[];
  readonly changedCount: number;
}

export interface LiveRestoreDiff {
  readonly targetId: string;
  readonly snapshotId: string;
  readonly fcDiff: SettingsDiffSummary;
  readonly escDiff?: EscSettingsDiffSummary;
  readonly diff: SettingsDiffSummary;
  readonly measuredAt: string;
  readonly escPages?: readonly EscSettingsPageInput[];
}

const IGNORED_CLI_DIRECTIVES = new Set(['batch start', 'batch end', 'defaults nosave', 'save']);
const NO_DIFF_TEXT = 'No differences from current settings.';

function normalizeSettingsLines(dump: string): string[] {
  const out: string[] = [];
  for (const raw of dump.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (IGNORED_CLI_DIRECTIVES.has(line.toLowerCase())) continue;
    out.push(line);
  }
  return out;
}

function multisetDiffLines(before: readonly string[], after: readonly string[]): SettingsDiffLine[] {
  const afterCounts = new Map<string, number>();
  for (const line of after) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  const removed: SettingsDiffLine[] = [];
  for (const line of before) {
    const count = afterCounts.get(line) ?? 0;
    if (count > 0) afterCounts.set(line, count - 1);
    else removed.push({ kind: 'remove', text: line });
  }

  const beforeCounts = new Map<string, number>();
  for (const line of before) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  const added: SettingsDiffLine[] = [];
  for (const line of after) {
    const count = beforeCounts.get(line) ?? 0;
    if (count > 0) beforeCounts.set(line, count - 1);
    else added.push({ kind: 'add', text: line });
  }
  return [...removed, ...added];
}

function diffLineSequences(before: readonly string[], after: readonly string[]): SettingsDiffLine[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }

  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) return b.map((text) => ({ kind: 'add', text }));
  if (b.length === 0) return a.map((text) => ({ kind: 'remove', text }));

  const m = a.length;
  const n = b.length;
  if (m * n > 250_000) return multisetDiffLines(a, b);

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * stride + j] =
        a[i] === b[j]
          ? dp[(i + 1) * stride + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
    }
  }

  const lines: SettingsDiffLine[] = [];
  const pendingRemoves: SettingsDiffLine[] = [];
  const pendingAdds: SettingsDiffLine[] = [];
  const flush = (): void => {
    if (pendingRemoves.length > 0) {
      lines.push(...pendingRemoves);
      pendingRemoves.length = 0;
    }
    if (pendingAdds.length > 0) {
      lines.push(...pendingAdds);
      pendingAdds.length = 0;
    }
  };

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      pendingRemoves.push({ kind: 'remove', text: a[i]! });
      i += 1;
    } else {
      pendingAdds.push({ kind: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    pendingRemoves.push({ kind: 'remove', text: a[i]! });
    i += 1;
  }
  while (j < n) {
    pendingAdds.push({ kind: 'add', text: b[j]! });
    j += 1;
  }
  flush();
  return lines;
}

/**
 * Diff two Rotorflight CLI settings dumps, ignoring blank lines, comments,
 * and wrapper directives (`batch start`, `batch end`, `defaults nosave`, `save`).
 * When `currentDump` is undefined, returns a preview of `targetDump`.
 */
export function diffSettingsDumps(
  currentDump: string | undefined,
  targetDump: string,
): SettingsDiffSummary {
  const targetLines = normalizeSettingsLines(targetDump);
  if (currentDump === undefined) {
    return {
      heading: 'Settings to apply',
      lines:
        targetLines.length > 0
          ? targetLines.map((text) => ({ kind: 'context', text }))
          : [{ kind: 'context', text: 'No settings lines in this backup.' }],
      changedCount: 0,
    };
  }

  const currentLines = normalizeSettingsLines(currentDump);
  const diffLines = diffLineSequences(currentLines, targetLines);
  const changedCount = diffLines.length;
  if (changedCount === 0) {
    return {
      heading: 'Changes vs. current settings',
      lines: [{ kind: 'context', text: NO_DIFF_TEXT }],
      changedCount: 0,
    };
  }
  return {
    heading: `Changes vs. current settings (${changedCount})`,
    lines: diffLines,
    changedCount,
  };
}

function decodeAm32SettingsPage(bytes: Uint8Array): Record<string, number> | undefined {
  if (bytes.length <= AM32_EEPROM_FIELD.SUB_REVISION) return undefined;
  const layoutRevision = bytes[AM32_EEPROM_FIELD.LAYOUT_REVISION] ?? 0;
  return { ...parseAm32SettingsMap(bytes, layoutRevision) };
}

export interface RotorflightSectionGroup {
  readonly section: string;
  readonly lines: readonly SettingsDiffLine[];
}

export type RotorflightDisplayRow =
  | {
      readonly kind: 'set';
      readonly key: string;
      readonly change: 'changed' | 'added' | 'removed' | 'context';
      readonly oldValue?: string;
      readonly newValue?: string;
    }
  | {
      readonly kind: 'line';
      readonly lineKind: 'add' | 'remove' | 'context';
      readonly text: string;
    };

function parseRotorflightSetLine(
  text: string,
): { readonly key: string; readonly value: string } | undefined {
  const match = /^set\s+([^\s=]+)\s*=\s*(.*)$/i.exec(text.trim());
  if (match === null) return undefined;
  return { key: match[1]!, value: match[2]!.trim() };
}

/**
 * Convert Rotorflight CLI diff/context lines into structured display rows.
 * Parses `set <key> = <val>` lines into clean key/value rows and pairs
 * removed/added `set` entries for the same key within a contiguous hunk into
 * a single `old → new` row.
 */
export function pairRotorflightDisplayRows(
  lines: readonly SettingsDiffLine[],
): readonly RotorflightDisplayRow[] {
  const rows: RotorflightDisplayRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'header') {
      i += 1;
      continue;
    }

    const parsed = parseRotorflightSetLine(line.text);
    if (parsed === undefined) {
      rows.push({ kind: 'line', lineKind: line.kind, text: line.text });
      i += 1;
      continue;
    }

    if (line.kind === 'context') {
      rows.push({
        kind: 'set',
        key: parsed.key,
        change: 'context',
        newValue: parsed.value,
      });
      i += 1;
      continue;
    }

    // Collect a contiguous hunk of add/remove `set` lines so both strictly
    // adjacent pairs and diffLineSequences' remove-then-add blocks pair cleanly.
    const hunk: Array<{
      readonly kind: 'add' | 'remove';
      readonly key: string;
      readonly value: string;
    }> = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.kind !== 'add' && cur.kind !== 'remove') break;
      const curSet = parseRotorflightSetLine(cur.text);
      if (curSet === undefined) break;
      hunk.push({ kind: cur.kind, key: curSet.key, value: curSet.value });
      i += 1;
    }

    const addsByKey = new Map<string, number[]>();
    for (let h = 0; h < hunk.length; h += 1) {
      const item = hunk[h]!;
      if (item.kind !== 'add') continue;
      const queue = addsByKey.get(item.key);
      if (queue !== undefined) queue.push(h);
      else addsByKey.set(item.key, [h]);
    }

    const matchedAdds = new Set<number>();
    for (let h = 0; h < hunk.length; h += 1) {
      const item = hunk[h]!;
      if (item.kind === 'remove') {
        const queue = addsByKey.get(item.key);
        const matchIdx = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
        if (matchIdx !== undefined) {
          matchedAdds.add(matchIdx);
          rows.push({
            kind: 'set',
            key: item.key,
            change: 'changed',
            oldValue: item.value,
            newValue: hunk[matchIdx]!.value,
          });
        } else {
          rows.push({
            kind: 'set',
            key: item.key,
            change: 'removed',
            oldValue: item.value,
          });
        }
      } else if (!matchedAdds.has(h)) {
        rows.push({
          kind: 'set',
          key: item.key,
          change: 'added',
          newValue: item.value,
        });
      }
    }
  }

  return rows;
}

const ROTORFLIGHT_SECTION_ORDER: readonly string[] = [
  'Governor',
  'PID & Rates',
  'Mixer & Servos',
  'Modes & Aux',
  'Hardware & Ports',
  'Other',
];

const ROTORFLIGHT_SET_PREFIX_RULES: readonly {
  readonly section: string;
  readonly prefixes: readonly string[];
}[] = [
  { section: 'Governor', prefixes: ['gov_'] },
  {
    section: 'PID & Rates',
    prefixes: ['p_', 'i_', 'd_', 'f_', 'b_', 'o_', 'rates_', 'roll_', 'pitch_', 'yaw_', 'collective_'],
  },
];

const ROTORFLIGHT_COMMAND_RULES: readonly {
  readonly section: string;
  readonly commands: readonly string[];
}[] = [
  { section: 'PID & Rates', commands: ['profile', 'rateprofile'] },
  { section: 'Mixer & Servos', commands: ['mixer', 'servo', 'mmix', 'smix'] },
  { section: 'Modes & Aux', commands: ['aux', 'adjrange', 'rxrange'] },
  {
    section: 'Hardware & Ports',
    commands: [
      'resource',
      'serial',
      'feature',
      'beeper',
      'dma',
      'timer',
      'board_name',
      'manufacturer_id',
      'mcu_id',
    ],
  },
];

function rotorflightSectionForLine(text: string): string {
  const lower = text.trim().toLowerCase();
  const cmd = lower.split(/\s+/, 1)[0] ?? '';
  if (cmd === 'set') {
    const rest = lower.slice(3).trimStart();
    const key = rest.split(/[\s=]/, 1)[0] ?? '';
    for (const rule of ROTORFLIGHT_SET_PREFIX_RULES) {
      if (rule.prefixes.some((prefix) => key.startsWith(prefix))) {
        return rule.section;
      }
    }
    return 'Other';
  }
  for (const rule of ROTORFLIGHT_COMMAND_RULES) {
    if (rule.commands.includes(cmd)) {
      return rule.section;
    }
  }
  return 'Other';
}

export function groupRotorflightLines(
  lines: readonly SettingsDiffLine[],
): readonly RotorflightSectionGroup[] {
  const buckets = new Map<string, SettingsDiffLine[]>();
  for (const line of lines) {
    if (line.kind === 'header') continue;
    const section = rotorflightSectionForLine(line.text);
    const list = buckets.get(section);
    if (list !== undefined) list.push(line);
    else buckets.set(section, [line]);
  }
  const result: RotorflightSectionGroup[] = [];
  for (const section of ROTORFLIGHT_SECTION_ORDER) {
    const grouped = buckets.get(section);
    if (grouped !== undefined && grouped.length > 0) {
      result.push({ section, lines: grouped });
    }
  }
  return result;
}

export interface EscSettingComparisonRow {
  readonly key: string;
  readonly label: string;
  readonly before?: string;
  readonly after?: string;
  readonly changed: boolean;
}

export function escSettingComparisonRows(
  currentPage: EscSettingsPageInput | undefined,
  targetPage: EscSettingsPageInput,
  onlyChanged: boolean,
): readonly EscSettingComparisonRow[] {
  const targetMap = decodeAm32SettingsPage(targetPage.bytes);
  if (targetMap === undefined) return [];
  const currentMap = currentPage !== undefined ? decodeAm32SettingsPage(currentPage.bytes) : undefined;
  const keys =
    currentMap !== undefined
      ? [...new Set([...Object.keys(targetMap), ...Object.keys(currentMap)])]
      : Object.keys(targetMap);
  const rows: EscSettingComparisonRow[] = [];
  for (const key of keys) {
    const oldVal = currentMap?.[key];
    const newVal = targetMap[key];
    const changed = currentMap !== undefined && oldVal !== newVal;
    if (onlyChanged && !changed) continue;
    const formattedOld = oldVal !== undefined ? formatAm32Setting(key, oldVal) : undefined;
    const formattedNew = newVal !== undefined ? formatAm32Setting(key, newVal) : undefined;
    const label = formattedNew?.label ?? formattedOld?.label ?? key;
    rows.push({
      key,
      label,
      ...(formattedOld !== undefined ? { before: formattedOld.value } : {}),
      ...(formattedNew !== undefined ? { after: formattedNew.value } : {}),
      changed,
    });
  }
  return rows;
}

/**
 * Compare target ESC AM32 settings pages against optional baseline pages.
 * Emits section headers (`ESC 0`, …) with declarative AM32 labels and units
 * via `formatAm32Setting` when both pages decode, or a compact summary otherwise.
 */
export function diffEscSettingsPages(
  currentPages: readonly EscSettingsPageInput[] | undefined,
  targetPages: readonly EscSettingsPageInput[],
): { readonly lines: readonly SettingsDiffLine[]; readonly changedCount: number } {
  const currentByIndex = new Map<number, EscSettingsPageInput>();
  for (const page of currentPages ?? []) currentByIndex.set(page.index, page);

  const sortedTargets = [...targetPages].sort((a, b) => a.index - b.index);
  const lines: SettingsDiffLine[] = [];
  let changedCount = 0;

  for (const target of sortedTargets) {
    const devId = `esc-${target.index}` as DeviceId;
    const header = deviceLabel(devId);
    const family = firmwareFamilyLabel(devId) ?? 'ESC';
    const current = currentByIndex.get(target.index);
    const targetMap = decodeAm32SettingsPage(target.bytes);
    const currentMap = current !== undefined ? decodeAm32SettingsPage(current.bytes) : undefined;

    if (currentMap !== undefined && targetMap !== undefined) {
      const keys = [...new Set([...Object.keys(targetMap), ...Object.keys(currentMap)])];
      const fieldLines: SettingsDiffLine[] = [];
      let pageChanged = 0;
      for (const key of keys) {
        const oldVal = currentMap[key];
        const newVal = targetMap[key];
        if (oldVal === newVal) continue;
        pageChanged += 1;
        if (oldVal !== undefined) {
          const formatted = formatAm32Setting(key, oldVal);
          fieldLines.push({ kind: 'remove', text: `${formatted.label}: ${formatted.value}` });
        }
        if (newVal !== undefined) {
          const formatted = formatAm32Setting(key, newVal);
          fieldLines.push({ kind: 'add', text: `${formatted.label}: ${formatted.value}` });
        }
      }
      if (fieldLines.length > 0) {
        lines.push({ kind: 'header', text: header }, ...fieldLines);
        changedCount += pageChanged;
      }
    } else if (targetMap !== undefined) {
      const fieldCount = Object.keys(targetMap).length;
      lines.push(
        { kind: 'header', text: header },
        { kind: 'context', text: `Restore ${family} ${facetLabel('settings').toLowerCase()} (${fieldCount} fields)` },
      );
    } else {
      lines.push(
        { kind: 'header', text: header },
        { kind: 'context', text: `Restore ${family} ${facetLabel('settings').toLowerCase()} (${target.bytes.length} bytes)` },
      );
    }
  }

  return { lines, changedCount };
}

/** Combine an FC CLI settings diff with an ESC settings page diff. */
export function combineSettingsDiff(
  fcDiff: SettingsDiffSummary,
  escDiff: { readonly lines: readonly SettingsDiffLine[]; readonly changedCount: number },
  hasBaseline: boolean,
): SettingsDiffSummary {
  if (escDiff.lines.length === 0) return fcDiff;

  const totalChanged = fcDiff.changedCount + escDiff.changedCount;
  if (hasBaseline && totalChanged === 0) {
    return {
      heading: 'Changes vs. current settings',
      lines: [{ kind: 'context', text: NO_DIFF_TEXT }],
      changedCount: 0,
    };
  }

  const lines: SettingsDiffLine[] = [
    { kind: 'header', text: deviceLabel('fc') },
    ...fcDiff.lines,
    ...escDiff.lines,
  ];
  return {
    heading: hasBaseline
      ? totalChanged > 0
        ? `Changes vs. current settings (${totalChanged})`
        : 'Changes vs. current settings'
      : 'Settings to apply',
    lines,
    changedCount: totalChanged,
  };
}
