// SPDX-License-Identifier: GPL-3.0-only

import type { DeviceId, Radio, Registry, ResolvedBaseline, ResolvedManifest } from '@heliup/core';
import { canMountSdCard } from '../radio/fsVolume.js';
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
  hasSerialApi,
  hasWebUsb,
  renderRefreshIconButton,
  renderReleaseSelect,
  renderVersionCell,
} from './dom.js';
import { renderHistoryLayout } from './historyView.js';
import {
  activeTargetVersion,
  defaultRelease,
  deviceLabel,
  deviceRowPresentation,
  effectiveRadioBaseline,
  firmwareFamilyLabel,
  radioHistoryItemsFor,
  rowNeedsChange,
  safeCompareVersion,
  type DeviceActivity,
  type HistoryFilter,
  type RadioTab,
  type RadioUsbMode,
} from './state.js';

export interface RadioViewProps {
  readonly radio: Radio;
  readonly sdMounted: boolean;
  readonly liveDevices?: ReadonlySet<DeviceId>;
  readonly activeMode?: RadioUsbMode;
  readonly activeTab?: RadioTab;
  readonly busy: boolean;
  readonly deviceActivity: DeviceActivity | undefined;
  readonly manifest: ResolvedManifest;
  readonly baselines: readonly ResolvedBaseline[];
  readonly registry?: Registry | undefined;
  readonly selectedHistoryKey?: string | undefined;
  readonly historyFilter?: HistoryFilter;
  readonly onSelectTab?: (tab: RadioTab) => void;
  readonly onSelectHistoryItem?: (key: string) => void;
  readonly onChangeHistoryFilter?: (filter: HistoryFilter) => void;
  readonly onRenameHistoryEntry?: (
    machineId: string,
    entryId: string,
    note: string | undefined,
  ) => Promise<void>;
  readonly onApplyTemplate: (radioId: string, templateId: string) => Promise<void>;
  readonly onRenameRadio: (radioId: string, name: string) => Promise<void>;
  readonly onOpenSd: () => Promise<void>;
  readonly onBackupSd?: (radio: Radio) => Promise<void>;
  readonly onFlashFw?: (radio: Radio) => Promise<void>;
  readonly onSyncLua: (radio: Radio) => Promise<void>;
  readonly onScanRf: () => Promise<void>;
  readonly onFlashRf: (radio: Radio) => Promise<void>;
}

