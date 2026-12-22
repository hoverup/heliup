// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  fingerprintEscSettings,
  firmwareImageFingerprint,
  loadManifest,
  type Aircraft,
  type PlanAction,
  type SettingsSnapshot,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import {
  ActivityPhase,
  actionableChanges,
  activeTargetVersion,
  activityFromProgress,
  activityLabel,
  activityMatchesRow,
  combineSettingsDiff,
  commitButtonState,
  computeAircraftLiveDevices,
  deviceLabel,
  deviceRowPresentation,
  diffEscSettingsPages,
  diffSettingsDumps,
  escOverviewRows,
  escSettingComparisonRows,
  facetLabel,
  filterHistoryItems,
  findManifestVersionBySha256,
  firmwareFamilyLabel,
  groupRotorflightLines,
  historyItemTitle,
  historyItemsFor,
  isAutoPreFlashBackup,
  isDevicePinned,
  isUserNamedSnapshot,
  manifestVersionsForComponent,
  pairRotorflightDisplayRows,
  planAircraftView,
  previousSnapshotFor,
  radioHistoryItemsFor,
  releaseLabel,
  rowStatus,
  snapshotEscSettingEntries,
  snapshotIncludesEscs,
  visibleHistoryItems,
} from './state.js';

const manifest = loadManifest(manifestJson);

function makeAircraft(overrides: Partial<Aircraft> = {}): Aircraft {
  return {
    id: 'aircraft-test',
    name: 'Test Heli',
    hardwareTarget: 'STM32F405',
    devices: {},
    snapshots: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<SettingsSnapshot> = {}): SettingsSnapshot {
  return {
    id: 'snap-1',
    takenAt: '2026-12-10T10:00:00.000Z',
    versions: { rotorflight: '4.6.0' },
    settingsDump: 'feature -AIRMODE\nsave',
    ...overrides,
  };
}

describe('deviceLabel', () => {
  it('maps known device IDs and indexed ESCs consistently, falling back to raw ID', () => {
    expect(deviceLabel('fc')).toBe('Flight Controller');
    expect(deviceLabel('esc')).toBe('ESCs');
    expect(deviceLabel('esc-0')).toBe('ESC 0');
    expect(deviceLabel('esc-1')).toBe('ESC 1');
    expect(deviceLabel('esc-12')).toBe('ESC 12');
    expect(deviceLabel('rx')).toBe('ELRS Receiver');
    expect(deviceLabel('fw')).toBe('Transmitter Firmware');
    expect(deviceLabel('sd')).toBe('SD Card');
    expect(deviceLabel('rf')).toBe('Internal RF Module');
    expect(deviceLabel('gps')).toBe('gps');
  });
});

describe('escOverviewRows', () => {
  it('returns a single unscanned ESCs row when no ESC entries exist', () => {
    const aircraft = makeAircraft();
    expect(escOverviewRows(aircraft)).toEqual([
      { id: 'esc', label: 'ESCs', version: undefined },
    ]);
  });

  it('keeps matching per-ESC entries as individual stable ESC rows sorted by index', () => {
    const aircraft = makeAircraft({
      devices: {
        'esc-1': { version: '2.22', source: 'msp', detectedAt: '2026-12-20T00:00:00.000Z' },
        'esc-0': { version: '2.22', source: 'msp', detectedAt: '2026-12-20T00:00:00.000Z' },
      },
    });
    expect(escOverviewRows(aircraft)).toEqual([
      { id: 'esc-0', label: 'ESC 0', version: '2.22' },
      { id: 'esc-1', label: 'ESC 1', version: '2.22' },
    ]);
  });

  it('splits mixed per-ESC entries into individual ESC rows sorted by index', () => {
    const aircraft = makeAircraft({
      devices: {
        'esc-1': { version: '2.20', source: 'msp', detectedAt: '2026-12-20T00:00:00.000Z' },
        'esc-0': { version: '2.22', source: 'msp', detectedAt: '2026-12-20T00:00:00.000Z' },
      },
    });
    expect(escOverviewRows(aircraft)).toEqual([
      { id: 'esc-0', label: 'ESC 0', version: '2.22' },
      { id: 'esc-1', label: 'ESC 1', version: '2.20' },
    ]);
  });

  it('returns a single ESCs row for legacy collective-only esc entries', () => {
    const aircraft = makeAircraft({
      devices: {
        esc: { version: '2.20', source: 'remembered', detectedAt: '2026-12-20T00:00:00.000Z' },
      },
    });
    expect(escOverviewRows(aircraft)).toEqual([
      { id: 'esc', label: 'ESCs', version: '2.20' },
    ]);
  });
});

describe('planAircraftView', () => {
  it('plans only the lagging ESC for a mixed pair, and reports zero writes once updated', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const created = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2 Ultra',
      hardwareTarget: 'STM32F405',
    });
    await registry.recordAircraftDetection(created.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
      { device: 'rx', version: '4.2.0-RC1', source: 'msp' },
      { device: 'esc-0', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
      { device: 'esc-1', version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    await registry.applyAircraftTemplate(created.id, manifest.baseline('rf-2.3.1'));

    const before = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
    });
    const pendingBefore = actionableChanges(before.plan);
    expect(pendingBefore.map((a) => [a.id, a.current, a.target])).toEqual([
      ['esc-1', '2.20', '2.22'],
    ]);
    expect(before.plan.actions.find((a) => a.id === 'esc-0')?.kind).toBe('noop');

    // Record esc-1 as flashed to 2.22 in Registry (same path Stage 1 uses).
    await registry.recordAircraftDetection(created.id, [
      { device: 'esc-1', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);

    const after = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
    });
    expect(actionableChanges(after.plan)).toEqual([]);
  });

  it('uses default release intents without mutating an aircraft that has no appliedTemplate', () => {
    const aircraft = makeAircraft({
      devices: {
        fc: { version: '4.5.1', source: 'msp', detectedAt: '2026-12-20T00:00:00.000Z' },
      },
    });
    const job = planAircraftView({ aircraft, manifest });
    expect(aircraft.appliedTemplate).toBeUndefined();
    expect(aircraft.intents).toBeUndefined();
    expect(actionableChanges(job.plan).map((a) => a.id)).toContain('fc');
  });

  it('previews an explicit targetBaseline without mutating Registry and preserves pins', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const created = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899ccdd',
      name: 'Preview Heli',
      hardwareTarget: 'STM32F405',
    });
    await registry.recordAircraftDetection(created.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
      { device: 'esc-0', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
      { device: 'esc-1', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    await registry.applyAircraftTemplate(created.id, manifest.baseline('rf-2.3.1'));
    await registry.pinAircraftDevice(created.id, 'esc-1', '2.22', 'Hold tail on 2.22');

    const beforeJournalLen = registry.journalEntries(created.id).length;
    const beforeSnapshot = structuredClone(registry.getAircraft(created.id));

    const stable = manifest.baseline('rf-2.2-stable');
    const preview = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
      targetBaseline: stable,
    });

    // Registry and aircraft record are untouched.
    expect(registry.getAircraft(created.id)).toEqual(beforeSnapshot);
    expect(registry.journalEntries(created.id).length).toBe(beforeJournalLen);

    // Unpinned esc-0 reflects the previewed release; FC (4.6.0) and pinned esc-1 stay noop.
    const pending = actionableChanges(preview.plan);
    expect(pending.map((a) => [a.id, a.current, a.target])).toEqual([
      ['esc-0', '2.22', '2.20'],
    ]);
    expect(preview.plan.actions.find((a) => a.id === 'esc-1')?.kind).toBe('noop');
  });

  it('round-trips pinning ESC 0 from 2.22 down to 2.20 through Overview state and unpinning back to 2.22', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const created = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899abcd',
      name: 'Pin Round-Trip Heli',
      hardwareTarget: 'STM32F405',
    });
    await registry.recordAircraftDetection(created.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
      { device: 'rx', version: '4.2.0-RC1', source: 'msp' },
      { device: 'esc-0', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
      { device: 'esc-1', version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    await registry.applyAircraftTemplate(created.id, manifest.baseline('rf-2.3.1'));

    // Pin ESC 0 (currently 2.22) to 2.20.
    await registry.pinAircraftDevice(created.id, 'esc-0', '2.20');
    const pinnedAircraft = registry.getAircraft(created.id);
    const pinnedJob = planAircraftView({ aircraft: pinnedAircraft, manifest, registry });
    const pinnedChanges = actionableChanges(pinnedJob.plan);
    const esc0Action = pinnedJob.plan.actions.find((a) => a.id === 'esc-0');
    const esc0Target = activeTargetVersion(pinnedAircraft.intents, 'esc-0', '2.22');
    const esc0Row = deviceRowPresentation({
      installed: '2.22',
      target: esc0Target,
      ...(esc0Action !== undefined ? { action: esc0Action } : {}),
      live: true,
    });

    expect(isDevicePinned(pinnedAircraft, 'esc-0')).toBe(true);
    expect(esc0Action).toMatchObject({ kind: 'flash', current: '2.22', target: '2.20' });
    expect(esc0Row).toEqual({
      status: { kind: 'needs-update', label: 'Needs update', tone: 'warn' },
      displayInstalled: '2.22',
      displayTarget: '2.20',
    });
    expect(
      commitButtonState(
        pinnedChanges,
        pinnedAircraft.appliedTemplate?.templateId,
        pinnedAircraft.appliedTemplate?.templateId,
      ),
    ).toEqual({ kind: 'apply', label: 'Apply (1)' });

    // After flashing ESC 0 to 2.20, it becomes noop / Up to date while staying pinned.
    await registry.recordAircraftDetection(created.id, [
      { device: 'esc-0', version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
    ]);
    const flashedAircraft = registry.getAircraft(created.id);
    const flashedJob = planAircraftView({ aircraft: flashedAircraft, manifest, registry });
    const flashedAction = flashedJob.plan.actions.find((a) => a.id === 'esc-0');
    expect(isDevicePinned(flashedAircraft, 'esc-0')).toBe(true);
    expect(flashedAction?.kind).toBe('noop');
    expect(
      commitButtonState(
        actionableChanges(flashedJob.plan),
        flashedAircraft.appliedTemplate?.templateId,
        flashedAircraft.appliedTemplate?.templateId,
      ),
    ).toEqual({ kind: 'up-to-date', label: 'Up to date' });

    // Unpinning ESC 0 restores the template desire (2.22) and plans Update (1).
    await registry.pinAircraftDevice(created.id, 'esc-0', undefined);
    const unpinnedAircraft = registry.getAircraft(created.id);
    const unpinnedJob = planAircraftView({ aircraft: unpinnedAircraft, manifest, registry });
    const unpinnedChanges = actionableChanges(unpinnedJob.plan);
    expect(isDevicePinned(unpinnedAircraft, 'esc-0')).toBe(false);
    expect(unpinnedChanges.map((a) => [a.id, a.current, a.target])).toEqual([
      ['esc-0', '2.20', '2.22'],
    ]);
    expect(
      commitButtonState(
        unpinnedChanges,
        unpinnedAircraft.appliedTemplate?.templateId,
        unpinnedAircraft.appliedTemplate?.templateId,
      ),
    ).toEqual({ kind: 'update', label: 'Update (1)' });
  });

  it('returns noop for a LibraryIntent after Registry.journal records the matching firmware write, and flash again on observed drift', async () => {
    const sha256 = '89e6476a0123456789abcdef0123456789abcdef0123456789abcdef01234567';
    let tick = 0;
    const times = [
      '2026-12-21T00:00:00.000Z',
      '2026-12-21T00:00:01.000Z',
      '2026-12-21T00:00:02.000Z',
      '2026-12-21T00:00:03.000Z',
      '2026-12-21T00:00:04.000Z',
      '2026-12-21T00:00:05.000Z',
      '2026-12-21T00:00:06.000Z',
    ];
    const registry = await Registry.open(new MemoryRegistryStore(), {
      manifest,
      now: () => new Date(times[Math.min(tick++, times.length - 1)]!),
    });
    const created = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899eeff',
      name: 'Library Heli',
      hardwareTarget: 'STM32F405',
    });
    const { entry } = await registry.addLibraryEntry({
      deviceClass: { component: 'rotorflight', targetKey: 'STM32F405' },
      sha256,
      bytes: 526226,
      label: 'rotorflight_4.6.0_STM32F405.hex',
      version: '4.6.0',
      provenance: { kind: 'operator-file', fileName: 'rotorflight_4.6.0_STM32F405.hex' },
    });
    await registry.recordAircraftDetection(created.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
    ]);
    await registry.pinAircraftDeviceToLibrary(created.id, 'fc', entry);

    // Before flashing: journal has no matching firmware write → plans flash.
    const before = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
      registry,
    });
    expect(before.plan.actions.find((a) => a.id === 'fc')?.kind).toBe('flash');
    expect(actionableChanges(before.plan)).toHaveLength(1);

    // After flashing: journal records matching firmware-image write with reported version.
    await registry.appendJournal(created.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'write',
      provenance: 'heliup flashed the library build over DFU',
      fingerprint: firmwareImageFingerprint({ sha256, bytes: 526226 }),
      content: { kind: 'artifact', sha256 },
      version: '4.6.0',
    });
    // Subsequent detection reading the same version must NOT create observed drift.
    await registry.recordAircraftDetection(created.id, [
      { device: 'fc', version: '4.6.0', source: 'msp' },
    ]);

    const after = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
      registry,
    });
    expect(after.plan.actions.find((a) => a.id === 'fc')?.kind).toBe('noop');
    expect(actionableChanges(after.plan)).toEqual([]);

    // External drift recorded as `observed` invalidates the verified write → plans flash again.
    await registry.appendJournal(created.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'observed',
      provenance: 'a re-detect read 4.5.1 outside heliup',
      fingerprint: firmwareImageFingerprint({ sha256: '1'.repeat(64), bytes: 500000 }),
      content: { kind: 'none' },
      version: '4.5.1',
    });

    const drifted = planAircraftView({
      aircraft: registry.getAircraft(created.id),
      manifest,
      registry,
    });
    expect(drifted.plan.actions.find((a) => a.id === 'fc')?.kind).toBe('flash');
    expect(actionableChanges(drifted.plan)).toHaveLength(1);
  });
});

