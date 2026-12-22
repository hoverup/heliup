// SPDX-License-Identifier: GPL-3.0-only

import {
  Registry,
  deviceLabel,
  escIndexOf,
  facetLabel,
  findManifestVersionBySha256,
  firmwareFamilyLabel,
  formatVersionWithHash,
  normalizeDisplayVersion,
  type Aircraft,
  type DeviceId,
  type JournalEntry,
  type Radio,
  type ResolvedBaseline,
  type SettingsSnapshot,
} from '@heliup/core';
import type { AircraftSession, EscDiscoveryStatus } from '@heliup/flows';
import { diffSettingsDumps } from './settingsDiff.js';

export {
  deviceLabel,
  facetLabel,
  findManifestVersionBySha256,
  firmwareFamilyLabel,
  formatVersionWithHash,
  normalizeDisplayVersion,
};

export {
  ActivityPhase,
  IDLE_BUSY,
  activityFromProgress,
  activityLabel,
  activityMatchesRow,
  busyActivity,
  type BusyState,
  type DeviceActivity,
  type ParsedJobProgress,
} from './activity.js';

export {
  actionableChanges,
  activeTargetVersion,
  baselineForElrsAircraft,
  baselineForElrsRadio,
  baselineForRadioFw,
  baselineForRadioLua,
  commitButtonState,
  defaultRelease,
  deviceRowPresentation,
  effectiveAircraftBaseline,
  effectiveIntentFor,
  effectiveRadioBaseline,
  isDevicePinned,
  manifestVersionsForComponent,
  channelLabel,
  orderedBaselines,
  orderedChannelBaselines,
  planAircraftView,
  releaseLabel,
  rowNeedsChange,
  rowStatus,
  safeCompareVersion,
  withFallbackIntents,
  withTargetIntents,
  type CommitButtonState,
  type DeviceRowPresentation,
  type DotTone,
  type ReleaseLabelScope,
  type RowStatus,
  type RowStatusKind,
} from './baseline.js';

export {
  combineSettingsDiff,
  diffEscSettingsPages,
  diffSettingsDumps,
  escSettingComparisonRows,
  groupRotorflightLines,
  pairRotorflightDisplayRows,
  type EscSettingComparisonRow,
  type EscSettingsDiffSummary,
  type EscSettingsPageInput,
  type LiveRestoreDiff,
  type RotorflightDisplayRow,
  type RotorflightSectionGroup,
  type SettingsDiffLine,
  type SettingsDiffSummary,
} from './settingsDiff.js';

export type Selection =
  | { readonly kind: 'aircraft'; readonly id: string }
  | { readonly kind: 'radio'; readonly id: string };

export type AircraftTab = 'overview' | 'history';

export type RadioTab = 'overview' | 'history';

export type RadioUsbMode = 'sd' | 'rf';

export type RadioDeviceId = 'fw' | 'sd' | 'rf';

export type HistoryFilter = 'all' | 'settings' | 'firmware' | 'packages' | 'user-data';

export type HistoryCompareMode = 'previous' | 'live' | 'full';

export interface PendingEscUpdate {
  readonly aircraftId: string;
  readonly targetBaseline: ResolvedBaseline;
  readonly warning: string;
}

/**
 * Single source of truth for which aircraft devices are live right now:
 * - `fc`: live whenever connected over USB serial for this aircraft
 * - `esc` / `esc-N`: live only when scanned with a fresh flight battery (`> 0V`)
 * - `rx`: live only when scanned on the current session (`remembered.live && rx`)
 */
