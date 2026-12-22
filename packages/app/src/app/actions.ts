// SPDX-License-Identifier: GPL-3.0-only

import type { Log } from './log.js';
import type { Aircraft, ByteStore, DeviceId, Registry, ResolvedManifest, SettingsSnapshot } from '@heliup/core';
import type {
  AircraftSession,
  EscDiscoveryStatus,
  JournalEscBackupStore,
  LinkSession,
  RadioMount,
} from '@heliup/flows';
import type { MigrationRule } from '@heliup/upstream';
import type { IdbDeviceReadingsStore } from '../registry/deviceReadings.js';
import type { WebSerialTransport } from '../transport/webserial.js';
import { createAircraftActions, type AircraftActions } from './aircraftActions.js';
import { createHistoryActions, type HistoryActions } from './historyActions.js';
import { createRadioActions, type RadioActions } from './radioActions.js';
import type {
  AircraftTab,
  BusyState,
  LiveRestoreDiff,
  PendingEscUpdate,
  RadioTab,
  RadioUsbMode,
  Selection,
} from './state.js';

export type NoticeTone = 'info' | 'ok' | 'error';

export interface ActionContext {
  readonly manifest: ResolvedManifest;
  readonly migrationRules: readonly MigrationRule[];
  readonly registryPromise: Promise<Registry>;
  readonly readingsStore: IdbDeviceReadingsStore;
  readonly byteStore: ByteStore;
  readonly escBackups: JournalEscBackupStore;
  readonly session: LinkSession<WebSerialTransport>;
  getLiveSession: () => AircraftSession | undefined;
  setLiveSession: (value: AircraftSession | undefined) => void;
  setRegistry: (value: Registry) => void;
  setEscDiscoveryStatus: (value: EscDiscoveryStatus | undefined) => void;
  getRadioMount: () => RadioMount | undefined;
  setRadioMount: (value: RadioMount | undefined) => void;
  setDeviceLive: (machineId: string, deviceId: DeviceId, live: boolean) => void;
  clearDeviceLive: (deviceId?: DeviceId) => void;
  clearMachineLiveDevices: (machineId: string) => void;
  getSelection: () => Selection | undefined;
  setSelection: (value: Selection | undefined) => void;
  setRadioMode: (mode: RadioUsbMode) => void;
  selectTab: (tab: AircraftTab) => void;
  selectRadioTab: (tab: RadioTab) => void;
  log: Log;
  setBusyState: (state: BusyState) => void;
  setPendingEscUpdate: (pending: PendingEscUpdate | undefined) => void;
  setLiveRestoreDiff: (diff: LiveRestoreDiff | undefined) => void;
  setNotice: (text: string | undefined, tone?: NoticeTone) => void;
  clearNotice: () => void;
  renderAll: () => void;
  renderMain: () => void;
  renderChrome: () => void;
}

export interface AppActions
  extends Omit<AircraftActions, 'reconnectAfterReboot'>,
    HistoryActions,
    RadioActions {}

export type { Aircraft, SettingsSnapshot };

export function createAppActions(ctx: ActionContext): AppActions {
  const radio = createRadioActions(ctx);
  const aircraft = createAircraftActions(ctx, {
    onEdgeTxConnected: () => radio.onScanRadioRf(),
  });
  const history = createHistoryActions(ctx, {
    reconnectAfterReboot: aircraft.reconnectAfterReboot,
  });

  return {
    detectOnPort: aircraft.detectOnPort,
    onRedetect: aircraft.onRedetect,
    onConnect: aircraft.onConnect,
    onDisconnect: aircraft.onDisconnect,
    onApplyAircraftTemplate: aircraft.onApplyAircraftTemplate,
    onRenameAircraft: aircraft.onRenameAircraft,
    onConfigureDeviceTarget: aircraft.onConfigureDeviceTarget,
    onUnpinDevice: aircraft.onUnpinDevice,
    onScanEscs: aircraft.onScanEscs,
    onScanRx: aircraft.onScanRx,
    onFlashRx: aircraft.onFlashRx,
    onRequestAircraftUpdate: aircraft.onRequestAircraftUpdate,
    executeAircraftUpdate: aircraft.executeAircraftUpdate,
    onRecoverDfu: aircraft.onRecoverDfu,
    onRecordHistory: history.onRecordHistory,
    onExportSnapshot: history.onExportSnapshot,
    onRestoreSnapshot: history.onRestoreSnapshot,
    onCopySettings: history.onCopySettings,
    onRenameHistoryEntry: history.onRenameHistoryEntry,
    onCompareWithLive: history.onCompareWithLive,
    onOpenSd: radio.onOpenSd,
    onBackupRadioSd: radio.onBackupRadioSd,
    onFlashRadioFw: radio.onFlashRadioFw,
    onSyncRadioLua: radio.onSyncRadioLua,
    onScanRadioRf: radio.onScanRadioRf,
    onFlashRadioRf: radio.onFlashRadioRf,
    onApplyRadioTemplate: radio.onApplyRadioTemplate,
    onRenameRadio: radio.onRenameRadio,
  };
}
