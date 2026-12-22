// SPDX-License-Identifier: GPL-3.0-only

import type {
  Aircraft,
  JournalEntry,
  Registry,
  SettingsSnapshot,
} from '@heliup/core';
import {
  button,
  createChevronRightIcon,
  el,
  formatDateTime,
  renderEditableTitle,
  renderRowBusy,
} from './dom.js';
import {
  ActivityPhase,
  activityLabel,
  deviceLabel,
  diffSettingsDumps,
  escSettingComparisonRows,
  facetLabel,
  filterHistoryItems,
  findSnapshotJournalEntry,
  firmwareFamilyLabel,
  formatVersionWithHash,
  groupRotorflightLines,
  historyItemTitle,
  isUserNamedSnapshot,
  normalizeDisplayVersion,
  pairRotorflightDisplayRows,
  previousSnapshotFor,
  snapshotEscSettingEntries,
  snapshotIncludesEscs,
  visibleHistoryItems,
  type DeviceActivity,
  type EscSettingsPageInput,
  type HistoryCompareMode,
  type HistoryFilter,
  type HistoryItem,
  type LiveRestoreDiff,
  type SettingsDiffLine,
  type SettingsDiffSummary,
} from './state.js';

export interface HistoryViewProps {
  readonly targetId: string;
  readonly kind: 'aircraft' | 'radio';
  readonly connected: boolean;
  readonly busy: boolean;
  readonly deviceActivity: DeviceActivity | undefined;
  readonly onRecord?: () => Promise<void>;
  readonly items: readonly HistoryItem[];
  readonly selectedKey: string | undefined;
  readonly onSelectItem: (key: string) => void;
  readonly filter: HistoryFilter;
  readonly onChangeFilter: (filter: HistoryFilter) => void;
  readonly compareMode: HistoryCompareMode;
  readonly onChangeCompareMode: (mode: HistoryCompareMode) => void;
  readonly showRaw: boolean;
  readonly onToggleRaw: () => void;
  readonly aircraft?: Aircraft;
  readonly registry: Registry | undefined;
  readonly liveRestoreDiff?: LiveRestoreDiff;
  readonly escPageBytes?: ReadonlyMap<string, Uint8Array>;
  readonly onRenameEntry: (
    machineId: string,
    entryId: string,
    note: string | undefined,
  ) => Promise<void>;
  readonly onExportSnapshot?: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
  readonly onRestoreSnapshot?: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
  readonly onCompareWithLive?: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
}

function loadedEscPagesForSnapshot(
  aircraft: Aircraft,
  snap: SettingsSnapshot,
  registry: Registry | undefined,
  byteMap: ReadonlyMap<string, Uint8Array> | undefined,
): { readonly entries: readonly JournalEntry[]; readonly pages: readonly EscSettingsPageInput[] } {
  const entries = snapshotEscSettingEntries(aircraft, snap, registry);
  const pages: EscSettingsPageInput[] = [];
  if (byteMap === undefined) return { entries, pages };
  for (const entry of entries) {
    if (entry.content.kind !== 'bytes') continue;
    const match = /^esc-(\d+)$/.exec(entry.device);
    if (match === null) continue;
    const bytes = byteMap.get(entry.content.sha256);
    if (bytes === undefined) continue;
    pages.push({ index: Number(match[1]), bytes });
  }
  return { entries, pages };
}

function snapshotScopeLabel(
  aircraft: Aircraft | undefined,
  snap: SettingsSnapshot,
  registry: Registry | undefined,
): string {
  const includesEscs =
    aircraft !== undefined && snapshotIncludesEscs(aircraft, snap, registry);
  return includesEscs ? `${deviceLabel('fc')} + ${deviceLabel('esc')}` : deviceLabel('fc');
}