export function computeAircraftLiveDevices(
  aircraft: Aircraft | undefined,
  connected: boolean,
  liveSession: AircraftSession | undefined,
  escDiscoveryStatus: EscDiscoveryStatus | undefined,
): Set<DeviceId> {
  const live = new Set<DeviceId>();
  if (!connected || liveSession === undefined) return live;
  if (aircraft !== undefined && liveSession.aircraftId !== aircraft.id) return live;

  live.add('fc');

  const hasLiveBattery = (liveSession.batteryIfFresh()?.voltage ?? 0) > 0;
  if (escDiscoveryStatus === 'scanned' && hasLiveBattery) {
    live.add('esc');
    const source = aircraft ?? liveSession.detect.aircraft;
    for (const id of Object.keys(source.devices)) {
      if (escIndexOf(id) !== undefined) {
        live.add(id as DeviceId);
      }
    }
  }

  if (liveSession.remembered.live && liveSession.remembered.rx !== undefined) {
    live.add('rx');
  }

  return live;
}

export interface EscOverviewRow {
  readonly id: DeviceId;
  readonly label: string;
  readonly version: string | undefined;
}

export type HistoryItem =
  | {
      readonly kind: 'snapshot';
      readonly key: string;
      readonly at: string;
      readonly snap: SettingsSnapshot;
    }
  | {
      readonly kind: 'firmware';
      readonly key: string;
      readonly at: string;
      readonly entry: JournalEntry;
    }
  | {
      readonly kind: 'packages';
      readonly key: string;
      readonly at: string;
      readonly entry: JournalEntry;
    }
  | {
      readonly kind: 'user-data';
      readonly key: string;
      readonly at: string;
      readonly entry: JournalEntry;
    };

export interface BatteryIndicator {
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'err';
  /** 0–100 LiPo charge estimate (3.50V–4.20V/cell), or undefined when cell count is unlatched. */
  readonly fillPercent: number | undefined;
  readonly perCell: number | undefined;
}

const LIPO_EMPTY_CELL_V = 3.5;
const LIPO_FULL_CELL_V = 4.2;
const LIPO_LOW_CELL_V = 3.7;

export function batteryIndicator(voltage: number, cellCount: number): BatteryIndicator {
  if (cellCount <= 0) {
    return {
      label: `${voltage.toFixed(1)}V`,
      tone: 'warn',
      fillPercent: undefined,
      perCell: undefined,
    };
  }
  const perCell = voltage / cellCount;
  const fraction = Math.max(
    0,
    Math.min(1, (perCell - LIPO_EMPTY_CELL_V) / (LIPO_FULL_CELL_V - LIPO_EMPTY_CELL_V)),
  );
  const fillPercent = Math.round(fraction * 100);
  const tone: 'ok' | 'warn' | 'err' =
    perCell < LIPO_EMPTY_CELL_V ? 'err' : perCell < LIPO_LOW_CELL_V ? 'warn' : 'ok';
  return {
    label: `${voltage.toFixed(1)}V · ${cellCount}S`,
    tone,
    fillPercent,
    perCell,
  };
}

/**
 * Derive Overview ESC rows directly from `Registry.devices`.
 * - Once per-ESC entries exist (`esc-0`, `esc-1`, …), always return one stable
 *   row per ESC sorted by index (never collapsing/expanding mid-flash).
 * - Legacy collective-only `esc` or unscanned → single `ESCs` row.
 */
export function escOverviewRows(aircraft: Aircraft): readonly EscOverviewRow[] {
  const perEsc: Array<{ readonly index: number; readonly id: `esc-${number}`; readonly version: string }> = [];
  for (const [id, reading] of Object.entries(aircraft.devices)) {
    const index = escIndexOf(id);
    if (index === undefined || reading === undefined) continue;
    perEsc.push({ index, id: id as `esc-${number}`, version: reading.version });
  }
  if (perEsc.length > 0) {
    perEsc.sort((a, b) => a.index - b.index);
    return perEsc.map((e) => ({
      id: e.id,
      label: deviceLabel(e.id),
      version: e.version,
    }));
  }
  return [{ id: 'esc', label: deviceLabel('esc'), version: aircraft.devices.esc?.version }];
}

