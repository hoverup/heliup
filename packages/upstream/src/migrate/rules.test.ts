// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MigrationRulesError,
  migrationsResolved,
  parseMigrationRules,
  parseSetLine,
  planMigrations,
  type MigrationRule,
} from './rules.js';

const DROP_RULE: MigrationRule = {
  id: 'rf-4.6-rc-arm-throttle-removed',
  component: 'rotorflight',
  from: '4.5.x',
  to: '4.6.x',
  setting: 'rc_arm_throttle',
  action: 'drop',
  verified: true,
  rationale: 'Removed in #332; arming range is derived automatically.',
  source: 'https://github.com/rotorflight/rotorflight-firmware/commit/33efbd601',
};

const GOV_RULE: MigrationRule = {
  id: 'rf-4.6-gov-mode-vocabulary',
  component: 'rotorflight',
  from: '4.5.x',
  to: '4.6.x',
  setting: 'gov_mode',
  action: 'map-value',
  values: { MODE1: 'ELECTRIC', MODE2: 'ELECTRIC', PASSTHROUGH: 'LIMIT', STANDARD: 'DIRECT' },
  verified: false,
  rationale: 'Governor refactor #314 replaced the mode vocabulary.',
  source: 'https://github.com/rotorflight/rotorflight-firmware/commit/25024e57d',
};

const rejection = (command: string, response = '###ERROR IN set: INVALID VALUE###') => ({
  command,
  response,
});

describe('parseSetLine', () => {
  it('splits a set line', () => {
    expect(parseSetLine('set gov_mode = MODE1')).toEqual({ setting: 'gov_mode', value: 'MODE1' });
    expect(parseSetLine('  set  motor_poles = 24,12,0,0 ')).toEqual({
      setting: 'motor_poles',
      value: '24,12,0,0',
    });
  });

  it('returns undefined for other commands', () => {
    expect(parseSetLine('aux 0 0 0 1950 2050 0 0')).toBeUndefined();
  });
});

describe('planMigrations', () => {
  const plan = (commands: string[]) =>
    planMigrations({
      rejected: commands.map((command) => rejection(command)),
      rules: [DROP_RULE, GOV_RULE],
      fromVersion: '4.5.1',
      toVersion: '4.6.0',
    });

  it('auto-resolves a verified removal by dropping the line', () => {
    const [resolution] = plan(['set rc_arm_throttle = 1010']);
    expect(resolution).toMatchObject({
      setting: 'rc_arm_throttle',
      status: 'auto',
      replacement: null,
    });
    expect(resolution!.rule?.id).toBe('rf-4.6-rc-arm-throttle-removed');
  });

  it('proposes — never auto-applies — an unverified behavioural mapping', () => {
    const [resolution] = plan(['set gov_mode = MODE1']);
    expect(resolution).toMatchObject({
      status: 'proposed',
      replacement: 'set gov_mode = ELECTRIC',
    });
    expect(resolution!.rule?.verified).toBe(false);
  });

  it('does not guess a value the rule has no mapping for', () => {
    const [resolution] = plan(['set gov_mode = SOMETHING_ELSE']);
    expect(resolution).toMatchObject({ status: 'unknown', replacement: null });
  });

  it('reports unknown settings instead of inventing a fix', () => {
    const [resolution] = plan(['set never_existed = 3']);
    expect(resolution).toMatchObject({ status: 'unknown', replacement: null });
    expect(resolution!.rule).toBeUndefined();
  });

  it('ignores rules from a different version era', () => {
    const resolutions = planMigrations({
      rejected: [rejection('set rc_arm_throttle = 1010')],
      rules: [DROP_RULE],
      fromVersion: '4.6.0',
      toVersion: '4.7.0',
    });
    expect(resolutions[0]!.status).toBe('unknown');
  });

  it('handles a rename', () => {
    const resolutions = planMigrations({
      rejected: [rejection('set old_name = 5')],
      rules: [
        {
          ...DROP_RULE,
          id: 'renamer',
          setting: 'old_name',
          action: 'rename',
          renameTo: 'new_name',
        },
      ],
      fromVersion: '4.5.1',
      toVersion: '4.6.0',
    });
    expect(resolutions[0]).toMatchObject({ status: 'auto', replacement: 'set new_name = 5' });
  });

  it('only counts as resolved when nothing needs a human', () => {
    expect(migrationsResolved(plan(['set rc_arm_throttle = 1010']))).toBe(true);
    expect(migrationsResolved(plan(['set gov_mode = MODE1']))).toBe(false);
    expect(migrationsResolved(plan(['set never_existed = 3']))).toBe(false);
  });
});

describe('parseMigrationRules', () => {
  const valid = { schemaVersion: 1, rules: [DROP_RULE] };

  it('accepts a well-formed rule set', () => {
    expect(parseMigrationRules(valid)).toHaveLength(1);
  });

  it('requires provenance — an unsourced rule is a guess', () => {
    const { source: _omitted, ...unsourced } = DROP_RULE;
    expect(() => parseMigrationRules({ schemaVersion: 1, rules: [unsourced] })).toThrowError(
      MigrationRulesError,
    );
    try {
      parseMigrationRules({ schemaVersion: 1, rules: [unsourced] });
    } catch (error) {
      expect((error as MigrationRulesError).issues.join()).toContain('source');
    }
  });

  it('rejects duplicate ids, bad ranges, and unknown components', () => {
    expect(() => parseMigrationRules({ schemaVersion: 1, rules: [DROP_RULE, DROP_RULE] })).toThrowError(
      /duplicate rule id/,
    );
    expect(() =>
      parseMigrationRules({ schemaVersion: 1, rules: [{ ...DROP_RULE, from: 'latest' }] }),
    ).toThrowError(/unparsable version range/);
    expect(() =>
      parseMigrationRules({ schemaVersion: 1, rules: [{ ...DROP_RULE, component: 'betaflight' }] }),
    ).toThrowError(/unknown component/);
  });

  it('requires the payload each action needs', () => {
    expect(() =>
      parseMigrationRules({
        schemaVersion: 1,
        rules: [{ ...DROP_RULE, action: 'map-value', values: undefined }],
      }),
    ).toThrowError(/values/);
  });
});
