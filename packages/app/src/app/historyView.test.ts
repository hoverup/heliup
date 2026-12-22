// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  loadManifest,
  type SettingsSnapshot,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { renderHistoryLayout } from './historyView.js';
import { diffSettingsDumps, type HistoryItem, type LiveRestoreDiff } from './state.js';

const manifest = loadManifest(manifestJson);

function makeSnapshot(id: string, dump: string): SettingsSnapshot {
  return {
    id,
    takenAt: '2026-12-20T12:00:00.000Z',
    origin: 'capture',
    versions: { rotorflight: '4.6.0' },
    settingsDump: dump,
  };
}

describe('renderHistoryLayout', () => {
  it('renders structured liveRestoreDiff.fcDiff directly without re-splitting flattened headers', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const aircraft = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2',
    });
    const snap = makeSnapshot('snap-1', 'set p_roll = 45\n');
    const items: HistoryItem[] = [
      { kind: 'snapshot', key: 'snap:snap-1', at: snap.takenAt, snap },
    ];
    const fcDiff = diffSettingsDumps('set p_roll = 40\n', 'set p_roll = 45\n');
    // Intentionally put a misleading header in flattened `diff.lines` to prove
    // historyView reads the structured `live.fcDiff.lines` directly.
    const liveRestoreDiff: LiveRestoreDiff = {
      targetId: aircraft.id,
      snapshotId: snap.id,
      fcDiff,
      diff: {
        heading: 'Changes vs. current settings (1)',
        changedCount: 1,
        lines: [
          { kind: 'header', text: 'ESC 0' },
          { kind: 'remove', text: 'set wrong_line = 1' },
          { kind: 'add', text: 'set wrong_line = 2' },
        ],
      },
      measuredAt: '2026-12-20T12:05:00.000Z',
    };

    const root = document.createElement('div');
    renderHistoryLayout(root, {
      targetId: aircraft.id,
      kind: 'aircraft',
      connected: true,
      busy: false,
      deviceActivity: undefined,
      items,
      selectedKey: 'snap:snap-1',
      onSelectItem: vi.fn(),
      filter: 'all',
      onChangeFilter: vi.fn(),
      compareMode: 'live',
      onChangeCompareMode: vi.fn(),
      showRaw: false,
      onToggleRaw: vi.fn(),
      aircraft,
      registry,
      liveRestoreDiff,
      onRenameEntry: vi.fn(async () => undefined),
    });

    const text = root.textContent ?? '';
    expect(text).toContain('p_roll');
    expect(text).toContain('40');
    expect(text).toContain('45');
    expect(text).not.toContain('wrong_line');
  });

  it('scopes filter tabs per machine kind and falls back to All when an invalid filter is passed', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const aircraft = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899ccdd',
      name: 'Goosky S2',
    });
    const snap = makeSnapshot('snap-2', 'set p_roll = 45\n');
    const items: HistoryItem[] = [
      { kind: 'snapshot', key: 'snap:snap-2', at: snap.takenAt, snap },
    ];

    const acRoot = document.createElement('div');
    renderHistoryLayout(acRoot, {
      targetId: aircraft.id,
      kind: 'aircraft',
      connected: false,
      busy: false,
      deviceActivity: undefined,
      items,
      selectedKey: undefined,
      onSelectItem: vi.fn(),
      // Radio-only filter passed to Aircraft must gracefully fall back to 'all'.
      filter: 'packages',
      onChangeFilter: vi.fn(),
      compareMode: 'previous',
      onChangeCompareMode: vi.fn(),
      showRaw: false,
      onToggleRaw: vi.fn(),
      aircraft,
      registry,
      onRenameEntry: vi.fn(async () => undefined),
    });

    const acTabs = [...acRoot.querySelectorAll('.app-history-filter-tab')].map((t) => t.textContent);
    expect(acTabs).toEqual(['All', 'Settings', 'Firmware']);
    expect(acRoot.querySelector('.app-history-filter-tab.is-active')?.textContent).toBe('All');
    expect(acRoot.querySelectorAll('.app-feed-row')).toHaveLength(1);

    const radioRoot = document.createElement('div');
    renderHistoryLayout(radioRoot, {
      targetId: 'radio-1',
      kind: 'radio',
      connected: false,
      busy: false,
      deviceActivity: undefined,
      items: [],
      selectedKey: undefined,
      onSelectItem: vi.fn(),
      filter: 'settings',
      onChangeFilter: vi.fn(),
      compareMode: 'previous',
      onChangeCompareMode: vi.fn(),
      showRaw: false,
      onToggleRaw: vi.fn(),
      registry,
      onRenameEntry: vi.fn(async () => undefined),
    });

    const radioTabs = [...radioRoot.querySelectorAll('.app-history-filter-tab')].map(
      (t) => t.textContent,
    );
    expect(radioTabs).toEqual(['All', 'Packages', 'Firmware', 'User Data']);
    expect(radioRoot.querySelector('.app-history-filter-tab.is-active')?.textContent).toBe('All');
  });
});
