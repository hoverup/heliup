// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryByteStore,
  MemoryRegistryStore,
  Registry,
  loadManifest,
  type DeviceId,
} from '@heliup/core';
import {
  LinkSession,
  type AircraftSession,
  type JournalEscBackupStore,
  type RadioMount,
} from '@heliup/flows';
import manifestJson from '@heliup/manifest/data/manifest.json';
import * as elrsController from '../controllers/elrsController.js';
import type { IdbDeviceReadingsStore } from '../registry/deviceReadings.js';
import type { WebSerialTransport } from '../transport/webserial.js';
import type { ActionContext, NoticeTone } from './actions.js';
import { createRadioActions } from './radioActions.js';
import type { BusyState, RadioUsbMode, Selection } from './state.js';

const manifest = loadManifest(manifestJson);

function makeHarness(registry: Registry) {
  let liveSession: AircraftSession | undefined;
  let radioMount: RadioMount | undefined;
  let selection: Selection | undefined;
  let radioMode: RadioUsbMode = 'sd';
  const liveDevices = new Map<string, Set<DeviceId>>();
  const notices: Array<{ text: string | undefined; tone: NoticeTone | undefined }> = [];
  const logs: string[] = [];
  const busyStates: BusyState[] = [];

  const ctx: ActionContext = {
    manifest,
    migrationRules: [],
    registryPromise: Promise.resolve(registry),
    readingsStore: {} as IdbDeviceReadingsStore,
    byteStore: new MemoryByteStore(),
    escBackups: {} as JournalEscBackupStore,
    session: new LinkSession<WebSerialTransport>(),
    getLiveSession: () => liveSession,
    setLiveSession: (v) => {
      liveSession = v;
    },
    setRegistry: () => undefined,
    setEscDiscoveryStatus: () => undefined,
    getRadioMount: () => radioMount,
    setRadioMount: (v) => {
      radioMount = v;
    },
    setDeviceLive: (machineId, deviceId, live) => {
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
    },
    clearDeviceLive: (deviceId) => {
      if (deviceId === undefined) {
        liveDevices.clear();
        return;
      }
      for (const [machineId, set] of liveDevices) {
        set.delete(deviceId);
        if (set.size === 0) liveDevices.delete(machineId);
      }
    },
    clearMachineLiveDevices: (machineId) => {
      liveDevices.delete(machineId);
    },
    getSelection: () => selection,
    setSelection: (v) => {
      selection = v;
    },
    setRadioMode: (mode) => {
      radioMode = mode;
    },
    selectTab: () => undefined,
    selectRadioTab: () => undefined,
    log: (m) => logs.push(m),
    setBusyState: (s) => busyStates.push(s),
    setPendingEscUpdate: () => undefined,
    setLiveRestoreDiff: () => undefined,
    setNotice: (text, tone) => notices.push({ text, tone }),
    clearNotice: () => notices.push({ text: undefined, tone: undefined }),
    renderAll: () => undefined,
    renderMain: () => undefined,
    renderChrome: () => undefined,
  };

  return {
    actions: createRadioActions(ctx),
    getLiveDevices: (machineId: string): ReadonlySet<DeviceId> =>
      liveDevices.get(machineId) ?? new Set<DeviceId>(),
    getSelection: () => selection,
    getRadioMode: () => radioMode,
    getNotices: () => notices,
    getLogs: () => logs,
    getBusyStates: () => busyStates,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createRadioActions', () => {
  it('onScanRadioRf marks rf live in unified liveDevices and switches to rf mode on success', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const radio = await registry.upsertRadio({
      edgetxSerial: 'TX16S-SCAN-001',
      name: 'RadioMaster TX16S',
    });
    const h = makeHarness(registry);

    vi.spyOn(elrsController, 'scanElrsTxController').mockResolvedValueOnce({
      status: 'scanned',
      matchedRadioId: radio.id,
      outcome: { name: 'RM TX16S Internal', version: '4.1.0', isElrs: true, recorded: true },
    });

    await h.actions.onScanRadioRf();

    expect(h.getSelection()).toEqual({ kind: 'radio', id: radio.id });
    expect(h.getRadioMode()).toBe('rf');
    expect(h.getLiveDevices(radio.id).has('rf')).toBe(true);
    expect(h.getBusyStates().at(-1)).toEqual({ kind: 'idle' });
  });

  it('onScanRadioRf clears rf liveness and reports error notice on scan failure', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const radio = await registry.upsertRadio({
      edgetxSerial: 'TX16S-SCAN-002',
      name: 'RadioMaster TX16S',
    });
    const h = makeHarness(registry);
    // Pre-select the radio and mark rf live.
    await vi.spyOn(elrsController, 'scanElrsTxController').mockResolvedValueOnce({
      status: 'scanned',
      matchedRadioId: radio.id,
      outcome: { name: 'RM TX16S Internal', version: '4.1.0', isElrs: true, recorded: true },
    });
    await h.actions.onScanRadioRf();
    expect(h.getLiveDevices(radio.id).has('rf')).toBe(true);

    vi.spyOn(elrsController, 'scanElrsTxController').mockResolvedValueOnce({
      status: 'error',
      message: 'port busy',
    });
    await h.actions.onScanRadioRf();

    expect(h.getLiveDevices(radio.id).has('rf')).toBe(false);
    expect(h.getNotices().at(-1)?.tone).toBe('error');
    expect(h.getNotices().at(-1)?.text).toContain('port busy');
    expect(h.getBusyStates().at(-1)).toEqual({ kind: 'idle' });
  });
});
