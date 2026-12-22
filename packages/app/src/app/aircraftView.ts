// SPDX-License-Identifier: GPL-3.0-only

import {
  intentFor,
  type Aircraft,
  type DeviceId,
  type Registry,
  type ResolvedBaseline,
  type ResolvedManifest,
  type SettingsSnapshot,
} from '@heliup/core';
import type { AircraftSession, EscDiscoveryStatus } from '@heliup/flows';
import {
  renderCardFooter,
  renderComponentRow,
  renderComponentTable,
  renderMachineHeader,
  renderTabBar,
} from './components.js';
import {
  button,
  el,
  formatDateTime,
  renderBatteryChip,
  renderRefreshIconButton,
  renderReleaseSelect,
  renderVersionCell,
} from './dom.js';
import { renderHistoryLayout } from './historyView.js';
import { copySources } from './copySources.js';
import {
  actionableChanges,
  activeTargetVersion,
  commitButtonState,
  defaultRelease,
  deviceLabel,
  deviceRowPresentation,
  escOverviewRows,
  historyItemsFor,
  isDevicePinned,
  planAircraftView,
  withTargetIntents,
  type AircraftTab,
  type DeviceActivity,
  type HistoryCompareMode,
  type HistoryFilter,
  type LiveRestoreDiff,
  type PendingEscUpdate,
  type RowStatus,
} from './state.js';

export interface AircraftViewProps {
  readonly aircraft: Aircraft;
  readonly connected: boolean;
  readonly liveDevices: ReadonlySet<DeviceId>;
  readonly activeTab: AircraftTab;
  readonly busy: boolean;
  readonly deviceActivity: DeviceActivity | undefined;
  readonly pendingEscUpdate: PendingEscUpdate | undefined;
  readonly manifest: ResolvedManifest;
  readonly baselines: readonly ResolvedBaseline[];
  readonly selectedBaseline: ResolvedBaseline | undefined;
  readonly registry: Registry | undefined;
  readonly liveSession: AircraftSession | undefined;
  readonly escDiscoveryStatus: EscDiscoveryStatus | undefined;
  readonly onSelectTab: (tab: AircraftTab) => void;
  readonly onApplyTemplate: (aircraftId: string, templateId: string) => Promise<void>;
  readonly onRenameAircraft: (aircraftId: string, name: string) => Promise<void>;
  readonly onConfigureDeviceTarget: (
    aircraft: Aircraft,
    deviceId: DeviceId,
    anchor: HTMLElement,
  ) => Promise<void>;
  readonly onUnpinDevice: (aircraft: Aircraft, deviceId: DeviceId) => Promise<void>;
  readonly onRunUpdate: (
    aircraft: Aircraft,
    targetBaseline: ResolvedBaseline | undefined,
  ) => Promise<void>;
  readonly onCancelPendingEscUpdate: () => void;
  readonly onConfirmPendingEscUpdate: (pending: PendingEscUpdate) => Promise<void>;
  readonly onScanEscs: () => Promise<void>;
  readonly onScanRx: () => Promise<void>;
  readonly onFlashRx: (aircraft: Aircraft) => Promise<void>;
  readonly onCopySettings: (aircraft: Aircraft) => Promise<void>;
  readonly selectedHistoryKey?: string | undefined;
  readonly historyFilter?: HistoryFilter;
  readonly historyCompareMode?: HistoryCompareMode;
  readonly historyShowRaw?: boolean;
  readonly liveRestoreDiff?: LiveRestoreDiff | undefined;
  readonly escPageBytes?: ReadonlyMap<string, Uint8Array>;
  readonly onSelectHistoryItem?: (key: string) => void;
  readonly onChangeHistoryFilter?: (filter: HistoryFilter) => void;
  readonly onChangeHistoryCompareMode?: (mode: HistoryCompareMode) => void;
  readonly onToggleHistoryRaw?: () => void;
  readonly onRenameHistoryEntry?: (
    machineId: string,
    entryId: string,
    note: string | undefined,
  ) => Promise<void>;
  readonly onCompareWithLive?: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
  readonly onRecordHistory: () => Promise<void>;
  readonly onExportSnapshot: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
  readonly onRestoreSnapshot: (aircraft: Aircraft, snap: SettingsSnapshot) => Promise<void>;
  readonly onRedetect: () => Promise<void>;
}