function eventActionLabel(entry: JournalEntry): string {
  if (entry.facet === 'user-data') {
    const trimmed = entry.note?.trim();
    if (trimmed !== undefined && trimmed !== '') return trimmed;
    const verb =
      entry.cause === 'capture'
        ? 'Backed up'
        : entry.cause === 'restore'
          ? 'Restored'
          : entry.cause === 'import'
            ? 'Imported'
            : 'Updated';
    return `${verb} ${facetLabel('user-data').toLowerCase()}`;
  }
  const verb =
    entry.facet === 'packages'
      ? entry.cause === 'restore'
        ? 'Restored'
        : 'Synced'
      : entry.cause === 'restore'
        ? 'Restored'
        : entry.cause === 'import'
          ? 'Imported'
          : 'Flashed';
  const family = firmwareFamilyLabel(entry.device);
  const version =
    entry.version !== undefined ? normalizeDisplayVersion(entry.version) : undefined;
  if (family !== undefined && version !== undefined) return `${verb} ${family} ${version}`;
  if (family !== undefined) return `${verb} ${family}`;
  if (version !== undefined) return `${verb} ${version}`;
  return verb;
}

function entryBuildLabel(entry: JournalEntry, registry: Registry | undefined): string {
  const hex = entry.fingerprint.hex;
  const shortHex = hex !== '' ? hex.slice(0, 6) : '';
  const libraryEntry =
    entry.fingerprint.subject === 'firmware-image' && hex !== ''
      ? registry?.libraryEntry(hex)
      : undefined;
  if (libraryEntry !== undefined) return formatVersionWithHash(libraryEntry.label, shortHex);
  if (entry.content.kind === 'artifact') {
    return shortHex !== '' ? `Official (${shortHex})` : 'Official';
  }
  return shortHex;
}

function renderBusySlot(activity: DeviceActivity, className: string): HTMLElement {
  const wrap = el('span', className);
  wrap.dataset.historyBusy = 'true';
  wrap.append(renderRowBusy(activityLabel(activity.phase), activity.percent));
  return wrap;
}

function renderDiffLineList(lines: readonly SettingsDiffLine[]): HTMLElement {
  const box = el('div', 'app-history-diff-list mono');
  for (const line of lines) {
    const row = el('div', `app-diff-line is-${line.kind}`);
    const prefix = line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '';
    row.textContent = `${prefix}${line.text}`;
    box.append(row);
  }
  return box;
}

function renderStructuredRotorflightRows(lines: readonly SettingsDiffLine[]): HTMLElement {
  const rows = pairRotorflightDisplayRows(lines);
  const box = el('div', 'app-history-kv-rows mono');
  for (const row of rows) {
    if (row.kind === 'set') {
      const line = el('div', `app-history-kv-row is-${row.change}`);
      const keyEl = el('span', 'app-history-kv-key', row.key);
      const valEl = el('span', 'app-history-kv-val');
      if (row.change === 'changed') {
        valEl.append(
          el('span', 'app-history-diff-old', row.oldValue ?? ''),
          el('span', 'app-ver-arrow', ' → '),
          el('span', 'app-history-diff-new', row.newValue ?? ''),
        );
      } else if (row.change === 'removed') {
        valEl.append(el('span', 'app-history-diff-old', row.oldValue ?? ''));
      } else if (row.change === 'added') {
        valEl.append(el('span', 'app-history-diff-new', row.newValue ?? ''));
      } else {
        valEl.textContent = row.newValue ?? '';
      }
      line.append(keyEl, valEl);
      box.append(line);
    } else {
      const line = el('div', `app-diff-line is-${row.lineKind}`);
      const prefix = row.lineKind === 'add' ? '+ ' : row.lineKind === 'remove' ? '- ' : '';
      line.textContent = `${prefix}${row.text}`;
      box.append(line);
    }
  }
  return box;
}

