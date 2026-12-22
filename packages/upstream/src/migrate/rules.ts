// SPDX-License-Identifier: GPL-3.0-only

import {
  isComponentId,
  satisfies,
  tryParseRange,
  type ComponentId,
  type RestoreLineError,
} from '@heliup/core';

/**
 * Settings migration rules: what to do with a `diff all` line the new
 * firmware rejects.
 *
 * The rules are DATA, transcribed from upstream release notes and source
 * with provenance — heliup never invents a mapping. Only `verified` rules
 * are applied automatically; everything else is proposed to a human, because
 * silently changing a setting changes how an aircraft flies. (The rejected
 * `gov_mode` line that seeded this module left a real heli with its governor
 * disabled — the firmware default — which is exactly the failure this
 * machinery exists to stop.)
 */

export type MigrationAction = 'drop' | 'rename' | 'map-value' | 'manual';

export interface MigrationRule {
  readonly id: string;
  readonly component: ComponentId;
  /** Version range the old setting belongs to, e.g. "4.5.x". */
  readonly from: string;
  /** Version range the rule migrates to, e.g. "4.6.x". */
  readonly to: string;
  readonly setting: string;
  readonly action: MigrationAction;
  readonly renameTo?: string;
  readonly values?: Readonly<Record<string, string>>;
  /**
   * True only when the mapping is mechanical and sourced. Verified rules
   * apply without asking; unverified ones are proposals.
   */
  readonly verified: boolean;
  readonly rationale: string;
  readonly source: string;
  readonly sourceNote?: string;
  readonly reviewHint?: string;
}