function makeAction(overrides: Partial<PlanAction> = {}): PlanAction {
  return {
    id: 'esc-1',
    device: 'esc',
    component: 'am32',
    kind: 'flash',
    requiresBackup: true,
    dependsOn: [],
    reason: 'test',
    ...overrides,
  };
}

describe('commitButtonState', () => {
  it('returns Update (N) when all changes are upgrades or installs', () => {
    expect(
      commitButtonState(
        [makeAction({ current: '2.20', target: '2.22' })],
        'rf-2.3.1',
        'rf-2.2-stable',
      ),
    ).toEqual({ kind: 'update', label: 'Update (1)' });

    expect(
      commitButtonState(
        [
          makeAction({ id: 'fc', device: 'fc', component: 'rotorflight', current: undefined, target: '4.6.0' }),
          makeAction({ current: '2.20', target: '2.22' }),
        ],
        'rf-2.3.1',
        'rf-2.2-stable',
      ),
    ).toEqual({ kind: 'update', label: 'Update (2)' });
  });

  it('returns Apply (N) for downgrades or mixed upgrade/downgrade plans', () => {
    expect(
      commitButtonState(
        [makeAction({ current: '2.22', target: '2.20' })],
        'rf-2.2-stable',
        'rf-2.3.1',
      ),
    ).toEqual({ kind: 'apply', label: 'Apply (1)' });

    expect(
      commitButtonState(
        [
          makeAction({ id: 'fc', device: 'fc', component: 'rotorflight', current: '4.5.1', target: '4.6.0' }),
          makeAction({ current: '2.22', target: '2.20' }),
        ],
        'rf-2.3.1',
        'rf-2.2-stable',
      ),
    ).toEqual({ kind: 'apply', label: 'Apply (2)' });
  });

  it('returns Up to date when hardware matches the active saved release', () => {
    expect(commitButtonState([], 'rf-2.3.1', 'rf-2.3.1')).toEqual({
      kind: 'up-to-date',
      label: 'Up to date',
    });
    expect(commitButtonState([], undefined, undefined)).toEqual({
      kind: 'up-to-date',
      label: 'Up to date',
    });
  });
});