function renderGroupedRotorflight(lines: readonly SettingsDiffLine[]): HTMLElement {
  const wrap = el('div', 'app-history-sections');
  const groups = groupRotorflightLines(lines);
  if (groups.length === 0) {
    wrap.append(el('div', 'app-history-section-empty', 'No changes in this view.'));
    return wrap;
  }
  for (const group of groups) {
    const structured = pairRotorflightDisplayRows(group.lines);
    const section = el('section', 'app-history-section');
    const head = el('div', 'app-history-section-head');
    head.append(
      el('span', 'app-history-section-title', group.section),
      el('span', 'app-history-section-count mono', String(structured.length)),
    );
    section.append(head, renderStructuredRotorflightRows(group.lines));
    wrap.append(section);
  }
  return wrap;
}

function renderEscSections(
  currentPages: readonly EscSettingsPageInput[] | undefined,
  targetPages: readonly EscSettingsPageInput[],
  onlyChanged: boolean,
  emptyLabel: string,
): HTMLElement | undefined {
  if (targetPages.length === 0) return undefined;
  const currentByIndex = new Map<number, EscSettingsPageInput>();
  for (const page of currentPages ?? []) currentByIndex.set(page.index, page);

  const wrap = el('div', 'app-history-sections');
  let rendered = 0;
  for (const target of [...targetPages].sort((a, b) => a.index - b.index)) {
    const current = currentByIndex.get(target.index);
    const rows = escSettingComparisonRows(current, target, onlyChanged && current !== undefined);
    const section = el('section', 'app-history-section');
    const devId = `esc-${target.index}`;
    const head = el('div', 'app-history-section-head');
    head.append(
      el(
        'span',
        'app-history-section-title',
        `${deviceLabel(devId)} (${firmwareFamilyLabel('esc')})`,
      ),
      el('span', 'app-history-section-count mono', String(rows.length)),
    );
    section.append(head);

    if (rows.length === 0) {
      section.append(el('div', 'app-history-section-empty', emptyLabel));
    } else {
      const table = el('div', 'app-history-kv-rows mono');
      for (const row of rows) {
        const isAdded = current !== undefined && row.changed && row.before === undefined;
        const isRemoved = current !== undefined && row.changed && row.after === undefined;
        const rowClass = isAdded
          ? 'is-added'
          : isRemoved
            ? 'is-removed'
            : row.changed
              ? 'is-changed'
              : 'is-context';
        const line = el('div', `app-history-kv-row ${rowClass}`);
        const name = el('span', 'app-history-kv-key', row.label);
        const val = el('span', 'app-history-kv-val');
        if (current !== undefined && row.changed) {
          if (isAdded) {
            val.append(el('span', 'app-history-diff-new', row.after ?? '—'));
          } else if (isRemoved) {
            val.append(el('span', 'app-history-diff-old', row.before ?? '—'));
          } else {
            val.append(
              el('span', 'app-history-diff-old', row.before ?? '—'),
              el('span', 'app-ver-arrow', ' → '),
              el('span', 'app-history-diff-new', row.after ?? '—'),
            );
          }
        } else {
          val.textContent = row.after ?? row.before ?? '—';
        }
        line.append(name, val);
        table.append(line);
      }
      section.append(table);
    }
    wrap.append(section);
    rendered += 1;
  }
  return rendered > 0 ? wrap : undefined;
}

function renderEscBlock(
  targetEscEntries: readonly JournalEntry[],
  currentPages: readonly EscSettingsPageInput[] | undefined,
  targetEscPages: readonly EscSettingsPageInput[],
  onlyChanged: boolean,
  emptyLabel: string,
): HTMLElement | undefined {
  if (targetEscEntries.length === 0) return undefined;
  const escWrap = el('div', 'app-history-group-block');
  escWrap.append(
    el(
      'div',
      'app-history-group-title',
      `${deviceLabel('esc')} (${firmwareFamilyLabel('esc')})`,
    ),
  );
  const escEl = renderEscSections(currentPages, targetEscPages, onlyChanged, emptyLabel);
  escWrap.append(escEl ?? el('div', 'app-history-section-empty', 'Loading ESC settings…'));
  return escWrap;
}