export function renderRadioView(container: HTMLElement, props: RadioViewProps): void {
  const { radio, sdMounted, busy, deviceActivity, manifest, baselines } = props;
  const liveDevices: ReadonlySet<DeviceId> = props.liveDevices ?? new Set();
  const rfLive = liveDevices.has('rf');
  const activeMode = props.activeMode ?? 'sd';
  const activeTab = props.activeTab ?? 'overview';

  const subtitle: Node[] = [];
  if (sdMounted) subtitle.push(el('span', 'app-chip ok', 'SD mounted'));
  if (rfLive) subtitle.push(el('span', 'app-chip ok', 'Serial connected'));
  container.append(
    renderMachineHeader({
      name: radio.name,
      disabled: busy,
      onRename: (next) => props.onRenameRadio(radio.id, next),
      subtitle,
    }),
  );

  // Tabs matching Aircraft
  container.append(
    renderTabBar({
      tabs: [
        ['overview', 'Overview'],
        ['history', 'History'],
      ],
      activeTab,
      onSelectTab: (tab) => props.onSelectTab?.(tab),
    }),
  );

  if (activeTab === 'history') {
    const items = radioHistoryItemsFor(radio, props.registry);
    renderHistoryLayout(container, {
      targetId: radio.id,
      kind: 'radio',
      connected: sdMounted,
      busy,
      deviceActivity,
      items,
      selectedKey: props.selectedHistoryKey,
      onSelectItem: props.onSelectHistoryItem ?? (() => undefined),
      filter: props.historyFilter ?? 'all',
      onChangeFilter: props.onChangeHistoryFilter ?? (() => undefined),
      compareMode: 'previous',
      onChangeCompareMode: () => undefined,
      showRaw: false,
      onToggleRaw: () => undefined,
      registry: props.registry,
      onRenameEntry: props.onRenameHistoryEntry ?? (async () => undefined),
    });
    return;
  }

  const fallback = radio.appliedTemplate === undefined ? defaultRelease(manifest) : undefined;
  const effectiveRelease = effectiveRadioBaseline(radio, manifest);

  const overviewBar = el('div', 'app-overview-bar');
  overviewBar.append(
    renderReleaseSelect({
      baselines,
      scope: activeMode === 'sd' ? 'radio-sd' : 'radio-rf',
      currentId: effectiveRelease?.id,
      fallbackId: defaultRelease(manifest)?.id,
      activeId: radio.appliedTemplate?.templateId,
      disabled: busy,
      onChange: (chosen) => props.onApplyTemplate(radio.id, chosen),
    }),
  );
  container.append(overviewBar);

  const makeModeHead = (
    title: string,
    chipLabel: string,
    chipOk: boolean,
  ): { head: HTMLDivElement; actions: HTMLDivElement } => {
    const head = el('div', 'app-card-head');
    const headLeft = el('div', 'app-card-head-left');
    headLeft.append(
      el('span', 'app-card-title', title),
      el('span', `app-chip${chipOk ? ' ok' : ''}`, chipLabel),
    );
    const actions = el('div', 'app-card-head-actions');
    head.append(headLeft, actions);
    return { head, actions };
  };

  const actionVerb = (
    installed: string | undefined,
    target: string | undefined,
  ): 'Update' | 'Apply' => {
    if (installed === undefined || target === undefined) return 'Update';
    const cmp = safeCompareVersion(installed, target);
    return cmp !== undefined && cmp < 0 ? 'Update' : 'Apply';
  };

  if (activeMode === 'sd') {
    // Sub-view 1: USB Storage · SD Card (files only: Rotorflight Lua + SD Backup)
    const sdCard = el('div', 'app-card');
    sdCard.dataset.radioMode = 'sd';
    const { head: sdHead } = makeModeHead(
      'USB Storage · SD Card',
      sdMounted ? 'Mounted' : 'Not mounted',
      sdMounted,
    );
    sdCard.append(sdHead);

    const { table: sdTable, tbody: sdTbody } = renderComponentTable();

    // sd (Lua)
    const sdVer = radio.devices.sd?.version;
    const sdTarget = activeTargetVersion(radio.intents, 'sd', sdVer, fallback);
    const { status: sdStatus } = deviceRowPresentation({
      installed: sdVer,
      target: sdTarget,
      live: liveDevices.has('sd'),
    });
    sdTbody.append(
      renderComponentRow({
        entityId: radio.id,
        deviceId: 'sd',
        label: `${deviceLabel('sd')} (${firmwareFamilyLabel('sd')})`,
        status: sdStatus,
        versionCell: renderVersionCell(sdVer, sdTarget, sdStatus),
        deviceActivity,
      }),
    );
    sdCard.append(sdTable);

    const sdFooterChildren: Node[] = [];
    if (!sdMounted) {
      sdFooterChildren.push(
        button('Open SD', {
          className: 'app-btn primary',
          disabled: busy || !canMountSdCard(),
          onClick: props.onOpenSd,
        }),
      );
    } else {
      if (props.onBackupSd !== undefined) {
        sdFooterChildren.push(
          button('Backup SD', {
            className: 'app-btn sm',
            disabled: busy,
            onClick: () => props.onBackupSd!(radio),
          }),
        );
      }
      if (sdTarget !== undefined && sdStatus.kind !== 'up-to-date') {
        sdFooterChildren.push(
          button(actionVerb(sdVer, sdTarget), {
            className: 'app-btn primary',
            disabled: busy,
            onClick: () => props.onSyncLua(radio),
          }),
        );
      } else if (sdStatus.kind === 'up-to-date') {
        sdFooterChildren.push(
          button('Up to date', {
            className: 'app-btn',
            disabled: true,
            onClick: () => undefined,
          }),
        );
      }
    }
    if (sdFooterChildren.length > 0) {
      sdCard.append(renderCardFooter({ children: sdFooterChildren }));
    }
    container.append(sdCard);
    return;
  }

  // Sub-view 2: Firmware & RF (EdgeTX over DFU + Internal RF over USB Serial)
  const rfCard = el('div', 'app-card');
  rfCard.dataset.radioMode = 'rf';
  const { head: rfHead, actions: rfHeadActions } = makeModeHead(
    'USB Serial & DFU · Firmware & RF',
    rfLive ? 'Connected' : 'Not connected',
    rfLive,
  );
  if (sdMounted) {
    rfHeadActions.append(el('span', 'app-card-hint', 'Eject SD and switch radio to USB Serial or DFU'));
  }
  rfCard.append(rfHead);

  const { table: rfTable, tbody: rfTbody } = renderComponentTable();

  // fw (EdgeTX)
  const fwVer = radio.devices.fw?.version;
  const edgetxSpec = effectiveRelease?.def.components.edgetx;
  const edgetxFallback =
    typeof edgetxSpec === 'string'
      ? edgetxSpec
      : edgetxSpec?.recommended ?? edgetxSpec?.compatible;
  const fwTarget =
    activeTargetVersion(radio.intents, 'fw', fwVer, fallback) ??
    edgetxFallback ??
    '>=2.10';
  const { status: fwStatus } = deviceRowPresentation({
    installed: fwVer,
    target: fwTarget,
    live: liveDevices.has('fw'),
  });
  const hasEdgeTxArtifact = effectiveRelease?.artifactFor('edgetx', 'radio-fw') !== undefined;
  const canFlashFw =
    rowNeedsChange(fwStatus) &&
    hasEdgeTxArtifact &&
    hasWebUsb() &&
    props.onFlashFw !== undefined;
  const fwActionsTd = el('td');
  if (canFlashFw) {
    const fwActions = el('div', 'app-row-actions');
    fwActions.append(
      button('Flash (DFU)', {
        className: 'app-btn sm',
        disabled: busy,
        onClick: () => props.onFlashFw!(radio),
      }),
    );
    fwActionsTd.append(fwActions);
  }
  rfTbody.append(
    renderComponentRow({
      entityId: radio.id,
      deviceId: 'fw',
      label: deviceLabel('fw'),
      status: fwStatus,
      versionCell: renderVersionCell(fwVer, fwTarget, fwStatus),
      deviceActivity,
      actionCell: fwActionsTd,
    }),
  );

  // rf (Internal RF Module)
  const rfVer = radio.devices.rf?.version;
  const rfTarget = activeTargetVersion(radio.intents, 'rf', rfVer, fallback);
  const { status: rfStatus } = deviceRowPresentation({
    installed: rfVer,
    target: rfTarget,
    live: rfLive,
  });
  const rfActionsTd = el('td');
  const rfActions = el('div', 'app-row-actions');
  if (rfVer === undefined) {
    rfActions.append(
      button('Scan', {
        className: 'app-btn sm',
        disabled: busy || !hasSerialApi(),
        onClick: props.onScanRf,
      }),
    );
  } else {
    rfActions.append(
      renderRefreshIconButton({
        title: `Refresh ${deviceLabel('rf')}`,
        disabled: busy || !hasSerialApi(),
        onClick: props.onScanRf,
      }),
    );
  }
  rfActionsTd.append(rfActions);
  rfTbody.append(
    renderComponentRow({
      entityId: radio.id,
      deviceId: 'rf',
      label: deviceLabel('rf'),
      status: rfStatus,
      versionCell: renderVersionCell(rfVer, rfTarget, rfStatus),
      deviceActivity,
      actionCell: rfActionsTd,
    }),
  );
  rfCard.append(rfTable);

  const rfFooterChildren: Node[] = [];
  const rfNeedsUpdate = rowNeedsChange(rfStatus);
  const fwUpToDate = fwStatus.kind === 'up-to-date';
  const rfUpToDate = rfStatus.kind === 'up-to-date';
  if (rfNeedsUpdate) {
    rfFooterChildren.push(
      button(actionVerb(rfVer, rfTarget), {
        className: 'app-btn primary',
        disabled: busy || !hasSerialApi(),
        onClick: () => props.onFlashRf(radio),
      }),
    );
  } else if (canFlashFw) {
    rfFooterChildren.push(
      button(`Flash ${firmwareFamilyLabel('fw')} (DFU)`, {
        className: 'app-btn primary',
        disabled: busy,
        onClick: () => props.onFlashFw!(radio),
      }),
    );
  } else if (fwUpToDate && rfUpToDate) {
    rfFooterChildren.push(
      button('Up to date', {
        className: 'app-btn',
        disabled: true,
        onClick: () => undefined,
      }),
    );
  }
  if (rfFooterChildren.length > 0) {
    rfCard.append(renderCardFooter({ children: rfFooterChildren }));
  }
  container.append(rfCard);
}