describe('historyItemsFor and snapshotIncludesEscs', () => {
  it('merges settings snapshots and firmware write/restore events newest-first and requires stored bytes for ESC inclusion', async () => {
    let tick = 0;
    const times = [
      '2026-12-10T10:00:00.000Z', // upsert
      '2026-12-10T10:01:00.000Z', // snap-old FC snapshot
      '2026-12-10T10:01:30.000Z', // esc-0 settings capture WITH bytes near snap-old
      '2026-12-10T10:01:40.000Z', // esc-1 settings capture WITHOUT bytes (legacy fingerprint-only)
      '2026-12-11T12:00:00.000Z', // firmware write event
      '2026-12-12T08:00:00.000Z', // snap-new FC-only snapshot
      '2026-12-12T08:00:20.000Z', // esc-0 legacy fingerprint-only capture near snap-new
      '2026-12-12T09:00:00.000Z', // firmware restore event
      '2026-12-12T09:30:00.000Z', // firmware observed event (must be excluded)
    ];
    const registry = await Registry.open(new MemoryRegistryStore(), {
      manifest,
      now: () => new Date(times[Math.min(tick++, times.length - 1)]!),
    });
    const ac = await registry.upsertAircraft({
      stm32Uid: 'aabbccddeeff001122334455',
      name: 'Hist Heli',
    });

    const snapOld = makeSnapshot({
      id: 'snap-old',
      takenAt: '2026-12-10T10:01:00.000Z',
    });
    await registry.addSnapshot(ac.id, snapOld);

    const esc0Bytes = await registry.appendJournal(ac.id, {
      device: 'esc-0',
      facet: 'settings',
      cause: 'capture',
      provenance: 'read off ESC EEPROM',
      fingerprint: await fingerprintEscSettings(new Uint8Array(1024)),
      content: { kind: 'bytes', sha256: 'a'.repeat(64), bytes: 1024 },
      version: '2.20',
    });

    await registry.appendJournal(ac.id, {
      device: 'esc-1',
      facet: 'settings',
      cause: 'capture',
      provenance: 'legacy fingerprint-only capture',
      fingerprint: await fingerprintEscSettings(new Uint8Array(128)),
      content: { kind: 'none' },
      version: '2.20',
    });

    const fwWrite = await registry.appendJournal(ac.id, {
      device: 'esc-1',
      facet: 'firmware',
      cause: 'write',
      provenance: 'flashed over 4-way',
      fingerprint: firmwareImageFingerprint({ sha256: 'b'.repeat(64), bytes: 1024 }),
      content: { kind: 'none' },
      version: '2.22',
    });

    const snapNew = makeSnapshot({
      id: 'snap-new',
      takenAt: '2026-12-12T08:00:00.000Z',
    });
    await registry.addSnapshot(ac.id, snapNew);

    await registry.appendJournal(ac.id, {
      device: 'esc-0',
      facet: 'settings',
      cause: 'capture',
      provenance: 'legacy fingerprint-only capture',
      fingerprint: await fingerprintEscSettings(new Uint8Array(128)),
      content: { kind: 'none' },
      version: '2.22',
    });

    const fwRestore = await registry.appendJournal(ac.id, {
      device: 'esc-1',
      facet: 'firmware',
      cause: 'restore',
      provenance: 'restored from backup',
      fingerprint: firmwareImageFingerprint({ sha256: 'c'.repeat(64), bytes: 1024 }),
      content: { kind: 'none' },
      version: '2.20',
    });

    await registry.appendJournal(ac.id, {
      device: 'esc-0',
      facet: 'firmware',
      cause: 'observed',
      provenance: 'seen on scan',
      fingerprint: firmwareImageFingerprint({ sha256: 'd'.repeat(64), bytes: 1024 }),
      content: { kind: 'none' },
      version: '2.22',
    });

    const current = registry.getAircraft(ac.id);
    const items = historyItemsFor(current, registry);

    expect(items.map((item) => item.kind)).toEqual([
      'firmware',
      'snapshot',
      'firmware',
      'snapshot',
    ]);
    expect(items.map((item) => item.at)).toEqual([
      fwRestore.when,
      snapNew.takenAt,
      fwWrite.when,
      snapOld.takenAt,
    ]);

    expect(snapshotEscSettingEntries(current, snapOld, registry)).toEqual([esc0Bytes]);
    expect(snapshotIncludesEscs(current, snapOld, registry)).toBe(true);
    // Legacy fingerprint-only entry must honestly report FC only.
    expect(snapshotEscSettingEntries(current, snapNew, registry)).toEqual([]);
    expect(snapshotIncludesEscs(current, snapNew, registry)).toBe(false);
    // Note text alone must never claim ESCs are included without stored bytes.
    expect(
      snapshotIncludesEscs(current, makeSnapshot({ note: 'Captured FC + ESC settings' }), undefined),
    ).toBe(false);
  });

  it('deduplicates to the closest capture per esc-N within 120s and sorts by ESC index', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '11223344556677889900aabb',
      name: 'Dedup Heli',
    });
    const fp = await fingerprintEscSettings(new Uint8Array(1024));
    const snap = makeSnapshot({ id: 'snap-dedup', takenAt: '2026-12-10T10:00:00.000Z' });

    await registry.appendJournal(ac.id, {
      device: 'esc-1',
      facet: 'settings',
      cause: 'capture',
      provenance: 'farther esc-1',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '1'.repeat(64), bytes: 1024 },
      when: '2026-12-10T10:01:30.000Z',
    });
    const esc1Closest = await registry.appendJournal(ac.id, {
      device: 'esc-1',
      facet: 'settings',
      cause: 'capture',
      provenance: 'closest esc-1',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '2'.repeat(64), bytes: 1024 },
      when: '2026-12-10T10:00:15.000Z',
    });
    const esc0Closest = await registry.appendJournal(ac.id, {
      device: 'esc-0',
      facet: 'settings',
      cause: 'capture',
      provenance: 'esc-0',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '3'.repeat(64), bytes: 1024 },
      when: '2026-12-10T09:59:50.000Z',
    });
    // Out of window (>120s)
    await registry.appendJournal(ac.id, {
      device: 'esc-2',
      facet: 'settings',
      cause: 'capture',
      provenance: 'too old',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '4'.repeat(64), bytes: 1024 },
      when: '2026-12-10T09:57:59.000Z',
    });
    // Wrong cause (restore)
    await registry.appendJournal(ac.id, {
      device: 'esc-3',
      facet: 'settings',
      cause: 'restore',
      provenance: 'restore not capture',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '5'.repeat(64), bytes: 1024 },
      when: '2026-12-10T10:00:05.000Z',
    });
    // Collective esc (not esc-N)
    await registry.appendJournal(ac.id, {
      device: 'esc',
      facet: 'settings',
      cause: 'capture',
      provenance: 'collective',
      fingerprint: fp,
      content: { kind: 'bytes', sha256: '6'.repeat(64), bytes: 1024 },
      when: '2026-12-10T10:00:01.000Z',
    });

    const current = registry.getAircraft(ac.id);
    const matched = snapshotEscSettingEntries(current, snap, registry);
    expect(matched).toEqual([esc0Closest, esc1Closest]);
    expect(snapshotIncludesEscs(current, snap, registry)).toBe(true);
  });
});