export function renderAircraftView(container: HTMLElement, props: AircraftViewProps): void {
  const {
    aircraft,
    connected,
    activeTab,
    busy,
    liveSession,
  } = props;

  // Header
  const subtitle: Node[] = [];
  if (aircraft.hardwareTarget !== undefined) {
    subtitle.push(el('span', 'mono', aircraft.hardwareTarget));
  } else if (aircraft.boardName !== undefined) {
    subtitle.push(el('span', 'mono', aircraft.boardName));
  }
  if (connected && liveSession !== undefined) {
    const batt = liveSession.batteryIfFresh();
    if (batt !== undefined && batt.voltage > 0) {
      subtitle.push(renderBatteryChip(batt.voltage, batt.cellCount));
    }
  } else if (!connected) {
    subtitle.push(el('span', 'app-chip', 'Offline'));
    if (aircraft.updatedAt !== undefined && aircraft.updatedAt !== '') {
      subtitle.push(el('span', 'app-snap-sub', `Last seen ${formatDateTime(aircraft.updatedAt)}`));
    }
  }
  container.append(
    renderMachineHeader({
      name: aircraft.name,
      disabled: busy,
      onRename: (next) => props.onRenameAircraft(aircraft.id, next),
      subtitle,
    }),
  );

  // Tabs
  container.append(
    renderTabBar({
      tabs: [
        ['overview', 'Overview'],
        ['history', 'History'],
      ],
      activeTab,
      onSelectTab: props.onSelectTab,
    }),
  );

  if (activeTab === 'overview') {
    renderAircraftOverview(container, props);
  } else {
    renderAircraftHistory(container, props);
  }
}