export function snapshotEscSettingEntries(
  aircraft: Aircraft,
  snap: SettingsSnapshot,
  reg: Registry | undefined,
): readonly JournalEntry[] {
  if (reg === undefined) return [];
  const snapTime = Date.parse(snap.takenAt);
  if (Number.isNaN(snapTime)) return [];
  const entries = reg.journalEntries(aircraft.id, { facet: 'settings' });
  const bestByIndex = new Map<number, { entry: JournalEntry; delta: number }>();
  for (const entry of entries) {
    const index = escIndexOf(entry.device);
    if (index === undefined) continue;
    if (entry.cause !== 'capture') continue;
    if (entry.content.kind !== 'bytes') continue;
    const entryTime = Date.parse(entry.when);
    if (Number.isNaN(entryTime)) continue;
    const delta = Math.abs(snapTime - entryTime);
    if (delta > 120_000) continue;
    const prev = bestByIndex.get(index);
    if (prev === undefined || delta < prev.delta) {
      bestByIndex.set(index, { entry, delta });
    }
  }
  return [...bestByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, value]) => value.entry);
}

export function snapshotIncludesEscs(
  aircraft: Aircraft,
  snap: SettingsSnapshot,
  reg: Registry | undefined,
): boolean {
  return snapshotEscSettingEntries(aircraft, snap, reg).length > 0;
}

export function findSnapshotJournalEntry(
  aircraftId: string,
  snap: SettingsSnapshot,
  reg: Registry | undefined,
): JournalEntry | undefined {
  if (reg === undefined) return undefined;
  return reg
    .journalEntries(aircraftId, { device: 'fc', facet: 'settings' })
    .find((entry) => entry.snapshot?.id === snap.id);
}

export const AUTO_PRE_FLASH_NOTE = 'pre-flash backup';
export const DEFAULT_SETTINGS_BACKUP_LABEL = `${facetLabel('settings')} backup`;

export function isAutoPreFlashBackup(note: string | undefined): boolean {
  return note?.trim().toLowerCase() === AUTO_PRE_FLASH_NOTE;
}

export function isUserNamedSnapshot(note: string | undefined): boolean {
  const trimmed = note?.trim();
  if (trimmed === undefined || trimmed === '') return false;
  const lower = trimmed.toLowerCase();
  return lower !== AUTO_PRE_FLASH_NOTE && lower !== DEFAULT_SETTINGS_BACKUP_LABEL.toLowerCase();
}

export function historyItemTitle(item: HistoryItem, noteOverride?: string): string {
  const note = (
    noteOverride ?? (item.kind === 'snapshot' ? item.snap.note : item.entry.note)
  )?.trim();
  if (item.kind === 'snapshot') {
    return isUserNamedSnapshot(note) ? note! : `${facetLabel('settings')} saved`;
  }
  if (note !== undefined && note !== '') return note;
  const family = firmwareFamilyLabel(item.entry.device);
  const ver =
    item.entry.version !== undefined ? normalizeDisplayVersion(item.entry.version) : undefined;
  if (family !== undefined && ver !== undefined) return `${family} ${ver}`;
  if (family !== undefined) return family;
  if (ver !== undefined) return `${deviceLabel(item.entry.device)} ${ver}`;
  return deviceLabel(item.entry.device);
}

export function historyItemsFor(
  aircraft: Aircraft,
  reg: Registry | undefined,
): readonly HistoryItem[] {
  const snapshots: HistoryItem[] = aircraft.snapshots.map((snap) => ({
    kind: 'snapshot',
    key: `snap:${snap.id}`,
    at: snap.takenAt,
    snap,
  }));
  const fwEvents: HistoryItem[] = (reg?.journalEntries(aircraft.id, { facet: 'firmware' }) ?? [])
    .filter((entry) => entry.cause === 'write' || entry.cause === 'restore')
    .map((entry) => ({
      kind: 'firmware',
      key: `journal:${entry.id}`,
      at: entry.when,
      entry,
    }));
  return [...snapshots, ...fwEvents].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
}