describe('facetLabel, firmwareFamilyLabel, and releaseLabel', () => {
  it('maps every canonical JournalFacet to its display label', () => {
    expect(facetLabel('firmware')).toBe('Firmware');
    expect(facetLabel('settings')).toBe('Settings');
    expect(facetLabel('packages')).toBe('Packages');
    expect(facetLabel('user-data')).toBe('User Data');
  });

  it('maps devices to canonical firmware family labels', () => {
    expect(firmwareFamilyLabel('fc')).toBe('Rotorflight');
    expect(firmwareFamilyLabel('esc')).toBe('AM32');
    expect(firmwareFamilyLabel('esc-0')).toBe('AM32');
    expect(firmwareFamilyLabel('rx')).toBe('ExpressLRS');
    expect(firmwareFamilyLabel('rf')).toBe('ExpressLRS');
    expect(firmwareFamilyLabel('fw')).toBe('EdgeTX');
    expect(firmwareFamilyLabel('sd')).toBe('Rotorflight Lua');
  });

  it('uses Rotorflight instead of ambiguous RF abbreviation in releaseLabel', () => {
    const label = releaseLabel(manifest.baseline('rf-2.3.1'));
    expect(label).toContain('Rotorflight ');
    expect(label).toContain('AM32 ');
    expect(label).not.toMatch(/\bRF\b/);
    expect(releaseLabel(manifest.baseline('rf-2.3.1'), 'aircraft')).toBe(
      'Rotorflight 4.6.0 · AM32 2.22 (RC)',
    );
  });

  it('scopes releaseLabel for radio-sd to Rotorflight Lua and radio-rf to ExpressLRS without cross-leakage', () => {
    const candidate = manifest.baseline('rf-2.3.1');
    const sdLabel = releaseLabel(candidate, 'radio-sd');
    expect(sdLabel).toBe('Rotorflight Lua 2.3.0.1 (RC)');
    expect(sdLabel).not.toContain('ExpressLRS');
    expect(sdLabel).not.toContain('AM32');
    expect(sdLabel).not.toMatch(/\bRF\b/);

    const rfLabel = releaseLabel(candidate, 'radio-rf');
    expect(rfLabel).toBe('EdgeTX 3.0.0-rc1 · ExpressLRS 4.2.0-RC1 (RC)');
    expect(rfLabel).not.toContain('Lua');
    expect(rfLabel).not.toContain('AM32');

    const recommended = manifest.baseline('rf-2.3');
    expect(releaseLabel(recommended, 'radio-sd')).toBe('Rotorflight Lua 2.3.0.1 (Latest)');
    expect(releaseLabel(recommended, 'radio-rf')).toBe('EdgeTX 2.12.6 · ExpressLRS 4.1.0 (Latest)');

    const current = manifest.baseline('rf-2.2-stable');
    expect(releaseLabel(current, 'radio-sd')).toBe('Rotorflight Lua 2.3.0 (Current)');
    expect(releaseLabel(current, 'radio-rf')).toBe('ExpressLRS 4.1.0 (Current)');
  });
});

describe('rowStatus and version comparison', () => {
  it('shows Needs update (warn) whenever installed exact version differs from exact target', () => {
    expect(rowStatus('4.2.0-RC1', '4.1.0')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('2.3.0.1', '2.3.0')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('2.22', '2.20')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('4.1.0-RC1', '4.1.0')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('3.5.0', '4.1.0')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('2.3.0', '2.3.0.1')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('4.1.0', '4.1.0')).toEqual({ kind: 'up-to-date', label: 'Up to date', tone: 'ok' });
  });

  it('evaluates range targets like >=2.10 with era semantics', () => {
    expect(rowStatus('2.10.5', '>=2.10')).toEqual({ kind: 'up-to-date', label: 'Up to date', tone: 'ok' });
    expect(rowStatus('2.11.0', '>=2.10')).toEqual({ kind: 'up-to-date', label: 'Up to date', tone: 'ok' });
    expect(rowStatus('2.10.0-RC1', '>=2.10')).toEqual({ kind: 'up-to-date', label: 'Up to date', tone: 'ok' });
    expect(rowStatus('2.9.9', '>=2.10')).toEqual({ kind: 'needs-update', label: 'Needs update', tone: 'warn' });
    expect(rowStatus('garbage', '>=2.10')).toEqual({ kind: 'unknown', label: 'Unknown version', tone: 'idle' });
  });

  it('marks version mismatch as Needs update both live and offline (muted idle)', () => {
    expect(
      deviceRowPresentation({ installed: '4.2.0-RC1', target: '4.1.0', live: true }),
    ).toEqual({
      status: { kind: 'needs-update', label: 'Needs update', tone: 'warn' },
      displayInstalled: '4.2.0-RC1',
      displayTarget: '4.1.0',
    });
    expect(
      deviceRowPresentation({ installed: '4.2.0-RC1', target: '4.1.0', live: false }),
    ).toEqual({
      status: { kind: 'needs-update', label: 'Needs update', tone: 'idle' },
      displayInstalled: '4.2.0-RC1',
      displayTarget: '4.1.0',
    });
    expect(
      deviceRowPresentation({
        installed: '2.22',
        target: '2.20',
        action: makeAction({ current: '2.22', target: '2.20' }),
        live: true,
      }),
    ).toEqual({
      status: { kind: 'needs-update', label: 'Needs update', tone: 'warn' },
      displayInstalled: '2.22',
      displayTarget: '2.20',
    });
  });
});

describe('activityLabel', () => {
  it('returns a non-empty ellipsis-terminated facet-qualified label for every ActivityPhase', () => {
    const phases = Object.values(ActivityPhase);
    expect(phases).toHaveLength(19);
    expect(new Set(phases).size).toBe(phases.length);
    for (const phase of phases) {
      const label = activityLabel(phase);
      expect(label.length).toBeGreaterThan(1);
      expect(label.endsWith('…')).toBe(true);
    }
    expect(activityLabel(ActivityPhase.WritingFirmware)).toBe('Writing firmware…');
    expect(activityLabel(ActivityPhase.RestoringSettings)).toBe('Restoring settings…');
    expect(activityLabel(ActivityPhase.RestoringArming)).toBe('Restoring arming…');
    expect(activityLabel(ActivityPhase.BackingUpSettings)).toBe('Backing up settings…');
    expect(activityLabel(ActivityPhase.BackingUpUserData)).toBe('Backing up user data…');
    expect(activityLabel(ActivityPhase.SyncingPackages)).toBe('Syncing Lua scripts…');
    expect(activityLabel(ActivityPhase.PreparingUpdate)).toBe('Preparing update…');
    expect(activityLabel(ActivityPhase.PreparingSettings)).toBe('Preparing settings…');
    expect(activityLabel(ActivityPhase.ReadingSettings)).toBe('Reading settings…');
    expect(activityLabel(ActivityPhase.RecordingSettings)).toBe('Recording settings…');
    expect(activityLabel(ActivityPhase.Refreshing)).toBe('Refreshing…');
    expect(activityLabel(ActivityPhase.Scanning)).toBe('Scanning…');
    expect(activityLabel(ActivityPhase.Reconnecting)).toBe('Reconnecting…');
    expect(activityLabel(ActivityPhase.FlashingFirmware)).toBe('Flashing firmware…');
    expect(activityLabel(ActivityPhase.ErasingFirmware)).toBe('Erasing firmware…');
    expect(activityLabel(ActivityPhase.VerifyingFirmware)).toBe('Verifying firmware…');
    expect(activityLabel(ActivityPhase.FinishingFirmware)).toBe('Finishing firmware…');
    expect(activityLabel(ActivityPhase.RestoringFirmware)).toBe('Restoring firmware…');
    expect(activityLabel(ActivityPhase.Updating)).toBe('Updating…');
  });
});

