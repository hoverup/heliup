// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { parseMigrationRules, planMigrations } from '@heliup/upstream';
import schema from '../schema/migrations.schema.json';
import migrations from '../data/migrations.json';

describe('shipped migration rules', () => {
  it('validates against the JSON Schema', () => {
    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(schema);
    validate(migrations);
    expect(validate.errors ?? []).toEqual([]);
  });

  it('parses and resolves with the core engine', () => {
    expect(parseMigrationRules(migrations)).toHaveLength(2);
  });

  it('every rule cites a real upstream source', () => {
    for (const rule of parseMigrationRules(migrations)) {
      expect(rule.source, rule.id).toMatch(/^https:\/\/github\.com\//);
      expect(rule.rationale.length, rule.id).toBeGreaterThan(20);
    }
  });

  it('resolves the two rejections seen on the Goosky S2 4.5.1 → 4.6.0 upgrade', () => {
    const resolutions = planMigrations({
      rejected: [
        {
          command: 'set gov_mode = MODE1',
          response: '###ERROR IN set: INVALID VALUE###',
        },
        {
          command: 'set rc_arm_throttle = 1010',
          response: '###ERROR IN set: INVALID NAME###',
        },
      ],
      rules: parseMigrationRules(migrations),
      fromVersion: '4.5.1',
      toVersion: '4.6.0',
    });

    // The removed parameter is mechanical: drop it, no questions asked.
    expect(resolutions[1]).toMatchObject({
      setting: 'rc_arm_throttle',
      status: 'auto',
      replacement: null,
    });

    // The governor mode changes behaviour, so it waits for a human even
    // though heliup knows the answer.
    expect(resolutions[0]).toMatchObject({
      setting: 'gov_mode',
      status: 'proposed',
      replacement: 'set gov_mode = ELECTRIC',
    });
    expect(resolutions[0]!.rule?.reviewHint).toContain('gov_mode = OFF');
  });

  it('never auto-applies a rule that changes flight behaviour', () => {
    for (const rule of parseMigrationRules(migrations)) {
      if (rule.action === 'map-value') expect(rule.verified, rule.id).toBe(false);
    }
  });
});
