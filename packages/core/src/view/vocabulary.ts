// SPDX-License-Identifier: GPL-3.0-only

/**
 * Canonical human-readable labels for devices, journal facets, firmware
 * families, and journal event sentences.
 *
 * Pure functions with zero runtime, Node, or DOM dependencies so every surface
 * (web app, terminal CLI, tests) uses the same vocabulary.
 */

import { escIndexOf, type DeviceId } from '../devices.js';
import type { JournalEntry, JournalFacet } from '../journal/index.js';

export function deviceLabel(id: string): string {
  switch (id) {
    case 'fc':
      return 'Flight Controller';
    case 'esc':
      return 'ESCs';
    case 'rx':
      return 'ELRS Receiver';
    case 'fw':
      return 'Transmitter Firmware';
    case 'sd':
      return 'SD Card';
    case 'rf':
      return 'Internal RF Module';
    default: {
      const match = /^esc-(\d+)$/.exec(id);
      return match !== null ? `ESC ${match[1]}` : id;
    }
  }
}

export function facetLabel(facet: JournalFacet): string {
  switch (facet) {
    case 'firmware':
      return 'Firmware';
    case 'settings':
      return 'Settings';
    case 'packages':
      return 'Packages';
    case 'user-data':
      return 'User Data';
    default: {
      const _exhaustive: never = facet;
      return _exhaustive;
    }
  }
}

export function firmwareFamilyLabel(device: DeviceId): string | undefined {
  if (device === 'fc') return 'Rotorflight';
  if (device === 'esc' || escIndexOf(device) !== undefined) return 'AM32';
  if (device === 'rx' || device === 'rf') return 'ExpressLRS';
  if (device === 'fw') return 'EdgeTX';
  if (device === 'sd') return 'Rotorflight Lua';
  return undefined;
}

export interface JournalEventDescriptionOptions {
  /** Optional display label for a local library firmware build matching the entry's hash. */
  readonly libraryLabel?: string;
}

/**
 * Collapse a redundant parenthetical suffix that repeats the preceding value
 * (for example, `"89e6476a (89e6476a)"` → `"89e6476a"`).
 */
export function normalizeDisplayVersion(version: string): string {
  const trimmed = version.trim();
  const match = /^(.+?)\s+\(([^)]+)\)$/.exec(trimmed);
  if (match !== null && match[1]!.trim().toLowerCase() === match[2]!.trim().toLowerCase()) {
    return match[1]!.trim();
  }
  return trimmed;
}

/**
 * Format a version or build label alongside a short hash without repeating the
 * hash when the label already equals or contains it.
 */
export function formatVersionWithHash(label: string, hash: string): string {
  const cleanLabel = normalizeDisplayVersion(label);
  const cleanHash = hash.trim();
  if (cleanHash === '') return cleanLabel;
  if (cleanLabel.toLowerCase().includes(cleanHash.toLowerCase())) return cleanLabel;
  return `${cleanLabel} (${cleanHash})`;
}

export function journalEventDescription(
  entry: JournalEntry,
  options?: JournalEventDescriptionOptions,
): string {
  const family = firmwareFamilyLabel(entry.device);
  const devLabel = deviceLabel(entry.device);
  const version =
    entry.version !== undefined ? normalizeDisplayVersion(entry.version) : undefined;
  switch (entry.facet) {
    case 'firmware': {
      if (entry.cause === 'pin') {
        return version !== undefined
          ? `Pinned ${devLabel} to ${version}`
          : `Pinned ${devLabel}`;
      }
      if (entry.cause === 'template') {
        return version !== undefined
          ? `Set ${devLabel} target to ${version}`
          : `Set ${devLabel} target`;
      }
      const verb =
        entry.cause === 'restore'
          ? 'Restored'
          : entry.cause === 'capture'
            ? 'Backed up'
            : entry.cause === 'import'
              ? 'Imported'
              : entry.cause === 'observed'
                ? 'Detected'
                : 'Flashed';
      const target =
        family !== undefined && version !== undefined
          ? `${family} ${version}`
          : (version ?? family ?? 'firmware');
      const librarySuffix =
        options?.libraryLabel !== undefined && entry.fingerprint.subject === 'firmware-image'
          ? ` · ${formatVersionWithHash(options.libraryLabel, entry.fingerprint.hex.slice(0, 6))}`
          : '';
      if (
        (entry.cause === 'write' || entry.cause === 'restore') &&
        (entry.device === 'esc' || escIndexOf(entry.device) !== undefined)
      ) {
        return `${verb} ${target}${librarySuffix}, verified by read-back`;
      }
      return `${verb} ${target}${librarySuffix}`;
    }
    case 'settings': {
      const verb =
        entry.cause === 'capture'
          ? 'Recorded'
          : entry.cause === 'restore'
            ? 'Restored'
            : entry.cause === 'import'
              ? 'Imported'
              : entry.cause === 'observed'
                ? 'Detected'
                : 'Applied';
      const detail =
        version !== undefined
          ? family !== undefined
            ? ` (${family} ${version})`
            : ` (${version})`
          : '';
      return `${verb} ${devLabel} settings${detail}`;
    }
    case 'packages': {
      const verb =
        entry.cause === 'restore'
          ? 'Restored'
          : entry.cause === 'capture'
            ? 'Backed up'
            : entry.cause === 'import'
              ? 'Imported'
              : entry.cause === 'observed'
                ? 'Detected'
                : 'Installed';
      const target =
        family !== undefined && version !== undefined
          ? `${family} ${version}`
          : (version ?? family ?? 'packages');
      return `${verb} ${target}`;
    }
    case 'user-data': {
      const verb =
        entry.cause === 'capture'
          ? 'Backed up'
          : entry.cause === 'restore'
            ? 'Restored'
            : entry.cause === 'import'
              ? 'Imported'
              : entry.cause === 'observed'
                ? 'Detected'
                : 'Updated';
      return `${verb} ${devLabel} user data${entry.note !== undefined ? ` (${entry.note})` : ''}`;
    }
    default: {
      const _exhaustive: never = entry.facet;
      return _exhaustive;
    }
  }
}