export class MigrationRulesError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`invalid migration rules:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'MigrationRulesError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse and validate the shipped rule set (the semantic half of its CI). */
export function parseMigrationRules(input: unknown): MigrationRule[] {
  const issues: string[] = [];
  if (!isRecord(input) || input.schemaVersion !== 1 || !Array.isArray(input.rules)) {
    throw new MigrationRulesError(['expected { schemaVersion: 1, rules: [...] }']);
  }
  const rules: MigrationRule[] = [];
  const seen = new Set<string>();
  input.rules.forEach((raw, index) => {
    const path = `$.rules[${index}]`;
    if (!isRecord(raw)) {
      issues.push(`${path}: must be an object`);
      return;
    }
    const { id, component, from, to, setting, action, verified, rationale, source } = raw;
    if (typeof id !== 'string' || id === '') issues.push(`${path}.id: required`);
    else if (seen.has(id)) issues.push(`${path}.id: duplicate rule id "${id}"`);
    else seen.add(id);
    if (typeof component !== 'string' || !isComponentId(component)) {
      issues.push(`${path}.component: unknown component`);
    }
    for (const [key, value] of [
      ['from', from],
      ['to', to],
    ] as const) {
      if (typeof value !== 'string' || tryParseRange(value) === null) {
        issues.push(`${path}.${key}: unparsable version range`);
      }
    }
    if (typeof setting !== 'string' || setting === '') issues.push(`${path}.setting: required`);
    if (
      typeof action !== 'string' ||
      !['drop', 'rename', 'map-value', 'manual'].includes(action)
    ) {
      issues.push(`${path}.action: must be drop | rename | map-value | manual`);
    }
    if (action === 'rename' && typeof raw.renameTo !== 'string') {
      issues.push(`${path}.renameTo: required for a rename`);
    }
    if (action === 'map-value' && !isRecord(raw.values)) {
      issues.push(`${path}.values: required for a map-value`);
    }
    if (typeof verified !== 'boolean') issues.push(`${path}.verified: required`);
    // Provenance is not optional: an unsourced rule is a guess.
    if (typeof rationale !== 'string' || rationale === '') {
      issues.push(`${path}.rationale: required`);
    }
    if (typeof source !== 'string' || !/^https?:\/\//.test(source)) {
      issues.push(`${path}.source: must be a URL`);
    }
    if (issues.length === 0) {
      rules.push({
        id: id as string,
        component: component as ComponentId,
        from: from as string,
        to: to as string,
        setting: setting as string,
        action: action as MigrationAction,
        ...(typeof raw.renameTo === 'string' ? { renameTo: raw.renameTo } : {}),
        ...(isRecord(raw.values) ? { values: raw.values as Record<string, string> } : {}),
        verified: verified as boolean,
        rationale: rationale as string,
        source: source as string,
        ...(typeof raw.sourceNote === 'string' ? { sourceNote: raw.sourceNote } : {}),
        ...(typeof raw.reviewHint === 'string' ? { reviewHint: raw.reviewHint } : {}),
      });
    }
  });
  if (issues.length > 0) throw new MigrationRulesError(issues);
  return rules;
}

/** `set gov_mode = MODE1` → { setting: 'gov_mode', value: 'MODE1' }. */
export function parseSetLine(line: string): { setting: string; value: string } | undefined {
  const match = /^set\s+([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
  if (!match) return undefined;
  return { setting: match[1]!, value: match[2]!.trim() };
}

/** First token of a non-`set` line, e.g. "aux" or "board_name". */
function commandName(line: string): string {
  return line.trim().split(/\s+/)[0] ?? '';
}

export type ResolutionStatus =
  /** A verified rule produced a replacement (or a drop); safe to apply. */
  | 'auto'
  /** A rule exists but needs a human decision before it changes anything. */
  | 'proposed'
  /** No rule matches; heliup has nothing to suggest. */
  | 'unknown';

export interface Resolution {
  /** The line the firmware rejected. */
  readonly line: string;
  readonly setting: string;
  readonly status: ResolutionStatus;
  /** Replacement line, or null when the migration is to drop the setting. */
  readonly replacement: string | null;
  readonly rule?: MigrationRule;
  /** Why the firmware rejected it, verbatim. */
  readonly response: string;
}

export interface PlanMigrationsInput {
  readonly rejected: readonly RestoreLineError[];
  readonly rules: readonly MigrationRule[];
  readonly component?: ComponentId;
  /** Version the dump came from, e.g. "4.5.1". */
  readonly fromVersion: string;
  /** Version now running, e.g. "4.6.0". */
  readonly toVersion: string;
}

function ruleApplies(rule: MigrationRule, input: PlanMigrationsInput, setting: string): boolean {
  if (rule.setting !== setting) return false;
  if (rule.component !== (input.component ?? 'rotorflight')) return false;
  return satisfies(input.fromVersion, rule.from) && satisfies(input.toVersion, rule.to);
}

/**
 * Turn rejected lines into resolutions. Nothing here mutates a device: the
 * caller applies `auto` resolutions and shows the rest.
 */
export function planMigrations(input: PlanMigrationsInput): Resolution[] {
  return input.rejected.map((rejection) => {
    const parsed = parseSetLine(rejection.command);
    const setting = parsed?.setting ?? commandName(rejection.command);
    const rule = input.rules.find((candidate) => ruleApplies(candidate, input, setting));

    if (rule === undefined) {
      return {
        line: rejection.command,
        setting,
        status: 'unknown' as const,
        replacement: null,
        response: rejection.response,
      };
    }

    let replacement: string | null = null;
    switch (rule.action) {
      case 'drop':
        replacement = null;
        break;
      case 'rename':
        replacement =
          parsed === undefined
            ? null
            : `set ${rule.renameTo ?? parsed.setting} = ${parsed.value}`;
        break;
      case 'map-value': {
        const mapped = parsed === undefined ? undefined : rule.values?.[parsed.value];
        // A value with no mapping is not something to guess at.
        if (mapped === undefined) {
          return {
            line: rejection.command,
            setting,
            status: 'unknown' as const,
            replacement: null,
            rule,
            response: rejection.response,
          };
        }
        replacement = `set ${parsed!.setting} = ${mapped}`;
        break;
      }
      case 'manual':
        replacement = null;
        break;
    }

    return {
      line: rejection.command,
      setting,
      // Only a verified rule may change a device without being asked.
      status: rule.verified && rule.action !== 'manual' ? ('auto' as const) : ('proposed' as const),
      replacement,
      rule,
      response: rejection.response,
    };
  });
}

/** True when every rejection is settled — nothing is left for a human. */
export function migrationsResolved(resolutions: readonly Resolution[]): boolean {
  return resolutions.every((resolution) => resolution.status === 'auto');
}