describe('activityFromProgress', () => {
  it('maps structured ESC writing and restoring events with typed phases and percent', () => {
    expect(
      activityFromProgress({
        fraction: 0.424,
        phase: 'writing',
        facet: 'firmware',
        deviceId: 'esc-1',
      }),
    ).toEqual({
      deviceId: 'esc-1',
      phase: ActivityPhase.WritingFirmware,
      percent: 42,
    });
    expect(
      activityFromProgress({
        fraction: 0.8,
        phase: 'restoring',
        facet: 'firmware',
        deviceId: 'esc-0',
      }),
    ).toEqual({
      deviceId: 'esc-0',
      phase: ActivityPhase.RestoringFirmware,
      percent: 80,
    });
  });

  it('maps verifying and finishing events as indeterminate without percent', () => {
    expect(
      activityFromProgress({
        fraction: 1,
        phase: 'verifying',
        facet: 'firmware',
        deviceId: 'esc-1',
      }),
    ).toEqual({
      deviceId: 'esc-1',
      phase: ActivityPhase.VerifyingFirmware,
    });
    expect(
      activityFromProgress({
        fraction: 1,
        phase: 'finishing',
        facet: 'firmware',
        deviceId: 'esc-0',
      }),
    ).toEqual({
      deviceId: 'esc-0',
      phase: ActivityPhase.FinishingFirmware,
    });
  });

  it('maps FC firmware and settings events with typed phases', () => {
    expect(
      activityFromProgress({ fraction: 0.35, phase: 'writing', facet: 'firmware', deviceId: 'fc' }),
    ).toEqual({
      deviceId: 'fc',
      phase: ActivityPhase.WritingFirmware,
      percent: 35,
    });
    expect(
      activityFromProgress({ fraction: 0.5, phase: 'erasing', facet: 'firmware', deviceId: 'fc' }),
    ).toEqual({
      deviceId: 'fc',
      phase: ActivityPhase.ErasingFirmware,
      percent: 50,
    });
    expect(
      activityFromProgress({
        fraction: 0.75,
        phase: 'flashing',
        facet: 'firmware',
        deviceId: 'fc',
      }),
    ).toEqual({
      deviceId: 'fc',
      phase: ActivityPhase.FlashingFirmware,
      percent: 75,
    });
    expect(
      activityFromProgress({
        fraction: 0.6,
        phase: 'restoring',
        facet: 'settings',
        deviceId: 'fc',
      }),
    ).toEqual({
      deviceId: 'fc',
      phase: ActivityPhase.RestoringSettings,
      percent: 60,
    });
    expect(
      activityFromProgress({
        fraction: 0.25,
        phase: 'backing-up',
        facet: 'settings',
        deviceId: 'fc',
      }),
    ).toEqual({
      deviceId: 'fc',
      phase: ActivityPhase.BackingUpSettings,
      percent: 25,
    });
  });

  it('maps generic updating events without a deviceId', () => {
    expect(activityFromProgress({ fraction: 0.6, phase: 'updating', facet: 'firmware' })).toEqual({
      phase: ActivityPhase.Updating,
      percent: 60,
    });
    expect(activityFromProgress({ fraction: 1, phase: 'verifying', facet: 'firmware' })).toEqual({
      phase: ActivityPhase.VerifyingFirmware,
    });
  });
});

describe('computeAircraftLiveDevices', () => {
  it('returns empty when disconnected', () => {
    expect(computeAircraftLiveDevices(undefined, false, undefined, 'scanned').size).toBe(0);
  });
});

describe('activityMatchesRow', () => {
  it('matches esc-1 to both esc-1 and collective esc rows, but not esc-0 or other targets', () => {
    const activity = {
      targetId: 'ac-1',
      deviceId: 'esc-1' as const,
      phase: ActivityPhase.WritingFirmware,
      percent: 50,
    };
    expect(activityMatchesRow(activity, 'ac-1', 'esc-1')).toBe(true);
    expect(activityMatchesRow(activity, 'ac-1', 'esc')).toBe(true);
    expect(activityMatchesRow(activity, 'ac-1', 'esc-0')).toBe(false);
    expect(activityMatchesRow(activity, 'ac-1', 'fc')).toBe(false);
    expect(activityMatchesRow(activity, 'ac-2', 'esc-1')).toBe(false);
    expect(activityMatchesRow(undefined, 'ac-1', 'esc-1')).toBe(false);
  });

  it('matches collective esc activity to per-ESC rows during scans', () => {
    const activity = {
      targetId: 'ac-1',
      deviceId: 'esc' as const,
      phase: ActivityPhase.Scanning,
    };
    expect(activityMatchesRow(activity, 'ac-1', 'esc')).toBe(true);
    expect(activityMatchesRow(activity, 'ac-1', 'esc-0')).toBe(true);
    expect(activityMatchesRow(activity, 'ac-1', 'esc-1')).toBe(true);
    expect(activityMatchesRow(activity, 'ac-1', 'rx')).toBe(false);
  });
});

describe('manifestVersionsForComponent', () => {
  it('returns distinct versions newest first across baselines and releases', () => {
    const rfVersions = manifestVersionsForComponent(manifest, 'rotorflight');
    expect(rfVersions).toEqual(['4.6.0', '4.5.1']);
    expect(new Set(rfVersions).size).toBe(rfVersions.length);

    const am32Versions = manifestVersionsForComponent(manifest, 'am32');
    expect(am32Versions).toEqual(['2.22', '2.21', '2.20', '2.19']);
    expect(new Set(am32Versions).size).toBe(am32Versions.length);

    expect(manifestVersionsForComponent(manifest, 'elrs')).toEqual([
      '4.2.0-RC1',
      '4.1.0',
      '4.0.1',
      '3.6.4',
    ]);
    expect(manifestVersionsForComponent(manifest, 'lua-suite')).toEqual([
      '2.3.0.1',
      '2.3.0',
      '2.2.1',
    ]);
    expect(manifestVersionsForComponent(manifest, 'edgetx')).toEqual([
      '3.0.0-rc1',
      '2.12.6',
      '2.12.2',
      '2.11.9',
    ]);
  });
});

describe('isDevicePinned', () => {
  it('detects pinned and library intents, including collective esc fallback', () => {
    const unpinned = makeAircraft({
      intents: {
        fc: {
          kind: 'desired',
          version: '4.6.0',
          templateId: 'rf-2.3.1',
          appliedAt: '2026-12-20T00:00:00.000Z',
        },
      },
    });
    expect(isDevicePinned(unpinned, 'fc')).toBe(false);
    expect(isDevicePinned(unpinned, 'esc-0')).toBe(false);

    const pinned = makeAircraft({
      intents: {
        'esc-1': {
          kind: 'pinned',
          version: '2.20',
          pinnedAt: '2026-12-20T00:00:00.000Z',
        },
        fc: {
          kind: 'library',
          sha256: 'a'.repeat(64),
          version: '4.6.0',
          label: 'custom.hex',
          pinnedAt: '2026-12-20T00:00:00.000Z',
        },
      },
    });
    expect(isDevicePinned(pinned, 'fc')).toBe(true);
    expect(isDevicePinned(pinned, 'esc-0')).toBe(false);
    expect(isDevicePinned(pinned, 'esc-1')).toBe(true);

    const collectivePinned = makeAircraft({
      intents: {
        esc: {
          kind: 'pinned',
          version: '2.20',
          pinnedAt: '2026-12-20T00:00:00.000Z',
        },
      },
    });
    expect(isDevicePinned(collectivePinned, 'esc')).toBe(true);
    expect(isDevicePinned(collectivePinned, 'esc-0')).toBe(true);
    expect(isDevicePinned(collectivePinned, 'esc-1')).toBe(true);
  });
});

