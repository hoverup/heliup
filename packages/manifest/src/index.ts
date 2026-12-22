// SPDX-License-Identifier: GPL-3.0-only

import rawAm32EepromSchema from '../data/am32-eeprom.json' with { type: 'json' };

/**
 * Declarative formatting rules for an AM32 EEPROM setting byte.
 *
 * Every format kind maps a raw integer byte directly to a display string with
 * zero per-field code in callers.
 */
export type Am32EepromFormat =
  | { readonly kind: 'bool' }
  | {
      readonly kind: 'enum';
      readonly values: Readonly<Record<string, string>>;
      readonly fallback?: string;
    }
  | {
      readonly kind: 'linear';
      readonly scale: number;
      readonly offset: number;
      readonly unit: string;
      readonly decimals?: number;
      readonly space?: boolean;
      readonly min?: number;
      readonly max?: number;
      readonly outOfRange?: string;
    }
  | {
      readonly kind: 'unit';
      readonly unit: string;
      readonly space?: boolean;
      readonly min?: number;
      readonly max?: number;
      readonly outOfRange?: string;
    }
  | { readonly kind: 'am32-timing-advance' }
  | { readonly kind: 'am32-brake-on-zero' }
  | { readonly kind: 'am32-demag-comp' };

/** Declarative specification of one field inside an AM32 EEPROM settings page. */
export interface Am32EepromFieldSpec {
  readonly name: string;
  readonly offset: number;
  readonly size: number;
  /** Absent from settings pages written by an older layout revision. */
  readonly minLayoutRevision?: number;
  /** Absent before this AM32 release even where the layout revision allows it. */
  readonly minFirmware?: readonly [major: number, minor: number];
  /** Human-readable display label for highlighted settings. */
  readonly label?: string;
  /** Display ordering for highlighted settings (1-based). */
  readonly highlightOrder?: number;
  /** Declarative display formatter for this byte. */
  readonly format?: Am32EepromFormat;
}