function renderSnapshotDetail(
  aircraft: Aircraft,
  snap: SettingsSnapshot,
  journalEntry: JournalEntry | undefined,
  prevSnap: SettingsSnapshot | undefined,
  prevDiff: SettingsDiffSummary | undefined,
  props: HistoryViewProps,
): HTMLElement {
  const detail = el('div', 'app-feed-detail');
  const entryId = journalEntry?.id;
  const rawLabel = journalEntry?.note ?? snap.note;
  const currentLabel = isUserNamedSnapshot(rawLabel) ? rawLabel!.trim() : '';

  // Header strip: inline-editable name + segmented mode tabs + Raw toggle
  const headStrip = el('div', 'app-feed-detail-head');

  headStrip.append(
    renderEditableTitle(currentLabel, {
      placeholder: 'Name this backup…',
      allowEmpty: true,
      tag: 'div',
      className: 'app-feed-detail-title',
      inputClassName: 'app-feed-detail-title-input',
      ariaLabel: 'Checkpoint name',
      disabled: props.busy || entryId === undefined,
      onRename: (next) =>
        entryId !== undefined
          ? props.onRenameEntry(aircraft.id, entryId, next === '' ? undefined : next)
          : undefined,
    }),
  );

  const controls = el('div', 'app-feed-detail-controls');
  const seg = el('div', 'app-feed-seg');
  seg.setAttribute('role', 'tablist');
  seg.setAttribute('aria-label', 'Settings view mode');
  for (const [mode, label, tooltip] of [
    ['previous', 'Changes', 'Changes vs. previous'],
    ['live', 'Compare with live', 'Compare with live'],
    ['full', 'All settings', 'All settings'],
  ] as const) {
    const active = props.compareMode === mode;
    const btn = button(label, {
      className: `app-feed-seg-tab${active ? ' is-active' : ''}`,
      title: tooltip,
      onClick: () => props.onChangeCompareMode(mode),
    });
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(active));
    seg.append(btn);
  }

  const rawBtn = button('Raw', {
    className: `app-feed-raw-toggle${props.showRaw ? ' is-active' : ''}`,
    onClick: props.onToggleRaw,
  });
  rawBtn.setAttribute('aria-pressed', String(props.showRaw));

  controls.append(seg, rawBtn);
  headStrip.append(controls);
  detail.append(headStrip);

  // Scrollable body
  const body = el('div', 'app-feed-detail-body');
  const targetDump = snap.settingsDump ?? '';
  const { entries: targetEscEntries, pages: targetEscPages } = loadedEscPagesForSnapshot(
    aircraft,
    snap,
    props.registry,
    props.escPageBytes,
  );

  if (props.compareMode === 'previous') {
    if (prevSnap?.settingsDump !== undefined) {
      const diff = prevDiff ?? diffSettingsDumps(prevSnap.settingsDump, targetDump);
      if (props.showRaw) {
        body.append(renderDiffLineList(diff.lines));
      } else {
        const prevEsc = loadedEscPagesForSnapshot(
          aircraft,
          prevSnap,
          props.registry,
          props.escPageBytes,
        );
        const fcWrap = el('div', 'app-history-group-block');
        fcWrap.append(el('div', 'app-history-group-title', deviceLabel('fc')));
        fcWrap.append(
          diff.changedCount === 0
            ? el('div', 'app-history-section-empty', 'No differences from previous settings.')
            : renderGroupedRotorflight(diff.lines),
        );
        body.append(fcWrap);

        const escBlock = renderEscBlock(
          targetEscEntries,
          prevEsc.pages.length > 0 ? prevEsc.pages : undefined,
          targetEscPages,
          prevEsc.pages.length > 0,
          'No differences from previous settings.',
        );
        if (escBlock !== undefined) body.append(escBlock);
      }
    } else {
      if (props.showRaw) {
        body.append(el('pre', 'app-history-raw mono', targetDump));
      } else {
        const full = diffSettingsDumps(undefined, targetDump);
        const fcWrap = el('div', 'app-history-group-block');
        fcWrap.append(el('div', 'app-history-group-title', deviceLabel('fc')));
        fcWrap.append(renderGroupedRotorflight(full.lines));
        body.append(fcWrap);

        const escBlock = renderEscBlock(
          targetEscEntries,
          undefined,
          targetEscPages,
          false,
          'No decoded fields.',
        );
        if (escBlock !== undefined) body.append(escBlock);
      }
    }
  } else if (props.compareMode === 'live') {
    const live =
      props.liveRestoreDiff !== undefined &&
      props.liveRestoreDiff.targetId === aircraft.id &&
      props.liveRestoreDiff.snapshotId === snap.id
        ? props.liveRestoreDiff
        : undefined;
    if (live === undefined) {
      const prompt = el('div', 'app-history-live-prompt');
      prompt.append(
        el(
          'span',
          'app-history-detail-note',
          'Reads live settings on demand without changing anything on the aircraft.',
        ),
      );
      if (props.onCompareWithLive !== undefined) {
        prompt.append(
          button('Compare with live', {
            className: 'app-btn primary sm',
            disabled: !props.connected || props.busy || snap.settingsDump === undefined,
            onClick: () => props.onCompareWithLive!(aircraft, snap),
          }),
        );
      }
      body.append(prompt);
    } else {
      const topRow = el('div', 'app-history-live-prompt');
      topRow.append(
        el(
          'span',
          'app-history-detail-note',
          `Measured ${formatDateTime(live.measuredAt)} · ${live.diff.changedCount} ${live.diff.changedCount === 1 ? 'change' : 'changes'}`,
        ),
      );
      if (props.onCompareWithLive !== undefined) {
        topRow.append(
          button('Re-compare', {
            className: 'app-btn sm',
            disabled: !props.connected || props.busy || snap.settingsDump === undefined,
            onClick: () => props.onCompareWithLive!(aircraft, snap),
          }),
        );
      }
      body.append(topRow);

      if (props.showRaw) {
        body.append(renderDiffLineList(live.diff.lines));
      } else {
        const fcDiffLines = live.fcDiff.lines;
        const fcWrap = el('div', 'app-history-group-block');
        fcWrap.append(el('div', 'app-history-group-title', deviceLabel('fc')));
        fcWrap.append(
          live.fcDiff.changedCount === 0
            ? renderDiffLineList(fcDiffLines)
            : renderGroupedRotorflight(fcDiffLines),
        );
        body.append(fcWrap);

        const escBlock = renderEscBlock(
          targetEscEntries,
          live.escPages,
          targetEscPages,
          live.escPages !== undefined,
          'No differences from live settings.',
        );
        if (escBlock !== undefined) body.append(escBlock);
      }
    }
  } else {
    // 'full'
    if (props.showRaw) {
      body.append(el('pre', 'app-history-raw mono', targetDump));
    } else {
      const full = diffSettingsDumps(undefined, targetDump);
      const fcWrap = el('div', 'app-history-group-block');
      fcWrap.append(el('div', 'app-history-group-title', deviceLabel('fc')));
      fcWrap.append(renderGroupedRotorflight(full.lines));
      body.append(fcWrap);

      const escBlock = renderEscBlock(
        targetEscEntries,
        undefined,
        targetEscPages,
        false,
        'No decoded fields.',
      );
      if (escBlock !== undefined) body.append(escBlock);
    }
  }

  detail.append(body);
  return detail;
}

