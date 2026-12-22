// SPDX-License-Identifier: GPL-3.0-only

import { Registry, loadManifest, type Aircraft, type DeviceId, type Radio } from '@heliup/core';
import {
  JournalEscBackupStore,
  LinkSession,
  type AircraftSession,
  type EscDiscoveryStatus,
  type RadioMount,
} from '@heliup/flows';
import { parseMigrationRules } from '@heliup/upstream';
import manifestJson from '@heliup/manifest/data/manifest.json';
import migrationsJson from '@heliup/manifest/data/migrations.json';
import { canMountSdCard } from '../radio/fsVolume.js';
import { IdbByteStore } from '../registry/byteStore.js';
import { IdbDeviceReadingsStore } from '../registry/deviceReadings.js';
import { IdbEscBackupStore } from '../registry/escBackups.js';
import { IdbRegistryStore } from '../registry/idbStore.js';
import { nextTheme, readTheme, storeTheme, type Theme } from '../state/theme.js';
import type { WebSerialTransport } from '../transport/webserial.js';
import { applyTheme } from '../ui/theme.js';
import { createAppActions, type NoticeTone } from './actions.js';
import { renderAircraftView } from './aircraftView.js';
import { button, el, errorMessage, hasSerialApi, updateRowBusy } from './dom.js';
import { renderRadioView } from './radioView.js';
import {
  IDLE_BUSY,
  activityLabel,
  activityMatchesRow,
  busyActivity,
  computeAircraftLiveDevices,
  deviceLabel,
  effectiveAircraftBaseline,
  historyItemsFor,
  orderedBaselines,
  snapshotEscSettingEntries,
  type AircraftTab,
  type BusyState,
  type HistoryCompareMode,
  type HistoryFilter,
  type LiveRestoreDiff,
  type PendingEscUpdate,
  type RadioTab,
  type RadioUsbMode,
  type Selection,
} from './state.js';
import {
  formatLogLine,
  logFields,
  logStamp,
  type LogEntry,
  type LogLevel,
  type LogSource,
} from './log.js';
import { IdbLogStore, LOG_LIMIT } from '../registry/logStore.js';

interface Notice {
  readonly text: string;
  readonly tone: NoticeTone;
}

const manifest = loadManifest(manifestJson);
const migrationRules = parseMigrationRules(migrationsJson);
const baselines = orderedBaselines(manifest);

