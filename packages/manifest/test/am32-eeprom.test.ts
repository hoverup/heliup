// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import schema from '../schema/am32-eeprom.schema.json';
import data from '../data/am32-eeprom.json';
import {
  DEFAULT_AM32_EEPROM_SCHEMA,
  loadAm32EepromSchema,
  parseAm32EepromSchema,
} from '../src/index.js';

describe('am32-eeprom schema', () => {
  it('validates against the JSON Schema (strict producer-side check)', () => {
    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(schema);
    const valid = validate(data);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });

  it('parses cleanly through loadAm32EepromSchema and matches DEFAULT_AM32_EEPROM_SCHEMA', () => {
    const loaded = loadAm32EepromSchema();
    expect(loaded).toBe(DEFAULT_AM32_EEPROM_SCHEMA);
    expect(loaded.schemaVersion).toBe(1);
    expect(loaded.fields).toHaveLength(41);
    const highlighted = loaded.fields.filter((f) => f.format !== undefined);
    expect(highlighted).toHaveLength(18);
  });

  it('contains no duplicate field names or highlight orders', () => {
    const names = DEFAULT_AM32_EEPROM_SCHEMA.fields.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);

    const orders = DEFAULT_AM32_EEPROM_SCHEMA.fields
      .map((f) => f.highlightOrder)
      .filter((order): order is number => order !== undefined);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it('rejects malformed custom schemas', () => {
    expect(() => parseAm32EepromSchema({ schemaVersion: 2, fields: [] })).toThrow(/schemaVersion/);
    expect(() => parseAm32EepromSchema({ schemaVersion: 1, fields: [] })).toThrow(/non-empty/);
    expect(() =>
      parseAm32EepromSchema({
        schemaVersion: 1,
        fields: [
          { name: 'DUP', offset: 5, size: 1 },
          { name: 'DUP', offset: 6, size: 1 },
        ],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      parseAm32EepromSchema({
        schemaVersion: 1,
        fields: [{ name: 'BAD', offset: 5, size: 1, format: { kind: 'unknown' } }],
      }),
    ).toThrow(/unknown format kind/);
  });
});