export function renderHistoryLayout(container: HTMLElement, props: HistoryViewProps): void {
  const filterOptions: readonly { readonly id: HistoryFilter; readonly label: string }[] =
    props.kind === 'aircraft'
      ? [
          { id: 'all', label: 'All' },
          { id: 'settings', label: facetLabel('settings') },
          { id: 'firmware', label: facetLabel('firmware') },
        ]
      : [
          { id: 'all', label: 'All' },
          { id: 'packages', label: facetLabel('packages') },
          { id: 'firmware', label: facetLabel('firmware') },
          { id: 'user-data', label: facetLabel('user-data') },
        ];

  const effectiveFilter = filterOptions.some((opt) => opt.id === props.filter)
    ? props.filter
    : 'all';
  const visibleItems = visibleHistoryItems(props.items, props.aircraft?.id, props.registry);
  const filteredItems = filterHistoryItems(visibleItems, effectiveFilter);

  const isTargetBusy =
    props.deviceActivity !== undefined && props.deviceActivity.targetId === props.targetId;
  const isRecordingBusy =
    isTargetBusy && props.deviceActivity!.phase === ActivityPhase.RecordingSettings;

  const hasExpandedSnapshot =
    props.selectedKey !== undefined &&
    filteredItems.some((item) => item.kind === 'snapshot' && item.key === props.selectedKey);
  const firstSnapshotKey = filteredItems.find((item) => item.kind === 'snapshot')?.key;
  const busySnapshotKey = hasExpandedSnapshot ? props.selectedKey : firstSnapshotKey;

  // ------------------------------------------------ toolbar outside the card
  const bar = el('div', 'app-history-bar');

  const tabs = el('div', 'app-history-filter-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Filter history');
  for (const opt of filterOptions) {
    const active = effectiveFilter === opt.id;
    const tab = button(opt.label, {
      className: `app-history-filter-tab${active ? ' is-active' : ''}`,
      onClick: () => props.onChangeFilter(opt.id),
    });
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(active));
    tabs.append(tab);
  }
  bar.append(tabs);

  const barActions = el('div', 'app-history-bar-actions');
  if (isRecordingBusy) {
    barActions.append(renderBusySlot(props.deviceActivity!, 'app-history-busy'));
  } else if (props.onRecord !== undefined) {
    barActions.append(
      button('Record Settings', {
        className: 'app-btn primary sm',
        disabled: !props.connected || props.busy,
        title: props.connected
          ? `Record ${deviceLabel('fc')} and ${deviceLabel('esc')} ${facetLabel('settings').toLowerCase()}`
          : 'Connect the aircraft to record settings',
        onClick: props.onRecord,
      }),
    );
  } else if (isTargetBusy && busySnapshotKey === undefined) {
    barActions.append(renderBusySlot(props.deviceActivity!, 'app-history-busy'));
  }
  bar.append(barActions);
  container.append(bar);

  // ------------------------------------------------ full-width activity feed
  const card = el('div', 'app-card app-history-feed');

  if (filteredItems.length === 0) {
    const emptyText =
      props.items.length === 0 ? 'No history recorded yet.' : 'No matching entries.';
    card.append(el('div', 'app-feed-empty', emptyText));
    container.append(card);
    return;
  }

  for (const item of filteredItems) {
    if (item.kind === 'snapshot' && props.aircraft !== undefined) {
      const aircraft = props.aircraft;
      const snap = item.snap;
      const isExpanded = item.key === props.selectedKey;
      const journalEntry = findSnapshotJournalEntry(aircraft.id, snap, props.registry);
      const noteOverride = journalEntry?.note ?? snap.note;
      const scopeLabel = snapshotScopeLabel(aircraft, snap, props.registry);
      const prevSnap = previousSnapshotFor(props.items, snap);

      let prevDiff: SettingsDiffSummary | undefined;
      let changeSummary: string;
      if (prevSnap === undefined || prevSnap.settingsDump === undefined) {
        changeSummary = 'Initial snapshot';
      } else {
        prevDiff = diffSettingsDumps(prevSnap.settingsDump, snap.settingsDump ?? '');
        changeSummary =
          prevDiff.changedCount === 0
            ? 'Unchanged'
            : `${prevDiff.changedCount} ${prevDiff.changedCount === 1 ? 'change' : 'changes'}`;
      }

      const row = el('div', `app-feed-row is-snapshot${isExpanded ? ' is-expanded' : ''}`);

      const head = el('div', 'app-feed-row-head');
      head.setAttribute('role', 'button');
      head.tabIndex = 0;
      head.setAttribute('aria-expanded', String(isExpanded));
      head.addEventListener('click', (event) => {
        if ((event.target as HTMLElement | null)?.closest('.app-feed-actions') !== null) return;
        props.onSelectItem(item.key);
      });
      head.addEventListener('keydown', (event) => {
        if (event.target !== head) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          props.onSelectItem(item.key);
        }
      });

      const gutter = el('span', 'app-feed-gutter');
      gutter.setAttribute('aria-hidden', 'true');
      gutter.append(el('span', 'app-feed-dot is-hollow'));

      const timeText = formatDateTime(snap.takenAt);
      const timeEl = el('span', 'app-feed-time mono', timeText);
      timeEl.title = timeText;

      const main = el('span', 'app-feed-snap-main');
      const componentEl = el('span', 'app-feed-component', scopeLabel);
      componentEl.title = scopeLabel;
      const titleText = historyItemTitle(item, noteOverride);
      const titleEl = el('span', 'app-feed-title', titleText);
      titleEl.title = titleText;
      const summaryEl = el('span', 'app-feed-summary', `· ${changeSummary}`);
      summaryEl.title = changeSummary;
      main.append(componentEl, titleEl, summaryEl);

      const actions = el('span', 'app-feed-actions');
      actions.addEventListener('click', (event) => {
        event.stopPropagation();
      });
      if (isTargetBusy && !isRecordingBusy && item.key === busySnapshotKey) {
        actions.append(renderBusySlot(props.deviceActivity!, 'app-feed-busy'));
      }
      if (props.onExportSnapshot !== undefined) {
        actions.append(
          button('Export', {
            className: 'app-btn ghost sm',
            disabled: snap.settingsDump === undefined,
            title: `Export ${scopeLabel} settings`,
            onClick: () => props.onExportSnapshot!(aircraft, snap),
          }),
        );
      }
      if (props.connected && props.onRestoreSnapshot !== undefined) {
        actions.append(
          button('Restore', {
            className: 'app-btn sm',
            disabled: props.busy || snap.settingsDump === undefined,
            title: `Restore ${scopeLabel} settings`,
            onClick: () => props.onRestoreSnapshot!(aircraft, snap),
          }),
        );
      }

      const disclosure = el('span', 'app-feed-disclosure');
      disclosure.setAttribute('aria-hidden', 'true');
      disclosure.append(createChevronRightIcon());

      head.append(gutter, timeEl, main, actions, disclosure);
      row.append(head);

      if (isExpanded) {
        row.append(renderSnapshotDetail(aircraft, snap, journalEntry, prevSnap, prevDiff, props));
      }

      card.append(row);
    } else if (
      item.kind === 'firmware' ||
      item.kind === 'packages' ||
      item.kind === 'user-data'
    ) {
      const entry = item.entry;
      const row = el('div', 'app-feed-row is-event');
      const line = el('div', 'app-feed-row-head');

      const gutter = el('span', 'app-feed-gutter');
      gutter.setAttribute('aria-hidden', 'true');
      gutter.append(el('span', 'app-feed-dot is-solid'));

      const timeText = formatDateTime(entry.when);
      const timeEl = el('span', 'app-feed-time mono', timeText);
      timeEl.title = timeText;

      const main = el('span', 'app-feed-event-main');
      const componentLabel = deviceLabel(entry.device);
      const componentEl = el('span', 'app-feed-component', componentLabel);
      componentEl.title = componentLabel;
      const actionText = eventActionLabel(entry);
      const actionEl = el('span', 'app-feed-action', actionText);
      actionEl.title = actionText;
      main.append(componentEl, actionEl);

      const buildText = entryBuildLabel(entry, props.registry);
      const buildEl = el('span', 'app-feed-build mono', buildText);
      if (buildText !== '') buildEl.title = buildText;

      const disclosureSpacer = el('span', 'app-feed-disclosure is-empty');
      disclosureSpacer.setAttribute('aria-hidden', 'true');

      line.append(gutter, timeEl, main, buildEl, disclosureSpacer);
      row.append(line);
      card.append(row);
    }
  }

  container.append(card);
}