describe('findManifestVersionBySha256 and library target display', () => {
  it('matches an official manifest artifact SHA-256 to its manifest version across baselines and releases', () => {
    const am32_222 = manifest.tryBaseline('rf-2.3.1')?.artifactFor('am32', 'GOOSKY_3S_F421');
    const am32_221 = manifest.artifactForVersion('am32', '2.21', 'GOOSKY_3S_F421');
    const rf_451 = manifest.artifactForVersion('rotorflight', '4.5.1', 'STM32F405');
    expect(am32_222).toBeDefined();
    expect(am32_221).toBeDefined();
    expect(rf_451).toBeDefined();
    expect(findManifestVersionBySha256(manifest, 'am32', am32_222!.sha256)).toBe('2.22');
    expect(findManifestVersionBySha256(manifest, 'am32', am32_221!.sha256)).toBe('2.21');
    expect(findManifestVersionBySha256(manifest, 'rotorflight', rf_451!.sha256)).toBe('4.5.1');
    expect(findManifestVersionBySha256(manifest, 'am32', '0'.repeat(64))).toBeUndefined();
  });

  it('displays unmanifested library intents by label + short sha256 without guessing a version', () => {
    const target = activeTargetVersion(
      {
        'esc-0': {
          kind: 'library',
          sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
          label: 'AM32_custom.hex',
          version: 'AM32_custom.hex',
          pinnedAt: '2026-12-21T00:00:00.000Z',
        },
      },
      'esc-0',
      '2.22',
    );
    expect(target).toBe('AM32_custom.hex (abcdef)');
  });
});

describe('installedFirmwareSha256Map across intent journal entries', () => {
  it('keeps a flashed library build noop even after template/pin journal entries are appended', async () => {
    const reg = await Registry.open(new MemoryRegistryStore());
    const ac = await reg.upsertAircraft({
      name: 'Goosky S2',
      stm32Uid: 'deadbeef',
      hardwareTarget: 'STM32F405',
    });
    await reg.recordAircraftDetection(ac.id, [{ device: 'fc', version: '4.6.0', source: 'msp' }]);
    const sha = '89e6476a00000000000000000000000000000000000000000000000000000000';
    await reg.addLibraryEntry({
      deviceClass: { component: 'rotorflight', targetKey: 'STM32F405' },
      sha256: sha,
      bytes: 1024,
      label: 'rotorflight_4.6.0_STM32F405.hex',
      provenance: { kind: 'operator-file', fileName: 'rotorflight_4.6.0_STM32F405.hex' },
    });
    await reg.pinAircraftDeviceToLibrary(ac.id, 'fc', {
      sha256: sha,
      label: 'rotorflight_4.6.0_STM32F405.hex',
    });
    await reg.appendJournal(ac.id, {
      device: 'fc',
      facet: 'firmware',
      cause: 'write',
      provenance: 'heliup wrote this verified artifact over DFU',
      fingerprint: firmwareImageFingerprint({ sha256: sha, bytes: 1024 }),
      content: { kind: 'artifact', sha256: sha },
      version: '4.6.0',
    });
    // Now apply a template — this appends a `cause: 'template'` entry on `fc` (`facet: 'firmware'`).
    const candidate = manifest.tryBaseline('rf-2.3.1');
    expect(candidate).toBeDefined();
    const afterTemplate = await reg.applyAircraftTemplate(ac.id, candidate!);

    const job = planAircraftView({
      aircraft: afterTemplate,
      manifest,
      registry: reg,
    });
    const fcAction = job.plan.actions.find((a) => a.id === 'fc');
    expect(fcAction?.kind).toBe('noop');
  });
});

describe('diffSettingsDumps, diffEscSettingsPages, and combineSettingsDiff', () => {
  it('shows added and removed semantic CLI lines while ignoring comments and wrapper directives', () => {
    const current = [
      '# version',
      '# Rotorflight / STM32F405',
      'batch start',
      'defaults nosave',
      '',
      'feature -AIRMODE',
      'set gyro_lpf1_static_hz = 250',
      'set deadband = 2',
      'save',
    ].join('\n');
    const target = [
      '# older backup',
      'batch start',
      'feature -AIRMODE',
      'set gyro_lpf1_static_hz = 200',
      'set yaw_deadband = 1',
      'save',
    ].join('\n');

    const diff = diffSettingsDumps(current, target);
    expect(diff.changedCount).toBe(4);
    expect(diff.heading).toBe('Changes vs. current settings (4)');
    expect(diff.lines).toEqual([
      { kind: 'remove', text: 'set gyro_lpf1_static_hz = 250' },
      { kind: 'remove', text: 'set deadband = 2' },
      { kind: 'add', text: 'set gyro_lpf1_static_hz = 200' },
      { kind: 'add', text: 'set yaw_deadband = 1' },
    ]);
  });

  it('reports no differences when dumps match modulo comments, blank lines, and directives', () => {
    const current = '# backup A\nbatch start\n\nset p_roll = 40\nsave';
    const target = '# backup B\ndefaults nosave\nset p_roll = 40\nbatch end\nsave\n';

    const diff = diffSettingsDumps(current, target);
    expect(diff.changedCount).toBe(0);
    expect(diff.lines).toEqual([
      { kind: 'context', text: 'No differences from current settings.' },
    ]);
  });

  it('previews target settings lines when no baseline dump is provided', () => {
    const target = '# only backup\nbatch start\nfeature TELEMETRY\nset d_roll = 35\nsave';
    const diff = diffSettingsDumps(undefined, target);
    expect(diff.heading).toBe('Settings to apply');
    expect(diff.changedCount).toBe(0);
    expect(diff.lines).toEqual([
      { kind: 'context', text: 'feature TELEMETRY' },
      { kind: 'context', text: 'set d_roll = 35' },
    ]);
  });

  it('diffs decoded AM32 ESC settings pages and summarizes pages without a baseline', () => {
    const makePage = (dir: number, timing: number): Uint8Array => {
      const bytes = new Uint8Array(64);
      bytes[0x01] = 3; // LAYOUT_REVISION
      bytes[0x03] = 2; // MAIN_REVISION
      bytes[0x04] = 20; // SUB_REVISION
      bytes[0x11] = dir; // DIR_REVERSED
      bytes[0x17] = timing; // ADVANCE_LEVEL
      return bytes;
    };

    const escDiff = diffEscSettingsPages(
      [{ index: 0, bytes: makePage(0, 16) }],
      [
        { index: 0, bytes: makePage(1, 22) },
        { index: 1, bytes: makePage(0, 16) },
      ],
    );

    expect(escDiff.changedCount).toBe(2);
    expect(escDiff.lines).toEqual([
      { kind: 'header', text: 'ESC 0' },
      { kind: 'remove', text: 'motor direction: normal' },
      { kind: 'add', text: 'motor direction: reversed' },
      { kind: 'remove', text: 'timing advance: 5.63°' },
      { kind: 'add', text: 'timing advance: 11.25°' },
      { kind: 'header', text: 'ESC 1' },
      { kind: 'context', text: expect.stringMatching(/^Restore AM32 settings \(\d+ fields\)$/) },
    ]);

    const fcDiff = diffSettingsDumps('set a = 1', 'set a = 2');
    const combined = combineSettingsDiff(fcDiff, escDiff, true);
    expect(combined.changedCount).toBe(4);
    expect(combined.heading).toBe('Changes vs. current settings (4)');
    expect(combined.lines[0]).toEqual({ kind: 'header', text: 'Flight Controller' });
    expect(combined.lines.some((l) => l.kind === 'header' && l.text === 'ESC 0')).toBe(true);
  });

  it('counts one modified ESC setting as changedCount 1 rather than 2', () => {
    const makePage = (dir: number): Uint8Array => {
      const bytes = new Uint8Array(64);
      bytes[0x01] = 3; // LAYOUT_REVISION
      bytes[0x03] = 2; // MAIN_REVISION
      bytes[0x04] = 20; // SUB_REVISION
      bytes[0x11] = dir; // DIR_REVERSED
      return bytes;
    };
    const escDiff = diffEscSettingsPages(
      [{ index: 0, bytes: makePage(0) }],
      [{ index: 0, bytes: makePage(1) }],
    );
    expect(escDiff.changedCount).toBe(1);
    expect(escDiff.lines).toEqual([
      { kind: 'header', text: 'ESC 0' },
      { kind: 'remove', text: 'motor direction: normal' },
      { kind: 'add', text: 'motor direction: reversed' },
    ]);
  });

  it('reports no differences when both FC dump and ESC pages match the baseline', () => {
    const page = new Uint8Array(64);
    page[0x01] = 3;
    page[0x03] = 2;
    page[0x04] = 20;
    const fcDiff = diffSettingsDumps('set a = 1', 'set a = 1');
    const escDiff = diffEscSettingsPages([{ index: 0, bytes: page }], [{ index: 0, bytes: page }]);
    const combined = combineSettingsDiff(fcDiff, escDiff, true);
    expect(combined.changedCount).toBe(0);
    expect(combined.lines).toEqual([
      { kind: 'context', text: 'No differences from current settings.' },
    ]);
  });

  it('formats ESC setting comparison rows with human-readable labels and units', () => {
    const makePage = (dir: number, timing: number, pwm: number): Uint8Array => {
      const bytes = new Uint8Array(64);
      bytes[0x01] = 3; // LAYOUT_REVISION
      bytes[0x03] = 2; // MAIN_REVISION
      bytes[0x04] = 20; // SUB_REVISION
      bytes[0x11] = dir; // DIR_REVERSED
      bytes[0x17] = timing; // ADVANCE_LEVEL
      bytes[0x18] = pwm; // PWM_FREQUENCY
      return bytes;
    };
    const rows = escSettingComparisonRows(
      { index: 0, bytes: makePage(0, 16, 24) },
      { index: 0, bytes: makePage(1, 22, 48) },
      true,
    );
    expect(rows).toEqual([
      { key: 'DIR_REVERSED', label: 'motor direction', before: 'normal', after: 'reversed', changed: true },
      { key: 'ADVANCE_LEVEL', label: 'timing advance', before: '5.63°', after: '11.25°', changed: true },
      { key: 'PWM_FREQUENCY', label: 'PWM', before: '24 kHz', after: '48 kHz', changed: true },
    ]);
  });
});