export function renderAircraftOverview(container: HTMLElement, props: AircraftViewProps): void {
  const {
    aircraft,
    connected,
    busy,
    deviceActivity,
    pendingEscUpdate,
    manifest,
    selectedBaseline,
    liveSession,
    escDiscoveryStatus,
  } = props;
  const previewAircraft =
    selectedBaseline !== undefined && selectedBaseline.id !== aircraft.appliedTemplate?.templateId
      ? withTargetIntents(aircraft, selectedBaseline)
      : aircraft;
  const fallback =
    selectedBaseline === undefined && previewAircraft.appliedTemplate === undefined
      ? defaultRelease(manifest)
      : undefined;

  const overviewBar = el('div', 'app-overview-bar');
  overviewBar.append(
    renderReleaseSelect({
      baselines: props.baselines,
      scope: 'aircraft',
      currentId: selectedBaseline?.id,
      fallbackId: defaultRelease(manifest)?.id,
      disabled: busy,
      onChange: (chosen) => props.onApplyTemplate(aircraft.id, chosen),
    }),
  );
  const overviewJob = planAircraftView({
    aircraft,
    manifest,
    ...(selectedBaseline !== undefined ? { targetBaseline: selectedBaseline } : {}),
    ...(connected && liveSession !== undefined ? { identity: liveSession.detect.identity } : {}),
    ...(props.registry !== undefined ? { registry: props.registry } : {}),
  });
  const planActionById = new Map(overviewJob.plan.actions.map((a) => [a.id, a]));
  const statusForRow = (
    deviceId: DeviceId,
    installed: string | undefined,
    target: string | undefined,
  ) =>
    deviceRowPresentation({
      installed,
      target,
      ...(planActionById.get(deviceId) !== undefined ? { action: planActionById.get(deviceId)! } : {}),
      live: props.liveDevices.has(deviceId),
    });
  const overviewBtn = commitButtonState(
    actionableChanges(overviewJob.plan),
    selectedBaseline?.id,
    aircraft.appliedTemplate?.templateId,
  );
  container.append(overviewBar);

  const card = el('div', 'app-card');
  const { table, tbody } = renderComponentTable();

  const renderConfigurableVersionCell = (
    deviceId: DeviceId,
    installed: string | undefined,
    target: string | undefined,
    status: RowStatus,
  ): HTMLTableCellElement => {
    const td = renderVersionCell(installed, target, status);
    td.classList.add('app-ver-clickable');
    td.title = 'Click to pin version or choose local .hex';
    if (isDevicePinned(aircraft, deviceId)) {
      const intent = intentFor(aircraft.intents, deviceId);
      const chip = el('span', 'app-ver-pin-chip');
      if (intent?.kind === 'library') {
        chip.title = `${intent.label} · sha256 ${intent.sha256.slice(0, 12)}`;
        chip.append(
          el('span', 'app-ver-pin-prefix', 'Local ·'),
          el('span', 'app-ver-pin-name', intent.label),
          el('span', 'app-ver-pin-hash mono', `(${intent.sha256.slice(0, 6)})`),
        );
      } else {
        chip.append(document.createTextNode('Pinned'));
      }
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'app-ver-pin-clear';
      clearBtn.textContent = '×';
      clearBtn.title = 'Follow Target release';
      clearBtn.setAttribute('aria-label', `Unpin ${deviceLabel(deviceId)}`);
      clearBtn.disabled = busy;
      clearBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!busy) void props.onUnpinDevice(aircraft, deviceId);
      });
      chip.append(clearBtn);
      td.append(chip);
    }
    td.addEventListener('click', () => {
      if (!busy) void props.onConfigureDeviceTarget(aircraft, deviceId, td);
    });
    return td;
  };

  // 1. Flight Controller
  const fcVer = aircraft.devices.fc?.version;
  const fcTarget = activeTargetVersion(previewAircraft.intents, 'fc', fcVer, fallback);
  const {
    status: fcStatus,
    displayInstalled: fcDisplayInstalled,
    displayTarget: fcDisplayTarget,
  } = statusForRow('fc', fcVer, fcTarget);
  const fcActionTd = el('td');
  const fcActions = el('div', 'app-row-actions');
  fcActions.append(
    renderRefreshIconButton({
      title: `Refresh ${deviceLabel('fc')}`,
      disabled: !connected || busy,
      onClick: props.onRedetect,
    }),
  );
  fcActionTd.append(fcActions);
  tbody.append(
    renderComponentRow({
      entityId: aircraft.id,
      deviceId: 'fc',
      label: deviceLabel('fc'),
      nameClassName: 'is-parent',
      status: fcStatus,
      versionCell: renderConfigurableVersionCell('fc', fcDisplayInstalled, fcDisplayTarget, fcStatus),
      deviceActivity,
      actionCell: fcActionTd,
    }),
  );

  // 2. ELRS Receiver (downstream of Flight Controller)
  const rxVer = aircraft.devices.rx?.version;
  const rxTarget = activeTargetVersion(previewAircraft.intents, 'rx', rxVer, fallback);
  const { status: rxStatus, displayTarget: rxDisplayTarget } = statusForRow('rx', rxVer, rxTarget);
  const rxActionTd = el('td');
  const rxActions = el('div', 'app-row-actions');
  if (rxVer === undefined) {
    rxActions.append(
      button('Scan', {
        className: 'app-btn sm',
        disabled: !connected || busy,
        title: `Scan ${deviceLabel('rx')}`,
        onClick: props.onScanRx,
      }),
    );
  } else {
    rxActions.append(
      renderRefreshIconButton({
        title: `Refresh ${deviceLabel('rx')}`,
        disabled: !connected || busy,
        onClick: props.onScanRx,
      }),
    );
  }
  rxActionTd.append(rxActions);

  tbody.append(
    renderComponentRow({
      entityId: aircraft.id,
      deviceId: 'rx',
      label: deviceLabel('rx'),
      nameClassName: 'is-child',
      status: rxStatus,
      versionCell: renderVersionCell(rxVer, rxDisplayTarget, rxStatus),
      deviceActivity,
      actionCell: rxActionTd,
    }),
  );

  // 3. ESCs (downstream of Flight Controller)
  const escEntries = escOverviewRows(aircraft);
  for (let idx = 0; idx < escEntries.length; idx += 1) {
    const entry = escEntries[idx]!;
    const target = activeTargetVersion(previewAircraft.intents, entry.id, entry.version, fallback);
    const {
      status: st,
      displayInstalled: escDisplayInstalled,
      displayTarget,
    } = statusForRow(entry.id, entry.version, target);

    const statusLabel =
      entry.version === undefined &&
      liveSession?.aircraftId === aircraft.id &&
      escDiscoveryStatus === 'needs-battery'
        ? 'Needs battery'
        : st.label;

    const allEscsScanned = escEntries.every((e) => e.version !== undefined);
    const actionTd = el('td');
    if (entry.version === undefined) {
      const actions = el('div', 'app-row-actions');
      actions.append(
        button('Scan', {
          className: 'app-btn sm',
          disabled: !connected || busy,
          title: 'Requires a connected flight battery',
          onClick: props.onScanEscs,
        }),
      );
      actionTd.append(actions);
    } else if (idx === 0) {
      const actions = el(
        'div',
        allEscsScanned && escEntries.length > 1
          ? 'app-row-actions app-esc-group-overlay'
          : 'app-row-actions',
      );
      if (allEscsScanned && escEntries.length > 1) {
        actionTd.className = 'app-esc-group-anchor';
        actions.style.height = `${escEntries.length * 100}%`;
      }
      actions.append(
        renderRefreshIconButton({
          title: 'Refresh all ESCs (requires flight battery)',
          disabled: !connected || busy,
          onClick: props.onScanEscs,
        }),
      );
      actionTd.append(actions);
    }

    tbody.append(
      renderComponentRow({
        entityId: aircraft.id,
        deviceId: entry.id,
        label: entry.label,
        nameClassName: idx === escEntries.length - 1 ? 'is-child is-last-child' : 'is-child',
        status: st,
        statusLabel,
        versionCell: renderConfigurableVersionCell(entry.id, escDisplayInstalled, displayTarget, st),
        deviceActivity,
        actionCell: actionTd,
      }),
    );
  }

  card.append(table);

  const hasPendingEscConfirm =
    pendingEscUpdate !== undefined && pendingEscUpdate.aircraftId === aircraft.id;
  // Absent, not disabled, until there is a connected target and a source to copy.
  const copyButtons =
    connected && copySources(props.registry?.listAircraft() ?? [], aircraft.id).length > 0
      ? [
          button('Copy settings from…', {
            className: 'app-btn',
            disabled: busy,
            onClick: () => props.onCopySettings(aircraft),
          }),
        ]
      : [];

  if (hasPendingEscConfirm) {
    const confirmActions = el('div', 'app-inline-confirm-actions');
    confirmActions.append(
      button('Cancel', {
        className: 'app-btn sm',
        disabled: busy,
        onClick: props.onCancelPendingEscUpdate,
      }),
      button('Flash ESCs', {
        className: 'app-btn primary sm',
        disabled: busy,
        onClick: () => props.onConfirmPendingEscUpdate(pendingEscUpdate),
      }),
    );
    card.append(
      renderCardFooter({
        className: 'is-confirm',
        role: 'alert',
        children: [el('span', 'app-inline-confirm-text', pendingEscUpdate.warning), confirmActions],
      }),
    );
  } else if (overviewBtn.kind === 'update' || overviewBtn.kind === 'apply') {
    card.append(
      renderCardFooter({
        children: [
          ...copyButtons,
          button(overviewBtn.label, {
            className: 'app-btn primary',
            disabled: !connected || busy,
            title: connected ? undefined : 'Connect the aircraft to update',
            onClick: () => props.onRunUpdate(aircraft, selectedBaseline),
          }),
        ],
      }),
    );
  } else {
    card.append(
      renderCardFooter({
        children: [
          ...copyButtons,
          button('Up to date', {
            className: 'app-btn',
            disabled: true,
            onClick: () => undefined,
          }),
        ],
      }),
    );
  }
  container.append(card);

  // Compact collapsible hardware identity strip
  const identity = connected ? liveSession?.detect.identity : undefined;
  const uidText = identity?.uid ?? aircraft.stm32Uid ?? '—';
  const boardText = identity?.boardName ?? aircraft.boardName ?? aircraft.hardwareTarget ?? '—';
  const buildText =
    identity?.build !== undefined
      ? [identity.build.date, identity.build.gitRevision].filter(Boolean).join(' · ')
      : undefined;
  const previewParts = [
    boardText !== '—' ? boardText : undefined,
    uidText !== '—' ? `${uidText.slice(0, 8)}…` : undefined,
  ].filter((part): part is string => part !== undefined);

  const details = el('details', 'app-hw-details');
  const summary = el('summary', 'app-hw-summary');
  summary.append(el('span', 'app-hw-summary-label', 'Hardware details'));
  if (previewParts.length > 0) {
    summary.append(el('span', 'app-hw-summary-preview mono', previewParts.join(' · ')));
  }
  details.append(summary);

  const kv = el('dl', 'app-kv app-hw-kv');
  const rows: Array<[string, string]> = [
    ['STM32 UID', uidText],
    ['Board', boardText],
    ['Build', buildText || '—'],
    ['MSP API', identity?.apiVersion ?? '—'],
  ];
  for (const [k, v] of rows) {
    kv.append(el('dt', undefined, k), el('dd', undefined, v));
  }
  details.append(kv);
  container.append(details);
}

