// SPDX-License-Identifier: GPL-3.0-only

/**
 * Pure queries over a {@link JournalDoc}. Mutation lives on `Registry` — the
 * one owner of the persisted document — so these can be pure functions any
 * surface may call over data it already holds.
 */

import type { DeviceId } from '../devices.js';
import type {
  JournalDoc,
  JournalEntry,
  JournalFacet,
  JournalState,
  MachineJournalEntry,
} from './types.js';

export interface JournalFilter {
  readonly device?: DeviceId;
  readonly facet?: JournalFacet;
}

/**
 * Entries for one machine, NEWEST FIRST.
 *
 * Ordered by `when` — an absorbed record keeps its own time, so migration can
 * append an old snapshot after a new capture and history still reads in the
 * order it happened. Ties (two appends in one millisecond) keep append order,
 * later append newer.
 */
export function journalEntriesFor(
  journal: JournalDoc | undefined,
  machineId: string,
  filter: JournalFilter = {},
): readonly JournalEntry[] {
  if (journal === undefined) return [];
  const matches = journal.entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry }) =>
        entry.machineId === machineId &&
        (filter.device === undefined || entry.device === filter.device) &&
        (filter.facet === undefined || entry.facet === filter.facet),
    );
  matches.sort((a, b) => {
    if (a.entry.when < b.entry.when) return 1;
    if (a.entry.when > b.entry.when) return -1;
    return b.index - a.index;
  });
  return matches.map(({ entry }) => stripMachine(entry));
}

/** The newest entry for one device's facet, or undefined. */
export function newestJournalEntry(
  journal: JournalDoc | undefined,
  machineId: string,
  device: DeviceId,
  facet: JournalFacet,
): JournalEntry | undefined {
  return journalEntriesFor(journal, machineId, { device, facet })[0];
}

/**
 * One device's facet history as STATES, newest first — consecutive entries
 * sharing a fingerprint hash are one state observed several times, and the
 * grouping is what stops a surface presenting them as duplicates.
 *
 * Consecutive, deliberately: A → B → A is three states, not two, because the
 * device really was in A, then B, then A again — collapsing the two As would
 * erase the excursion, which is the one thing a journal must never do.
 */
export function journalStatesFor(
  journal: JournalDoc | undefined,
  machineId: string,
  device: DeviceId,
  facet: JournalFacet,
): readonly JournalState[] {
  const entries = journalEntriesFor(journal, machineId, { device, facet });
  const states: JournalState[] = [];
  for (const entry of entries) {
    const current = states[states.length - 1];
    if (current !== undefined && current.fingerprint.hex === entry.fingerprint.hex) {
      states[states.length - 1] = {
        fingerprint: current.fingerprint,
        observations: [...current.observations, entry],
      };
    } else {
      states.push({ fingerprint: entry.fingerprint, observations: [entry] });
    }
  }
  return states;
}

/** A pooled text payload by its hash, or undefined when the pool lacks it. */
export function journalTextOf(journal: JournalDoc | undefined, sha256: string): string | undefined {
  return journal?.texts[sha256];
}

function stripMachine(entry: MachineJournalEntry): JournalEntry {
  const { machineId: _machineId, ...rest } = entry;
  return rest;
}