export function radioHistoryItemsFor(
  radio: Radio,
  reg: Registry | undefined,
): readonly HistoryItem[] {
  if (reg === undefined) return [];
  const pkgEvents: HistoryItem[] = reg
    .journalEntries(radio.id, { facet: 'packages' })
    .filter(
      (entry) => entry.cause === 'write' || entry.cause === 'restore' || entry.cause === 'import',
    )
    .map((entry) => ({
      kind: 'packages',
      key: `journal:${entry.id}`,
      at: entry.when,
      entry,
    }));
  const fwEvents: HistoryItem[] = reg
    .journalEntries(radio.id, { facet: 'firmware' })
    .filter(
      (entry) => entry.cause === 'write' || entry.cause === 'restore' || entry.cause === 'import',
    )
    .map((entry) => ({
      kind: 'firmware',
      key: `journal:${entry.id}`,
      at: entry.when,
      entry,
    }));
  const userDataEvents: HistoryItem[] = reg
    .journalEntries(radio.id, { facet: 'user-data' })
    .filter(
      (entry) => entry.cause === 'capture' || entry.cause === 'restore' || entry.cause === 'import',
    )
    .map((entry) => ({
      kind: 'user-data',
      key: `journal:${entry.id}`,
      at: entry.when,
      entry,
    }));
  return [...pkgEvents, ...fwEvents, ...userDataEvents].sort((x, y) =>
    x.at < y.at ? 1 : x.at > y.at ? -1 : 0,
  );
}

export function filterHistoryItems(
  items: readonly HistoryItem[],
  filter: HistoryFilter,
): readonly HistoryItem[] {
  switch (filter) {
    case 'all':
      return items;
    case 'settings':
      return items.filter((item) => item.kind === 'snapshot');
    case 'firmware':
      return items.filter((item) => item.kind === 'firmware');
    case 'packages':
      return items.filter((item) => item.kind === 'packages');
    case 'user-data':
      return items.filter((item) => item.kind === 'user-data');
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

/**
 * Omit duplicate automatic pre-flash backups that captured zero changes from
 * the chronologically previous settings snapshot. Initial snapshots, changed
 * pre-flash backups, manual `Record Settings` captures, and user-renamed
 * backups are always retained.
 *
 * Expects `items` in newest-first order (as returned by `historyItemsFor`).
 */
export function visibleHistoryItems(
  items: readonly HistoryItem[],
  aircraftId: string | undefined,
  registry: Registry | undefined,
): readonly HistoryItem[] {
  return items.filter((item) => {
    if (item.kind !== 'snapshot') return true;
    const snap = item.snap;
    const journalEntry =
      aircraftId !== undefined ? findSnapshotJournalEntry(aircraftId, snap, registry) : undefined;
    const note = journalEntry?.note ?? snap.note;
    if (!isAutoPreFlashBackup(note)) return true;
    const prevSnap = previousSnapshotFor(items, snap);
    if (prevSnap === undefined || prevSnap.settingsDump === undefined) return true;
    const diff = diffSettingsDumps(prevSnap.settingsDump, snap.settingsDump ?? '');
    return diff.changedCount > 0;
  });
}

export function previousSnapshotFor(
  items: readonly HistoryItem[],
  snap: SettingsSnapshot,
): SettingsSnapshot | undefined {
  let seen = false;
  for (const item of items) {
    if (item.kind !== 'snapshot') continue;
    if (seen) return item.snap;
    if (item.snap.id === snap.id) seen = true;
  }
  return undefined;
}

export function newestSnapshot(aircraft: Aircraft): SettingsSnapshot | undefined {
  const withDump = aircraft.snapshots.filter(
    (s) => s.settingsDump !== undefined && s.settingsDump.trim() !== '',
  );
  withDump.sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1));
  return withDump[0];
}