export function renderAircraftHistory(container: HTMLElement, props: AircraftViewProps): void {
  const { aircraft, connected, busy, registry } = props;
  const items = historyItemsFor(aircraft, registry);

  renderHistoryLayout(container, {
    targetId: aircraft.id,
    kind: 'aircraft',
    connected,
    busy,
    deviceActivity: props.deviceActivity,
    onRecord: props.onRecordHistory,
    items,
    selectedKey: props.selectedHistoryKey,
    onSelectItem: props.onSelectHistoryItem ?? (() => undefined),
    filter: props.historyFilter ?? 'all',
    onChangeFilter: props.onChangeHistoryFilter ?? (() => undefined),
    compareMode: props.historyCompareMode ?? 'previous',
    onChangeCompareMode: props.onChangeHistoryCompareMode ?? (() => undefined),
    showRaw: props.historyShowRaw ?? false,
    onToggleRaw: props.onToggleHistoryRaw ?? (() => undefined),
    aircraft,
    registry,
    ...(props.liveRestoreDiff !== undefined ? { liveRestoreDiff: props.liveRestoreDiff } : {}),
    ...(props.escPageBytes !== undefined ? { escPageBytes: props.escPageBytes } : {}),
    onRenameEntry: props.onRenameHistoryEntry ?? (async () => undefined),
    onExportSnapshot: props.onExportSnapshot,
    onRestoreSnapshot: props.onRestoreSnapshot,
    ...(props.onCompareWithLive !== undefined ? { onCompareWithLive: props.onCompareWithLive } : {}),
  });
}