/** Mount the heliup web app into `root`. */
export async function mountApp(root: HTMLElement): Promise<void> {
  const registryPromise = Registry.open(new IdbRegistryStore(), { manifest });
  const readingsStore = new IdbDeviceReadingsStore();
  const objectStore = new IdbByteStore();
  const escBackups = new JournalEscBackupStore({
    registry: () => registryPromise,
    bytes: objectStore,
    legacy: new IdbEscBackupStore(),
    onLog: (m) => {
      console.warn(`[heliup] ${m}`);
      log('esc', m, 'warn');
    },
  });
  const session = new LinkSession<WebSerialTransport>();

  let registry: Registry | undefined;
  let liveSession: AircraftSession | undefined;
  let escDiscoveryStatus: EscDiscoveryStatus | undefined;
  let radioMount: RadioMount | undefined;
  const EMPTY_LIVE_DEVICES: ReadonlySet<DeviceId> = new Set<DeviceId>();
  const liveDevices = new Map<string, Set<DeviceId>>();
  function liveDevicesFor(machineId: string): ReadonlySet<DeviceId> {
    return liveDevices.get(machineId) ?? EMPTY_LIVE_DEVICES;
  }
  function setDeviceLive(machineId: string, deviceId: DeviceId, live: boolean): void {
    let set = liveDevices.get(machineId);
    if (live) {
      if (set === undefined) {
        set = new Set<DeviceId>();
        liveDevices.set(machineId, set);
      }
      set.add(deviceId);
    } else if (set !== undefined) {
      set.delete(deviceId);
      if (set.size === 0) liveDevices.delete(machineId);
    }
  }
  function clearDeviceLive(deviceId?: DeviceId): void {
    if (deviceId === undefined) {
      liveDevices.clear();
      return;
    }
    for (const [machineId, set] of liveDevices) {
      set.delete(deviceId);
      if (set.size === 0) liveDevices.delete(machineId);
    }
  }
  function clearMachineLiveDevices(machineId: string): void {
    liveDevices.delete(machineId);
  }
  function syncAircraftLiveDevices(): void {
    // Remove previous aircraft device liveness before recomputing from current session.
    clearDeviceLive('fc');
    clearDeviceLive('esc');
    clearDeviceLive('rx');
    for (const [machineId, set] of liveDevices) {
      for (const id of [...set]) {
        if (id.startsWith('esc-')) set.delete(id);
      }
      if (set.size === 0) liveDevices.delete(machineId);
    }
    if (liveSession === undefined || !session.isLive) return;
    const ac =
      registry?.listAircraft().find((a) => a.id === liveSession!.aircraftId) ??
      liveSession.detect.aircraft;
    const active = computeAircraftLiveDevices(ac, session.isLive, liveSession, escDiscoveryStatus);
    if (active.size > 0) {
      let set = liveDevices.get(ac.id);
      if (set === undefined) {
        set = new Set<DeviceId>();
        liveDevices.set(ac.id, set);
      }
      for (const id of active) set.add(id);
    }
  }
  let selection: Selection | undefined;
  let activeTab: AircraftTab = 'overview';
  let radioTab: RadioTab = 'overview';
  let activeRadioMode: RadioUsbMode = 'sd';
  const historyFilters: Record<'aircraft' | 'radio', HistoryFilter> = {
    aircraft: 'all',
    radio: 'all',
  };
  let historyCompareMode: HistoryCompareMode = 'previous';
  let historyShowRaw = false;
  let liveRestoreDiff: LiveRestoreDiff | undefined;
  const selectedHistoryKeys = new Map<string, string>();
  const escPageBytesCache = new Map<string, Uint8Array>();
  const loadingEscHashes = new Set<string>();
  const missingEscHashes = new Set<string>();
  let consoleOpen = false;
  let sidebarOpen = false;
  let busyState: BusyState = IDLE_BUSY;
  let pendingEscUpdate: PendingEscUpdate | undefined;
  let notice: Notice | undefined;
  let theme: Theme = readTheme(globalThis.localStorage);
  const logs: LogEntry[] = [];
  const logStore = typeof indexedDB === 'undefined' ? undefined : new IdbLogStore();
  let logUnsaved = false;

  // ------------------------------------------------------------------ skeleton

  const menuBtn = el('button', 'app-menu-btn', '☰');
  menuBtn.type = 'button';
  menuBtn.setAttribute('aria-label', 'Toggle sidebar');

  const brand = el('div', 'app-brand');
  const mark = el('span', 'app-brand-mark', 'H');
  mark.setAttribute('aria-hidden', 'true');
  brand.append(mark, document.createTextNode('heliup'));

  const sep = el('span', 'app-topbar-sep');
  const connSlot = el('div', 'app-conn');
  const topSpacer = el('div', 'app-topbar-spacer');
  const busySlot = el('div', 'app-busy-indicator');
  busySlot.hidden = true;

  const consoleToggleBtn = button('Console', {
    className: 'app-btn ghost sm',
    onClick: () => {
      consoleOpen = !consoleOpen;
      if (consoleOpen) renderConsoleBody();
      renderChrome();
    },
  });

  const themeBtn = button('', {
    className: 'app-btn ghost sm',
    onClick: () => {
      theme = nextTheme(theme);
      storeTheme(globalThis.localStorage, theme);
      applyTheme(theme, themeBtn);
    },
  });

  const topActions = el('div', 'app-topbar-actions');
  topActions.append(busySlot, consoleToggleBtn, themeBtn);

  const topbar = el('header', 'app-topbar');
  topbar.append(menuBtn, brand, sep, connSlot, topSpacer, topActions);

  const sidebar = el('aside', 'app-sidebar');
  const backdrop = el('div', 'app-sidebar-backdrop');
  const main = el('main', 'app-main');
  const canvas = el('div', 'app-canvas');
  main.append(canvas);

  const consoleDrawer = el('section', 'app-console');
  consoleDrawer.setAttribute('aria-label', 'Console');
  const consoleBar = el('div', 'app-console-bar');
  const consoleTitle = el('span', 'app-console-title', 'Console');
  const consoleActions = el('div', 'app-console-actions');
  const consoleBody = el('div', 'app-console-body');

  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  const copyBtn = button('Copy', {
    className: 'app-btn ghost sm',
    onClick: async () => {
      const text = logs.map(formatLogLine).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied';
        if (copyResetTimer !== undefined) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          copyBtn.textContent = 'Copy';
          copyResetTimer = undefined;
        }, 1500);
      } catch (error) {
        log('app', `clipboard copy failed: ${errorMessage(error)}`, 'warn');
        setNotice('Copy failed', 'error');
      }
    },
  });
  const clearBtn = button('Clear', {
    className: 'app-btn ghost sm',
    onClick: () => {
      logs.length = 0;
      logStore?.clear().catch(reportUnsavedLog);
      renderConsoleBody();
    },
  });
  const closeConsoleBtn = button('Close', {
    className: 'app-btn ghost sm',
    onClick: () => {
      consoleOpen = false;
      renderChrome();
    },
  });
  consoleActions.append(copyBtn, clearBtn, closeConsoleBtn);
  consoleBar.append(consoleTitle, consoleActions);
  consoleDrawer.append(consoleBar, consoleBody);

  menuBtn.addEventListener('click', () => {
    sidebarOpen = !sidebarOpen;
    root.classList.toggle('sidebar-open', sidebarOpen);
  });
  backdrop.addEventListener('click', () => {
    sidebarOpen = false;
    root.classList.remove('sidebar-open');
  });

  root.replaceChildren(topbar, sidebar, backdrop, main, consoleDrawer);
  applyTheme(theme, themeBtn);

  // ------------------------------------------------------------------ helpers

  function log(source: LogSource, message: string, level: LogLevel = 'info'): void {
    const subject =
      source === 'app'
        ? undefined
        : source === 'fw' || source === 'sd' || source === 'rf'
          ? radioMount?.radio.name
          : registry?.listAircraft().find((a) => a.id === liveSession?.aircraftId)?.name;
    const entry: LogEntry = {
      at: Date.now(),
      source,
      level,
      message,
      ...(subject !== undefined ? { subject } : {}),
    };
    logs.push(entry);
    if (logs.length > LOG_LIMIT) logs.shift();
    logStore?.append(entry).catch(reportUnsavedLog);
    if (consoleOpen) renderConsoleBody();
  }

  /** Said once, on screen only: a line about saving cannot itself be saved. */
  function reportUnsavedLog(error: unknown): void {
    if (logUnsaved) return;
    logUnsaved = true;
    logs.push({
      at: Date.now(),
      source: 'app',
      level: 'warn',
      message: `the console is not being saved: ${errorMessage(error)}`,
    });
    if (consoleOpen) renderConsoleBody();
  }

  function isBusy(): boolean {
    return busyState.kind !== 'idle';
  }

  function setBusyState(next: BusyState): void {
    const hadNotice = notice !== undefined;
    const prev = busyState;
    if (next.kind !== 'idle' && hadNotice) {
      notice = undefined;
    }
    busyState = next;

    if (
      next.kind === 'device' &&
      prev.kind === 'device' &&
      !hadNotice &&
      prev.activity.targetId === next.activity.targetId &&
      prev.activity.deviceId === next.activity.deviceId
    ) {
      // Fast in-place DOM update so the CSS spinner animation never resets,
      // and never rebuild the DOM on a progress tick for the same
      // (targetId, deviceId) even when the user is on another tab or aircraft.
      const sel = currentSelection();
      if (sel !== undefined && sel.id === next.activity.targetId) {
        const rows = canvas.querySelectorAll('tr[data-device-id]');
        for (const row of rows) {
          const rowId = row.getAttribute('data-device-id') as DeviceId | null;
          if (rowId === null || !activityMatchesRow(next.activity, sel.id, rowId)) continue;
          const cell = row.querySelector('[data-status-cell="true"]');
          const busyEl = cell?.querySelector('.app-row-busy');
          if (busyEl === null || busyEl === undefined) continue;
          updateRowBusy(busyEl, activityLabel(next.activity.phase), next.activity.percent);
        }
        const historyBusyEls = canvas.querySelectorAll('[data-history-busy="true"] .app-row-busy');
        for (const busyEl of historyBusyEls) {
          updateRowBusy(busyEl, activityLabel(next.activity.phase), next.activity.percent);
        }
      }
      return;
    }

    if (next.kind === 'global' && prev.kind === 'global' && !hadNotice) {
      renderChrome();
      return;
    }

    renderChrome();
    renderSidebar();
    renderMain();
  }

  function setPendingEscUpdate(pending: PendingEscUpdate | undefined): void {
    pendingEscUpdate = pending;
    if (pending !== undefined) activeTab = 'overview';
    renderMain();
  }

  function selectTab(tab: AircraftTab): void {
    activeTab = tab;
    pendingEscUpdate = undefined;
    renderMain();
  }

  function setNotice(text: string | undefined, tone: NoticeTone = 'info'): void {
    notice = text !== undefined ? { text, tone } : undefined;
    renderMain();
  }

  function listSortedAircraft(): readonly Aircraft[] {
    if (registry === undefined) return [];
    return [...registry.listAircraft()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function listSortedRadios(): readonly Radio[] {
    if (registry === undefined) return [];
    return [...registry.listRadios()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function currentSelection(): Selection | undefined {
    if (registry === undefined) return selection;
    if (selection !== undefined) {
      const exists =
        selection.kind === 'aircraft'
          ? registry.listAircraft().some((a) => a.id === selection!.id)
          : registry.listRadios().some((r) => r.id === selection!.id);
      if (exists) return selection;
      selection = undefined;
    }
    if (liveSession !== undefined) {
      selection = { kind: 'aircraft', id: liveSession.aircraftId };
    }
    return selection;
  }

  function selectedAircraft(): Aircraft | undefined {
    const sel = currentSelection();
    if (sel?.kind !== 'aircraft' || registry === undefined) return undefined;
    return registry.listAircraft().find((a) => a.id === sel.id);
  }

  function selectedRadio(): Radio | undefined {
    const sel = currentSelection();
    if (sel?.kind !== 'radio' || registry === undefined) return undefined;
    return registry.listRadios().find((r) => r.id === sel.id);
  }

  function isAircraftConnected(aircraftId: string): boolean {
    return session.isLive && liveSession?.aircraftId === aircraftId;
  }

  function renderAll(): void {
    renderChrome();
    renderSidebar();
    renderMain();
    if (consoleOpen) renderConsoleBody();
  }

  const actions = createAppActions({
    manifest,
    migrationRules,
    registryPromise,
    readingsStore,
    byteStore: objectStore,
    escBackups,
    session,
    getLiveSession: () => liveSession,
    setLiveSession: (value) => {
      liveSession = value;
      syncAircraftLiveDevices();
    },
    setRegistry: (value) => {
      registry = value;
      syncAircraftLiveDevices();
    },
    setEscDiscoveryStatus: (value) => {
      escDiscoveryStatus = value;
      syncAircraftLiveDevices();
    },
    getRadioMount: () => radioMount,
    setRadioMount: (value) => {
      radioMount = value;
      clearDeviceLive('sd');
      clearDeviceLive('fw');
      if (value !== undefined) {
        setDeviceLive(value.radio.id, 'sd', true);
        if (value.radio.devices.fw?.version !== undefined) {
          setDeviceLive(value.radio.id, 'fw', true);
        }
      }
    },
    setDeviceLive,
    clearDeviceLive,
    clearMachineLiveDevices,
    getSelection: () => currentSelection(),
    setSelection: (value) => {
      selection = value;
    },
    setRadioMode: (mode) => {
      activeRadioMode = mode;
    },
    selectTab,
    selectRadioTab: (tab) => {
      radioTab = tab;
    },
    log,
    setBusyState,
    setPendingEscUpdate,
    setLiveRestoreDiff: (diff) => {
      liveRestoreDiff = diff;
      if (diff !== undefined) historyCompareMode = 'live';
    },
    setNotice,
    clearNotice: () => {
      notice = undefined;
    },
    renderAll,
    renderMain,
    renderChrome,
  });

  // ------------------------------------------------------------------- chrome

  function renderChrome(): void {
    root.classList.toggle('console-open', consoleOpen);
    root.classList.toggle('sidebar-open', sidebarOpen);
    consoleToggleBtn.classList.toggle('is-active', consoleOpen);
    consoleToggleBtn.setAttribute('aria-expanded', String(consoleOpen));

    if (busyState.kind === 'global') {
      busySlot.hidden = false;
      // Update the text in place so the spinner animation is not restarted
      // by every progress tick.
      const name = busyState.percent !== undefined ? `${busyState.label}:` : busyState.label;
      const pct = busyState.percent !== undefined ? `${busyState.percent}%` : '';
      const text = busySlot.querySelector('.app-busy-text');
      const pctEl = busySlot.querySelector('.app-busy-pct');
      if (text !== null && pctEl !== null && busySlot.querySelector('.app-spinner') !== null) {
        text.textContent = name;
        pctEl.textContent = pct;
      } else {
        busySlot.replaceChildren(
          el('span', 'app-spinner'),
          el('span', 'app-busy-text', name),
          el('span', 'app-busy-pct', pct),
        );
      }
    } else {
      busySlot.hidden = true;
      busySlot.replaceChildren();
    }

    // Connection pill / button
    connSlot.replaceChildren();
    const showingEmpty = selectedAircraft() === undefined && selectedRadio() === undefined;
    if (session.isLive && liveSession !== undefined) {
      const pill = el('span', 'app-conn-pill');
      pill.append(el('span', 'app-dot live'), el('span', undefined, 'Connected'));
      connSlot.append(
        pill,
        button('Disconnect', {
          className: 'app-btn sm',
          disabled: isBusy(),
          onClick: actions.onDisconnect,
        }),
      );
    } else if (session.link.phase === 'error' && session.link.detail !== '') {
      const pill = el('span', 'app-conn-pill is-error');
      pill.append(el('span', 'app-dot err'), el('span', undefined, 'Disconnected'));
      connSlot.append(pill);
      if (!showingEmpty) {
        connSlot.append(
          button('Connect', {
            className: 'app-btn sm',
            disabled: isBusy() || !hasSerialApi(),
            onClick: actions.onConnect,
          }),
        );
      }
    } else if (session.link.phase === 'awaiting-replug') {
      const pill = el('span', 'app-conn-pill');
      pill.append(el('span', 'app-dot warn'), el('span', undefined, 'Replug USB'));
      connSlot.append(pill);
      if (!showingEmpty) {
        connSlot.append(
          button('Connect', {
            className: 'app-btn sm',
            disabled: isBusy() || !hasSerialApi(),
            onClick: actions.onConnect,
          }),
        );
      }
    } else {
      const pill = el('span', 'app-conn-pill');
      pill.append(
        el('span', 'app-dot idle'),
        el('span', undefined, session.link.phase === 'connecting' ? 'Connecting…' : 'Disconnected'),
      );
      connSlot.append(pill);
      if (!showingEmpty || session.link.phase === 'connecting') {
        connSlot.append(
          button(session.link.phase === 'connecting' ? 'Connecting…' : 'Connect', {
            className: 'app-btn primary sm',
            disabled:
              isBusy() || session.link.phase === 'connecting' || !hasSerialApi(),
            onClick: actions.onConnect,
          }),
        );
      }
    }
  }

  function renderConsoleBody(): void {
    if (logs.length === 0) {
      consoleBody.replaceChildren(el('div', 'app-log-empty', 'No log entries.'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of logs) {
      const row = el('div', 'app-log-line');
      row.classList.add(`is-${entry.level}`);
      row.append(
        el('span', 'app-log-time', logStamp(entry.at)),
        document.createTextNode(logFields(entry).join('  ')),
      );
      frag.append(row);
    }
    consoleBody.replaceChildren(frag);
    consoleBody.scrollTop = consoleBody.scrollHeight;
  }

  // ------------------------------------------------------------------ sidebar

  function renderSidebar(): void {
    const sel = currentSelection();
    const acSection = el('div', 'app-nav-section');
    acSection.append(el('div', 'app-nav-heading', 'Aircraft'));

    const acListEl = el('div', 'app-nav-list');
    for (const ac of listSortedAircraft()) {
      const connected = isAircraftConnected(ac.id);
      const item = el('button', 'app-nav-item');
      item.type = 'button';
      if (!connected) item.classList.add('is-offline');
      if (sel?.kind === 'aircraft' && sel.id === ac.id) {
        item.classList.add('is-selected');
      }
      const dot = el('span', `app-dot ${connected ? 'live' : 'idle'}`);
      dot.title = connected ? 'Connected' : 'Offline';
      item.append(dot, el('span', 'app-nav-name', ac.name));
      if (ac.devices.fc?.version !== undefined) {
        item.append(el('span', 'app-nav-ver', ac.devices.fc.version));
      }
      item.addEventListener('click', () => {
        selection = { kind: 'aircraft', id: ac.id };
        activeTab = 'overview';
        pendingEscUpdate = undefined;
        notice = undefined;
        sidebarOpen = false;
        renderAll();
      });
      acListEl.append(item);
    }
    acSection.append(acListEl);

    const txSection = el('div', 'app-nav-section');
    txSection.append(el('div', 'app-nav-heading', 'Transmitters'));

    const radios = listSortedRadios();
    const txListEl = el('div', 'app-nav-list');
    for (const radio of radios) {
      const radioLive = liveDevicesFor(radio.id);
      const sdMounted = radioLive.has('sd') && radioMount?.radio.id === radio.id;
      const rfLive = radioLive.has('rf');
      const connected = sdMounted || rfLive;
      const isSelectedRadio = sel?.kind === 'radio' && sel.id === radio.id;
      const item = el('button', 'app-nav-item');
      item.type = 'button';
      if (!connected) item.classList.add('is-offline');
      if (isSelectedRadio) {
        item.classList.add('is-selected');
      }
      const dot = el('span', `app-dot ${connected ? 'live' : 'idle'}`);
      dot.title = connected ? 'Connected' : 'Offline';
      item.append(dot, el('span', 'app-nav-name', radio.name));
      item.addEventListener('click', () => {
        selection = { kind: 'radio', id: radio.id };
        radioTab = 'overview';
        activeRadioMode = sdMounted ? 'sd' : rfLive ? 'rf' : 'sd';
        pendingEscUpdate = undefined;
        notice = undefined;
        sidebarOpen = false;
        renderAll();
      });
      txListEl.append(item);

      const subList = el('div', 'app-nav-sublist');
      for (const [mode, label, active] of [
        ['sd', 'SD Card', sdMounted],
        ['rf', 'Firmware & RF', rfLive],
      ] as const) {
        const subItem = el('button', 'app-nav-subitem');
        subItem.type = 'button';
        if (isSelectedRadio && radioTab === 'overview' && activeRadioMode === mode) {
          subItem.classList.add('is-active');
        }
        const subDot = el('span', `app-dot ${active ? 'ok' : 'idle'}`);
        subDot.title = active
          ? mode === 'sd'
            ? 'Mounted'
            : 'Connected'
          : mode === 'sd'
            ? 'Not mounted'
            : 'Not connected';
        subItem.append(subDot, el('span', 'app-nav-name', label));
        subItem.addEventListener('click', () => {
          selection = { kind: 'radio', id: radio.id };
          radioTab = 'overview';
          activeRadioMode = mode;
          pendingEscUpdate = undefined;
          notice = undefined;
          sidebarOpen = false;
          renderAll();
        });
        subList.append(subItem);
      }
      txListEl.append(subList);
    }
    txSection.append(txListEl);

    if (radios.length === 0) {
      const txActions = el('div', 'app-nav-actions');
      txActions.append(
        button('+ Open SD', {
          className: 'app-nav-add',
          disabled: isBusy() || !canMountSdCard(),
          onClick: () => {
            sidebarOpen = false;
            return actions.onOpenSd();
          },
        }),
      );
      txSection.append(txActions);
    }

    const sidebarFooter = el('div', 'app-sidebar-footer');
    sidebarFooter.append(
      button('Recover DFU…', {
        className: 'app-btn ghost sm app-sidebar-dfu-btn',
        disabled: isBusy(),
        title: `Recover ${deviceLabel('fc')} in DFU bootloader mode`,
        onClick: () => {
          sidebarOpen = false;
          return actions.onRecoverDfu();
        },
      }),
    );

    sidebar.replaceChildren(acSection, txSection, sidebarFooter);
  }

  // --------------------------------------------------------------------- main

  function ensureEscBytesForAircraft(ac: Aircraft): void {
    if (registry === undefined) return;
    const hashes = new Set<string>();
    const items = historyItemsFor(ac, registry);
    for (const item of items) {
      if (item.kind !== 'snapshot') continue;
      for (const entry of snapshotEscSettingEntries(ac, item.snap, registry)) {
        if (entry.content.kind !== 'bytes') continue;
        const sha = entry.content.sha256;
        if (
          escPageBytesCache.has(sha) ||
          loadingEscHashes.has(sha) ||
          missingEscHashes.has(sha)
        ) {
          continue;
        }
        hashes.add(sha);
      }
    }
    if (hashes.size === 0) return;
    for (const sha of hashes) loadingEscHashes.add(sha);
    void (async () => {
      let loadedAny = false;
      for (const sha of hashes) {
        try {
          const bytes = await objectStore.get(sha);
          if (bytes !== undefined) {
            escPageBytesCache.set(sha, bytes);
            loadedAny = true;
          } else {
            missingEscHashes.add(sha);
          }
        } finally {
          loadingEscHashes.delete(sha);
        }
      }
      if (loadedAny && selectedAircraft()?.id === ac.id && activeTab === 'history') {
        renderMain();
      }
    })();
  }

  function renderMain(): void {
    canvas.replaceChildren();

    if (notice !== undefined) {
      const bar = el(
        'div',
        `app-notice${notice.tone === 'error' ? ' is-error' : notice.tone === 'ok' ? ' is-ok' : ''}`,
      );
      bar.append(el('span', undefined, notice.text));
      bar.append(
        button('Dismiss', {
          className: 'app-btn ghost sm',
          onClick: () => setNotice(undefined),
        }),
      );
      canvas.append(bar);
    }

    const ac = selectedAircraft();
    if (ac !== undefined) {
      syncAircraftLiveDevices();
      const selectedBaseline = effectiveAircraftBaseline(ac, manifest);
      if (activeTab === 'history') ensureEscBytesForAircraft(ac);
      renderAircraftView(canvas, {
        aircraft: ac,
        connected: isAircraftConnected(ac.id),
        liveDevices: liveDevicesFor(ac.id),
        activeTab,
        busy: isBusy(),
        deviceActivity: busyActivity(busyState),
        pendingEscUpdate,
        manifest,
        baselines,
        selectedBaseline,
        registry,
        liveSession,
        escDiscoveryStatus,
        selectedHistoryKey: selectedHistoryKeys.get(ac.id),
        historyFilter: historyFilters.aircraft,
        historyCompareMode,
        historyShowRaw,
        liveRestoreDiff,
        escPageBytes: escPageBytesCache,
        onSelectHistoryItem: (key) => {
          if (selectedHistoryKeys.get(ac.id) === key) {
            selectedHistoryKeys.delete(ac.id);
          } else {
            selectedHistoryKeys.set(ac.id, key);
          }
          renderMain();
        },
        onChangeHistoryFilter: (filter) => {
          historyFilters.aircraft = filter;
          renderMain();
        },
        onChangeHistoryCompareMode: (mode) => {
          historyCompareMode = mode;
          renderMain();
        },
        onToggleHistoryRaw: () => {
          historyShowRaw = !historyShowRaw;
          renderMain();
        },
        onRenameHistoryEntry: actions.onRenameHistoryEntry,
        onCompareWithLive: actions.onCompareWithLive,
        onSelectTab: selectTab,
        onApplyTemplate: async (aircraftId, templateId) => {
          pendingEscUpdate = undefined;
          await actions.onApplyAircraftTemplate(aircraftId, templateId);
          renderMain();
        },
        onRenameAircraft: actions.onRenameAircraft,
        onConfigureDeviceTarget: actions.onConfigureDeviceTarget,
        onUnpinDevice: actions.onUnpinDevice,
        onRunUpdate: async (aircraft, targetBaseline) => {
          await actions.onRequestAircraftUpdate(aircraft, targetBaseline);
        },
        onCancelPendingEscUpdate: () => {
          setPendingEscUpdate(undefined);
        },
        onConfirmPendingEscUpdate: async (pending) => {
          const target = registry?.listAircraft().find((a) => a.id === pending.aircraftId);
          if (target === undefined) {
            setPendingEscUpdate(undefined);
            return;
          }
          await actions.executeAircraftUpdate(target, pending.targetBaseline);
        },
        onScanEscs: actions.onScanEscs,
        onScanRx: actions.onScanRx,
        onFlashRx: async (aircraft) => {
          await actions.onFlashRx(aircraft);
        },
        onRecordHistory: actions.onRecordHistory,
        onExportSnapshot: actions.onExportSnapshot,
        onRestoreSnapshot: actions.onRestoreSnapshot,
        onCopySettings: actions.onCopySettings,
        onRedetect: actions.onRedetect,
      });
      return;
    }

    const radio = selectedRadio();
    if (radio !== undefined) {
      renderRadioView(canvas, {
        radio,
        sdMounted: radioMount?.radio.id === radio.id,
        liveDevices: liveDevicesFor(radio.id),
        activeMode: activeRadioMode,
        activeTab: radioTab,
        busy: isBusy(),
        deviceActivity: busyActivity(busyState),
        manifest,
        baselines,
        registry,
        selectedHistoryKey: selectedHistoryKeys.get(radio.id),
        historyFilter: historyFilters.radio,
        onSelectTab: (tab) => {
          radioTab = tab;
          renderSidebar();
          renderMain();
        },
        onSelectHistoryItem: (key) => {
          if (selectedHistoryKeys.get(radio.id) === key) {
            selectedHistoryKeys.delete(radio.id);
          } else {
            selectedHistoryKeys.set(radio.id, key);
          }
          renderMain();
        },
        onChangeHistoryFilter: (filter) => {
          historyFilters.radio = filter;
          renderMain();
        },
        onRenameHistoryEntry: actions.onRenameHistoryEntry,
        onApplyTemplate: actions.onApplyRadioTemplate,
        onRenameRadio: actions.onRenameRadio,
        onOpenSd: actions.onOpenSd,
        onBackupSd: actions.onBackupRadioSd,
        onFlashFw: actions.onFlashRadioFw,
        onSyncLua: actions.onSyncRadioLua,
        onScanRf: actions.onScanRadioRf,
        onFlashRf: actions.onFlashRadioRf,
      });
      return;
    }

    renderEmptyState();
  }

  function renderEmptyState(): void {
    const empty = el('div', 'app-empty');
    const icon = el('div', 'app-empty-icon', '🚁');
    icon.setAttribute('aria-hidden', 'true');
    const heading = el('h1', 'app-empty-title', 'Connect your helicopter');
    const cta = button('Connect', {
      className: 'app-btn primary lg',
      disabled: isBusy() || !hasSerialApi(),
      onClick: actions.onConnect,
    });
    const links = el('div', 'app-empty-links');
    links.append(
      button('Open Transmitter SD', {
        className: 'app-link',
        disabled: isBusy() || !canMountSdCard(),
        onClick: actions.onOpenSd,
      }),
      el('span', 'app-link-dot'),
      button('Scan Internal RF Module', {
        className: 'app-link',
        disabled: isBusy() || !hasSerialApi(),
        onClick: actions.onScanRadioRf,
      }),
    );
    const note = (text: string): HTMLElement => el('p', 'app-empty-note', text);
    empty.append(
      icon,
      heading,
      ...(hasSerialApi() ? [] : [note('heliup needs Chrome or Edge on a computer.')]),
      note('Tested only on Goosky S2 helicopters. Remove the blades before you update.'),
      cta,
      links,
    );
    canvas.append(empty);
  }

  // ----------------------------------------------------------------- boot/wire

  // Asked for before the first line is written, so it holds earlier sessions only.
  logStore
    ?.load()
    .then((saved) => {
      logs.unshift(...saved);
      if (consoleOpen) renderConsoleBody();
    })
    .catch(reportUnsavedLog);
  log('app', 'heliup ready');
  renderAll();

  session.subscribe(() => {
    if (!session.isLive && pendingEscUpdate !== undefined) {
      pendingEscUpdate = undefined;
      renderMain();
    }
    renderChrome();
  });

  if (hasSerialApi()) {
    navigator.serial.addEventListener('disconnect', () => {
      const hadRadioRfLive = [...liveDevices.values()].some((s) => s.has('rf'));
      clearDeviceLive('rf');
      if (session.isLive) {
        const previousAircraftId = liveSession?.aircraftId;
        session.abandon('disconnected');
        liveSession = undefined;
        escDiscoveryStatus = undefined;
        if (previousAircraftId !== undefined) clearMachineLiveDevices(previousAircraftId);
        syncAircraftLiveDevices();
        log('link', 'serial device unplugged');
        renderAll();
      } else if (hadRadioRfLive) {
        syncAircraftLiveDevices();
        log('link', 'serial device unplugged');
        renderAll();
      }
    });
  }

  registry = await registryPromise;
  renderAll();
}