describe('groupRotorflightLines', () => {
  it('groups Rotorflight CLI lines into declarative sections in canonical order', () => {
    const groups = groupRotorflightLines([
      { kind: 'context', text: 'set gov_headspeed = 3800' },
      { kind: 'add', text: 'set p_roll = 45' },
      { kind: 'context', text: 'profile 0' },
      { kind: 'context', text: 'set collective_curve = 10' },
      { kind: 'context', text: 'mixer 1' },
      { kind: 'context', text: 'servo 1 1500 1000 2000 100' },
      { kind: 'context', text: 'aux 0 0 0 1600 2100 0 0' },
      { kind: 'context', text: 'resource MOTOR 1 C08' },
      { kind: 'context', text: 'board_name GOOSKY_F4MINI' },
      { kind: 'context', text: 'set deadband = 2' },
    ]);
    expect(groups.map((g) => g.section)).toEqual([
      'Governor',
      'PID & Rates',
      'Mixer & Servos',
      'Modes & Aux',
      'Hardware & Ports',
      'Other',
    ]);
    expect(groups[0]!.lines.map((l) => l.text)).toEqual(['set gov_headspeed = 3800']);
    expect(groups[1]!.lines.map((l) => l.text)).toEqual([
      'set p_roll = 45',
      'profile 0',
      'set collective_curve = 10',
    ]);
    expect(groups[2]!.lines.map((l) => l.text)).toEqual([
      'mixer 1',
      'servo 1 1500 1000 2000 100',
    ]);
    expect(groups[3]!.lines.map((l) => l.text)).toEqual(['aux 0 0 0 1600 2100 0 0']);
    expect(groups[4]!.lines.map((l) => l.text)).toEqual([
      'resource MOTOR 1 C08',
      'board_name GOOSKY_F4MINI',
    ]);
    expect(groups[5]!.lines.map((l) => l.text)).toEqual(['set deadband = 2']);
  });
});

describe('radioHistoryItemsFor, filterHistoryItems, and previousSnapshotFor', () => {
  it('merges radio packages and firmware entries newest-first and filters by facet', async () => {
    let tick = 0;
    const times = [
      '2026-12-10T10:00:00.000Z',
      '2026-12-10T10:01:00.000Z',
      '2026-12-10T10:02:00.000Z',
      '2026-12-10T10:03:00.000Z',
    ];
    const reg = await Registry.open(new MemoryRegistryStore(), {
      manifest,
      now: () => new Date(times[Math.min(tick++, times.length - 1)]!),
    });
    const radio = await reg.upsertRadio({ edgetxSerial: 'TX16S-1', name: 'TX16S' });
    await reg.appendJournal(radio.id, {
      device: 'sd',
      facet: 'packages',
      cause: 'write',
      provenance: 'synced lua suite',
      fingerprint: firmwareImageFingerprint({ sha256: 'a'.repeat(64), bytes: 100 }),
      content: { kind: 'none' },
      version: '2.3.1',
    });
    await reg.appendJournal(radio.id, {
      device: 'rf',
      facet: 'firmware',
      cause: 'write',
      provenance: 'flashed internal RF',
      fingerprint: firmwareImageFingerprint({ sha256: 'b'.repeat(64), bytes: 200 }),
      content: { kind: 'none' },
      version: '4.1.0',
    });
    await reg.appendJournal(radio.id, {
      device: 'sd',
      facet: 'user-data',
      cause: 'capture',
      provenance: 'read off the radio SD card (/RADIO/, /MODELS/)',
      fingerprint: firmwareImageFingerprint({ sha256: 'd'.repeat(64), bytes: 300 }),
      content: { kind: 'none' },
      note: 'SD backup (2 files · 300 B)',
    });
    // observed entry should be excluded
    await reg.appendJournal(radio.id, {
      device: 'rf',
      facet: 'firmware',
      cause: 'observed',
      provenance: 'scanned internal RF',
      fingerprint: firmwareImageFingerprint({ sha256: 'c'.repeat(64), bytes: 200 }),
      content: { kind: 'none' },
      version: '4.1.0',
    });

    const items = radioHistoryItemsFor(radio, reg);
    expect(items.map((item) => item.kind)).toEqual(['user-data', 'firmware', 'packages']);
    expect(filterHistoryItems(items, 'all')).toHaveLength(3);
    expect(filterHistoryItems(items, 'firmware')).toHaveLength(1);
    expect(filterHistoryItems(items, 'packages')).toHaveLength(1);
    expect(filterHistoryItems(items, 'user-data')).toHaveLength(1);
    expect(filterHistoryItems(items, 'settings')).toHaveLength(0);
  });

  it('finds the immediately older snapshot in a newest-first history list', () => {
    const snapNew = makeSnapshot({ id: 'snap-new', takenAt: '2026-12-12T00:00:00.000Z' });
    const snapOld = makeSnapshot({ id: 'snap-old', takenAt: '2026-12-10T00:00:00.000Z' });
    const items = [
      { kind: 'snapshot' as const, key: 'snap:snap-new', at: snapNew.takenAt, snap: snapNew },
      { kind: 'snapshot' as const, key: 'snap:snap-old', at: snapOld.takenAt, snap: snapOld },
    ];
    expect(previousSnapshotFor(items, snapNew)).toBe(snapOld);
    expect(previousSnapshotFor(items, snapOld)).toBeUndefined();
  });
});