/** Versioned AM32 EEPROM layout and formatting schema. */
export interface Am32EepromSchema {
  readonly schemaVersion: 1;
  readonly updatedAt?: string;
  readonly notes?: string;
  readonly fields: readonly Am32EepromFieldSpec[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFormat(raw: unknown, context: string): Am32EepromFormat {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    throw new Error(`${context}: format must be an object with a string kind`);
  }
  switch (raw.kind) {
    case 'bool':
    case 'am32-timing-advance':
    case 'am32-brake-on-zero':
    case 'am32-demag-comp':
      return { kind: raw.kind };
    case 'enum': {
      if (!isRecord(raw.values)) {
        throw new Error(`${context}: enum format requires a values object`);
      }
      const values: Record<string, string> = {};
      for (const [key, val] of Object.entries(raw.values)) {
        if (typeof val !== 'string') {
          throw new Error(`${context}: enum value for "${key}" must be a string`);
        }
        values[key] = val;
      }
      if (raw.fallback !== undefined && typeof raw.fallback !== 'string') {
        throw new Error(`${context}: enum fallback must be a string`);
      }
      return {
        kind: 'enum',
        values,
        ...(raw.fallback !== undefined ? { fallback: raw.fallback } : {}),
      };
    }
    case 'linear': {
      if (typeof raw.scale !== 'number' || typeof raw.offset !== 'number' || typeof raw.unit !== 'string') {
        throw new Error(`${context}: linear format requires numeric scale, offset and string unit`);
      }
      if (raw.decimals !== undefined && (!Number.isInteger(raw.decimals) || (raw.decimals as number) < 0)) {
        throw new Error(`${context}: linear decimals must be a non-negative integer`);
      }
      if (raw.space !== undefined && typeof raw.space !== 'boolean') {
        throw new Error(`${context}: linear space must be a boolean`);
      }
      if (raw.min !== undefined && typeof raw.min !== 'number') {
        throw new Error(`${context}: linear min must be a number`);
      }
      if (raw.max !== undefined && typeof raw.max !== 'number') {
        throw new Error(`${context}: linear max must be a number`);
      }
      if (raw.outOfRange !== undefined && typeof raw.outOfRange !== 'string') {
        throw new Error(`${context}: linear outOfRange must be a string`);
      }
      return {
        kind: 'linear',
        scale: raw.scale,
        offset: raw.offset,
        unit: raw.unit,
        ...(raw.decimals !== undefined ? { decimals: raw.decimals as number } : {}),
        ...(raw.space !== undefined ? { space: raw.space } : {}),
        ...(raw.min !== undefined ? { min: raw.min } : {}),
        ...(raw.max !== undefined ? { max: raw.max } : {}),
        ...(raw.outOfRange !== undefined ? { outOfRange: raw.outOfRange } : {}),
      };
    }
    case 'unit': {
      if (typeof raw.unit !== 'string') {
        throw new Error(`${context}: unit format requires a string unit`);
      }
      if (raw.space !== undefined && typeof raw.space !== 'boolean') {
        throw new Error(`${context}: unit space must be a boolean`);
      }
      if (raw.min !== undefined && typeof raw.min !== 'number') {
        throw new Error(`${context}: unit min must be a number`);
      }
      if (raw.max !== undefined && typeof raw.max !== 'number') {
        throw new Error(`${context}: unit max must be a number`);
      }
      if (raw.outOfRange !== undefined && typeof raw.outOfRange !== 'string') {
        throw new Error(`${context}: unit outOfRange must be a string`);
      }
      return {
        kind: 'unit',
        unit: raw.unit,
        ...(raw.space !== undefined ? { space: raw.space } : {}),
        ...(raw.min !== undefined ? { min: raw.min } : {}),
        ...(raw.max !== undefined ? { max: raw.max } : {}),
        ...(raw.outOfRange !== undefined ? { outOfRange: raw.outOfRange } : {}),
      };
    }
    default:
      throw new Error(`${context}: unknown format kind "${raw.kind}"`);
  }
}

/** Validate and parse a declarative AM32 EEPROM schema object. */
export function parseAm32EepromSchema(input: unknown): Am32EepromSchema {
  if (!isRecord(input)) {
    throw new Error('AM32 EEPROM schema must be an object');
  }
  if (input.schemaVersion !== 1) {
    throw new Error(`unsupported AM32 EEPROM schemaVersion: ${String(input.schemaVersion)}`);
  }
  if (!Array.isArray(input.fields) || input.fields.length === 0) {
    throw new Error('AM32 EEPROM schema must define a non-empty fields array');
  }
  const seen = new Set<string>();
  const fields: Am32EepromFieldSpec[] = input.fields.map((entry, index) => {
    const context = `fields[${index}]`;
    if (!isRecord(entry)) {
      throw new Error(`${context} must be an object`);
    }
    if (typeof entry.name !== 'string' || entry.name === '') {
      throw new Error(`${context}.name must be a non-empty string`);
    }
    if (seen.has(entry.name)) {
      throw new Error(`${context}: duplicate field name "${entry.name}"`);
    }
    seen.add(entry.name);
    if (!Number.isInteger(entry.offset) || (entry.offset as number) < 0) {
      throw new Error(`${context}.offset must be a non-negative integer`);
    }
    if (!Number.isInteger(entry.size) || (entry.size as number) < 1) {
      throw new Error(`${context}.size must be a positive integer`);
    }
    if (
      entry.minLayoutRevision !== undefined &&
      (!Number.isInteger(entry.minLayoutRevision) || (entry.minLayoutRevision as number) < 0)
    ) {
      throw new Error(`${context}.minLayoutRevision must be a non-negative integer`);
    }
    let minFirmware: readonly [major: number, minor: number] | undefined;
    if (entry.minFirmware !== undefined) {
      if (
        !Array.isArray(entry.minFirmware) ||
        entry.minFirmware.length !== 2 ||
        !Number.isInteger(entry.minFirmware[0]) ||
        !Number.isInteger(entry.minFirmware[1]) ||
        (entry.minFirmware[0] as number) < 0 ||
        (entry.minFirmware[1] as number) < 0
      ) {
        throw new Error(`${context}.minFirmware must be a [major, minor] tuple of non-negative integers`);
      }
      minFirmware = [entry.minFirmware[0] as number, entry.minFirmware[1] as number];
    }
    if (entry.label !== undefined && (typeof entry.label !== 'string' || entry.label === '')) {
      throw new Error(`${context}.label must be a non-empty string`);
    }
    if (
      entry.highlightOrder !== undefined &&
      (!Number.isInteger(entry.highlightOrder) || (entry.highlightOrder as number) < 1)
    ) {
      throw new Error(`${context}.highlightOrder must be a positive integer`);
    }
    const format = entry.format !== undefined ? parseFormat(entry.format, context) : undefined;
    return {
      name: entry.name,
      offset: entry.offset as number,
      size: entry.size as number,
      ...(entry.minLayoutRevision !== undefined
        ? { minLayoutRevision: entry.minLayoutRevision as number }
        : {}),
      ...(minFirmware !== undefined ? { minFirmware } : {}),
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.highlightOrder !== undefined ? { highlightOrder: entry.highlightOrder as number } : {}),
      ...(format !== undefined ? { format } : {}),
    };
  });
  return {
    schemaVersion: 1,
    ...(typeof input.updatedAt === 'string' ? { updatedAt: input.updatedAt } : {}),
    ...(typeof input.notes === 'string' ? { notes: input.notes } : {}),
    fields,
  };
}

/** The shipped AM32 EEPROM layout and formatting schema. */
export const DEFAULT_AM32_EEPROM_SCHEMA: Am32EepromSchema = parseAm32EepromSchema(rawAm32EepromSchema);

/** Load and validate an AM32 EEPROM schema, defaulting to the shipped dataset. */
export function loadAm32EepromSchema(input?: unknown): Am32EepromSchema {
  return input === undefined ? DEFAULT_AM32_EEPROM_SCHEMA : parseAm32EepromSchema(input);
}