describe('pairRotorflightDisplayRows', () => {
  it('pairs consecutive and same-hunk set lines into old → new rows and preserves non-set lines', () => {
    const rows = pairRotorflightDisplayRows([
      { kind: 'header', text: 'Flight Controller' },
      { kind: 'remove', text: 'set gov_headspeed = 3800' },
      { kind: 'remove', text: 'set deadband = 2' },
      { kind: 'add', text: 'set gov_headspeed = 4000' },
      { kind: 'add', text: 'set yaw_deadband = 1' },
      { kind: 'context', text: 'set p_roll = 45' },
      { kind: 'remove', text: 'feature -AIRMODE' },
      { kind: 'add', text: 'feature AIRMODE' },
      { kind: 'context', text: 'aux 0 0 0 1600 2100 0 0' },
    ]);

    expect(rows).toEqual([
      {
        kind: 'set',
        key: 'gov_headspeed',
        change: 'changed',
        oldValue: '3800',
        newValue: '4000',
      },
      { kind: 'set', key: 'deadband', change: 'removed', oldValue: '2' },
      { kind: 'set', key: 'yaw_deadband', change: 'added', newValue: '1' },
      { kind: 'set', key: 'p_roll', change: 'context', newValue: '45' },
      { kind: 'line', lineKind: 'remove', text: 'feature -AIRMODE' },
      { kind: 'line', lineKind: 'add', text: 'feature AIRMODE' },
      { kind: 'line', lineKind: 'context', text: 'aux 0 0 0 1600 2100 0 0' },
    ]);
  });

  it('does not pair set lines separated by a non-set CLI command or context line', () => {
    const rows = pairRotorflightDisplayRows([
      { kind: 'remove', text: 'set p_roll = 40' },
      { kind: 'context', text: 'profile 1' },
      { kind: 'add', text: 'set p_roll = 55' },
    ]);

    expect(rows).toEqual([
      { kind: 'set', key: 'p_roll', change: 'removed', oldValue: '40' },
      { kind: 'line', lineKind: 'context', text: 'profile 1' },
      { kind: 'set', key: 'p_roll', change: 'added', newValue: '55' },
    ]);
  });
});

describe('historyItemTitle', () => {
  it('prefers explicit notes and falls back to concise human labels', () => {
    const snap = makeSnapshot({ id: 's-1', note: 'Before maiden' });
    expect(
      historyItemTitle({
        kind: 'snapshot',
        key: 'snap:s-1',
        at: snap.takenAt,
        snap,
      }),
    ).toBe('Before maiden');

    expect(
      historyItemTitle(
        {
          kind: 'snapshot',
          key: 'snap:s-1',
          at: snap.takenAt,
          snap,
        },
        '  Journal override  ',
      ),
    ).toBe('Journal override');

    const unnotedSnap = makeSnapshot({ id: 's-2', note: '   ' });
    expect(
      historyItemTitle({
        kind: 'snapshot',
        key: 'snap:s-2',
        at: unnotedSnap.takenAt,
        snap: unnotedSnap,
      }),
    ).toBe('Settings saved');

    const autoSnap = makeSnapshot({ id: 's-auto', note: 'pre-flash backup' });
    expect(
      historyItemTitle({
        kind: 'snapshot',
        key: 'snap:s-auto',
        at: autoSnap.takenAt,
        snap: autoSnap,
      }),
    ).toBe('Settings saved');
    expect(isAutoPreFlashBackup('pre-flash backup')).toBe(true);
    expect(isUserNamedSnapshot('pre-flash backup')).toBe(false);
    expect(isUserNamedSnapshot('Settings backup')).toBe(false);
    expect(isUserNamedSnapshot('Before PID tune')).toBe(true);

    const legacyDefaultSnap = makeSnapshot({ id: 's-legacy', note: 'Settings backup' });
    expect(
      historyItemTitle({
        kind: 'snapshot',
        key: 'snap:s-legacy',
        at: legacyDefaultSnap.takenAt,
        snap: legacyDefaultSnap,
      }),
    ).toBe('Settings saved');

    const makeEntry = (
      device: 'fc' | 'esc-0' | 'rx' | 'sd',
      facet: 'firmware' | 'packages',
      version?: string,
    ) => ({
      id: `j-${device}`,
      machineId: 'm-1',
      device,
      facet,
      cause: 'write' as const,
      when: '2026-12-21T00:00:00.000Z',
      provenance: 'test',
      ...(version !== undefined ? { version } : {}),
      fingerprint: firmwareImageFingerprint({ sha256: 'a'.repeat(64), bytes: 100 }),
      content: { kind: 'none' as const },
    });

    expect(
      historyItemTitle({
        kind: 'firmware',
        key: 'journal:fc',
        at: '2026-12-21T00:00:00.000Z',
        entry: makeEntry('fc', 'firmware', '4.6.0'),
      }),
    ).toBe('Rotorflight 4.6.0');
    expect(
      historyItemTitle({
        kind: 'firmware',
        key: 'journal:esc-0',
        at: '2026-12-21T00:00:00.000Z',
        entry: makeEntry('esc-0', 'firmware', '2.22'),
      }),
    ).toBe('AM32 2.22');
    expect(
      historyItemTitle({
        kind: 'firmware',
        key: 'journal:rx',
        at: '2026-12-21T00:00:00.000Z',
        entry: makeEntry('rx', 'firmware', '4.1.0'),
      }),
    ).toBe('ExpressLRS 4.1.0');
    expect(
      historyItemTitle({
        kind: 'packages',
        key: 'journal:sd',
        at: '2026-12-21T00:00:00.000Z',
        entry: makeEntry('sd', 'packages'),
      }),
    ).toBe('Rotorflight Lua');

    expect(
      historyItemTitle({
        kind: 'firmware',
        key: 'journal:fc-dup',
        at: '2026-12-21T00:00:00.000Z',
        entry: makeEntry('fc', 'firmware', '89e6476a (89e6476a)'),
      }),
    ).toBe('Rotorflight 89e6476a');
  });
});

describe('visibleHistoryItems', () => {
  it('omits unchanged automatic pre-flash backups while keeping initial, changed, manual, and renamed backups', async () => {
    let tick = 0;
    const registry = await Registry.open(new MemoryRegistryStore(), {
      manifest,
      now: () => new Date(Date.UTC(2026, 11, 1, 10, tick++, 0)),
    });
    const ac = await registry.upsertAircraft({
      stm32Uid: '11223344556677889900aabb',
      name: 'Feed Heli',
    });

    const dumpA = 'set p_roll = 40\nset i_roll = 50\n';
    const dumpB = 'set p_roll = 45\nset i_roll = 50\n';

    // Chronological order (oldest → newest)
    const s1 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.5.0' },
      settingsDump: dumpA,
      note: 'pre-flash backup',
    });
    const s2 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.5.1' },
      settingsDump: dumpA,
      note: 'pre-flash backup',
    });
    const s3 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.6.0' },
      settingsDump: dumpA,
      note: 'pre-flash backup',
    });
    const s4 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.6.0' },
      settingsDump: dumpB,
      note: 'pre-flash backup',
    });
    const s5 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.6.0' },
      settingsDump: dumpB,
    });
    const s6 = await registry.addSnapshot(ac.id, {
      versions: { rotorflight: '4.6.0' },
      settingsDump: dumpB,
      note: 'pre-flash backup',
    });

    // User renames s6 via journal note — it must remain visible even though dumpB is unchanged.
    const s6Entry = registry
      .journalEntries(ac.id, { device: 'fc', facet: 'settings' })
      .find((entry) => entry.snapshot?.id === s6.id);
    expect(s6Entry).toBeDefined();
    await registry.setJournalNote(ac.id, s6Entry!.id, 'Before PID tune');

    const current = registry.getAircraft(ac.id);
    const allItems = historyItemsFor(current, registry);
    // Journal / historyItemsFor still keeps every single snapshot.
    expect(allItems.filter((item) => item.kind === 'snapshot')).toHaveLength(6);

    const visible = visibleHistoryItems(allItems, current.id, registry);
    const visibleIds = visible
      .filter((item) => item.kind === 'snapshot')
      .map((item) => item.snap.id);
    expect(visibleIds).toEqual([s6.id, s5.id, s4.id, s1.id]);
    expect(visibleIds).not.toContain(s2.id);
    expect(visibleIds).not.toContain(s3.id);
  });
});
