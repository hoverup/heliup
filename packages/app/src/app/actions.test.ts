// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  FatSdVolume,
  MemoryByteStore,
  MemoryRegistryStore,
  Registry,
  loadManifest,
  readZip,
  type Aircraft,
  type DeviceId,
} from '@heliup/core';
import {
  AircraftSession,
  LinkSession,
  mountRadio,
  type EscDiscoveryStatus,
  type JournalEscBackupStore,
  type RadioMount,
} from '@heliup/flows';
import * as filesUi from '../ui/files.js';
import manifestJson from '@heliup/manifest/data/manifest.json';
import type { IdbDeviceReadingsStore } from '../registry/deviceReadings.js';
import type { WebSerialTransport } from '../transport/webserial.js';
import { createAppActions, type ActionContext, type NoticeTone } from './actions.js';
import type { BusyState, Selection } from './state.js';

const manifest = loadManifest(manifestJson);

function makeFakeTransport(
  closeFn: () => Promise<void> = async () => undefined,
  abandonFn: () => void = () => undefined,
): WebSerialTransport {
  return {
    serialPort: {} as SerialPort,
    isOpen: true,
    close: closeFn,
    abandon: abandonFn,
  } as unknown as WebSerialTransport;
}

function makeHarness(registry: Registry, session = new LinkSession<WebSerialTransport>()) {
  let liveSession: AircraftSession | undefined;
  let escDiscoveryStatus: EscDiscoveryStatus | undefined = 'scanned';
  let radioMount: RadioMount | undefined;
  const liveDevices = new Map<string, Set<DeviceId>>();
  let selection: Selection | undefined;
  const notices: Array<{ text: string | undefined; tone: NoticeTone | undefined }> = [];
  const logs: string[] = [];
  const busyStates: BusyState[] = [];
  let renderAllCalls = 0;

  const ctx: ActionContext = {
    manifest,
    migrationRules: [],
    registryPromise: Promise.resolve(registry),
    readingsStore: {} as IdbDeviceReadingsStore,
    byteStore: new MemoryByteStore(),
    escBackups: {} as JournalEscBackupStore,
    session,
    getLiveSession: () => liveSession,
    setLiveSession: (v) => {
      liveSession = v;
    },
    setRegistry: () => undefined,
    setEscDiscoveryStatus: (v) => {
      escDiscoveryStatus = v;
    },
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
    setRadioMode: () => undefined,
    selectTab: () => undefined,
    selectRadioTab: () => undefined,
    log: (_source, m) => logs.push(m),
    setBusyState: (s) => busyStates.push(s),
    setPendingEscUpdate: () => undefined,
    setLiveRestoreDiff: () => undefined,
    setNotice: (text, tone) => notices.push({ text, tone }),
    clearNotice: () => notices.push({ text: undefined, tone: undefined }),
    renderAll: () => {
      renderAllCalls += 1;
    },
    renderMain: () => undefined,
    renderChrome: () => undefined,
  };

  return {
    actions: createAppActions(ctx),
    ctx,
    getLiveSession: () => liveSession,
    setLiveSession: (v: AircraftSession | undefined) => {
      liveSession = v;
    },
    getEscDiscoveryStatus: () => escDiscoveryStatus,
    getLiveDevices: (machineId: string): ReadonlySet<DeviceId> =>
      liveDevices.get(machineId) ?? new Set<DeviceId>(),
    getNotices: () => notices,
    getLogs: () => logs,
    getBusyStates: () => busyStates,
    getRenderAllCalls: () => renderAllCalls,
  };
}

function makeSessionFor(aircraft: Aircraft): AircraftSession {
  return AircraftSession.begin({
    identity: {
      variant: 'RTFL',
      fcVersion: '4.6.0',
      apiVersion: '12.9',
      uid: aircraft.stm32Uid ?? '00112233445566778899aabb',
    },
    aircraft,
    changes: [],
    raw: [],
  });
}

describe('createAppActions', () => {
  it('onApplyAircraftTemplate updates Registry and refreshes liveSession', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2',
      hardwareTarget: 'STM32F405',
    });
    const h = makeHarness(registry);
    h.setLiveSession(makeSessionFor(ac));

    const baseline = manifest.baselines[0]!;
    await h.actions.onApplyAircraftTemplate(ac.id, baseline.id);

    expect(registry.getAircraft(ac.id).appliedTemplate?.templateId).toBe(baseline.id);
    expect(h.getLiveSession()?.detect.aircraft.appliedTemplate?.templateId).toBe(baseline.id);
    expect(h.getRenderAllCalls()).toBe(1);
    expect(h.getLogs()).toContain(`template ${baseline.id} applied`);

    await h.actions.onApplyAircraftTemplate(ac.id, undefined);
    expect(registry.getAircraft(ac.id).appliedTemplate).toBeUndefined();
    expect(h.getLiveSession()?.detect.aircraft.appliedTemplate).toBeUndefined();
    expect(h.getLogs()).toContain('template cleared');
  });

  it('onApplyAircraftTemplate reports an error notice for an unknown template', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2',
    });
    const h = makeHarness(registry);
    await h.actions.onApplyAircraftTemplate(ac.id, 'does-not-exist');

    expect(h.getNotices()).toEqual([{ text: 'Unknown template does-not-exist', tone: 'error' }]);
    expect(registry.getAircraft(ac.id).appliedTemplate).toBeUndefined();
  });

  it('onApplyRadioTemplate updates and clears radio template in Registry', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const radio = await registry.upsertRadio({
      edgetxSerial: 'TX15-TEST-001',
      name: 'RadioMaster TX15',
    });
    const h = makeHarness(registry);
    const baseline = manifest.baselines[0]!;

    await h.actions.onApplyRadioTemplate(radio.id, baseline.id);
    expect(registry.getRadio(radio.id).appliedTemplate?.templateId).toBe(baseline.id);
    expect(h.getRenderAllCalls()).toBe(1);

    await h.actions.onApplyRadioTemplate(radio.id, undefined);
    expect(registry.getRadio(radio.id).appliedTemplate).toBeUndefined();

    await h.actions.onApplyRadioTemplate(radio.id, 'nope');
    expect(h.getNotices()).toEqual([{ text: 'Unknown template nope', tone: 'error' }]);
  });

  it('onDisconnect releases session and clears liveSession, escDiscoveryStatus, and unified liveDevices', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2',
    });
    const session = new LinkSession<WebSerialTransport>();
    const close = vi.fn(async () => undefined);
    await session.adopt(makeFakeTransport(close), 'RTFL 4.6.0');
    const h = makeHarness(registry, session);
    h.setLiveSession(makeSessionFor(ac));
    h.ctx.setDeviceLive(ac.id, 'fc', true);
    h.ctx.setDeviceLive(ac.id, 'esc-0', true);
    h.ctx.setDeviceLive('radio-1', 'rf', true);
    h.ctx.setDeviceLive('radio-1', 'sd', true);
    expect(h.getLiveDevices(ac.id).has('fc')).toBe(true);
    expect(h.getLiveDevices('radio-1').has('rf')).toBe(true);

    await h.actions.onDisconnect();

    expect(close).toHaveBeenCalledTimes(1);
    expect(session.isLive).toBe(false);
    expect(h.getLiveSession()).toBeUndefined();
    expect(h.getEscDiscoveryStatus()).toBeUndefined();
    expect(h.getLiveDevices(ac.id).size).toBe(0);
    expect(h.getLiveDevices('radio-1').has('rf')).toBe(false);
    expect(h.getLiveDevices('radio-1').has('sd')).toBe(true);
    expect(h.getBusyStates().at(-1)).toEqual({ kind: 'idle' });
    expect(h.getRenderAllCalls()).toBe(1);
  });

  it('onDisconnect abandons session and clears escDiscoveryStatus if release throws', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const session = new LinkSession<WebSerialTransport>();
    const abandonTransport = vi.fn();
    await session.adopt(makeFakeTransport(undefined, abandonTransport), 'RTFL 4.6.0');
    vi.spyOn(session, 'release').mockRejectedValueOnce(new Error('port already closed'));
    const h = makeHarness(registry, session);

    await h.actions.onDisconnect();

    expect(abandonTransport).toHaveBeenCalledTimes(1);
    expect(session.isLive).toBe(false);
    expect(h.getEscDiscoveryStatus()).toBeUndefined();
    expect(h.getLogs().some((l) => l.includes('port already closed'))).toBe(true);
    expect(h.getRenderAllCalls()).toBe(1);
  });

  it('onRenameAircraft updates Registry, refreshes liveSession, logs, and renders', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899aabb',
      name: 'Goosky S2',
    });
    const h = makeHarness(registry);
    h.setLiveSession(makeSessionFor(ac));

    await h.actions.onRenameAircraft(ac.id, '  S2 Ultra  ');

    expect(registry.getAircraft(ac.id).name).toBe('S2 Ultra');
    expect(h.getLiveSession()?.detect.aircraft.name).toBe('S2 Ultra');
    expect(h.getLogs()).toContain('renamed aircraft to S2 Ultra');
    expect(h.getRenderAllCalls()).toBe(1);

    // Blank names are ignored.
    await h.actions.onRenameAircraft(ac.id, '   ');
    expect(registry.getAircraft(ac.id).name).toBe('S2 Ultra');
    expect(h.getRenderAllCalls()).toBe(1);
  });

  it('onRenameRadio updates Registry, logs, and renders', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const radio = await registry.upsertRadio({
      edgetxSerial: 'TX15-TEST-001',
      name: 'RadioMaster TX15',
    });
    const h = makeHarness(registry);

    await h.actions.onRenameRadio(radio.id, '  Field TX15  ');

    expect(registry.getRadio(radio.id).name).toBe('Field TX15');
    expect(h.getLogs()).toContain('renamed transmitter to Field TX15');
    expect(h.getRenderAllCalls()).toBe(1);

    // Blank names are ignored.
    await h.actions.onRenameRadio(radio.id, '');
    expect(registry.getRadio(radio.id).name).toBe('Field TX15');
    expect(h.getRenderAllCalls()).toBe(1);
  });

  it('onUnpinDevice clears a library pin and restores following the Target release', async () => {
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const ac = await registry.upsertAircraft({
      stm32Uid: '00112233445566778899ccdd',
      name: 'Goosky S2',
    });
    const { entry } = await registry.addLibraryEntry({
      deviceClass: { component: 'am32', targetKey: 'GOOSKY_3S_F421' },
      sha256: 'a'.repeat(64),
      bytes: 1024,
      startAddress: 0x08001000,
      label: 'custom.hex',
      provenance: { kind: 'operator-file', fileName: 'custom.hex' },
    });
    const pinned = await registry.pinAircraftDeviceToLibrary(ac.id, 'esc-0', entry);
    const h = makeHarness(registry);
    h.setLiveSession(makeSessionFor(pinned));

    await h.actions.onUnpinDevice(pinned, 'esc-0');

    expect(registry.getAircraft(ac.id).intents?.['esc-0']).toBeUndefined();
    expect(h.getLiveSession()?.detect.aircraft.intents?.['esc-0']).toBeUndefined();
    expect(h.getLogs()).toContain('ESC 0 following Target release');
  });

  it('onBackupRadioSd downloads a ZIP, records a user-data journal entry, and sets an ok notice', async () => {
    const volume = FatSdVolume.from({
      'edgetx.sdcard.version': '2.12.1',
      'RADIO/radio.yml': 'board: tx15\n',
      'MODELS/model01.yml': 'name: Goosky S2\n',
      'SOUNDS/en/hello.wav': new Uint8Array([1, 2, 3]),
    });
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const mount = await mountRadio({ volume, registry });
    const h = makeHarness(registry);
    const downloadSpy = vi.spyOn(filesUi, 'downloadBytes').mockImplementation(() => undefined);

    try {
      // No-op when the radio SD is not mounted.
      await h.actions.onBackupRadioSd(mount.radio);
      expect(downloadSpy).not.toHaveBeenCalled();

      // Mount and run backup.
      h.ctx.setRadioMount(mount);
      await h.actions.onBackupRadioSd(mount.radio);

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const [fileName, zipBytes, mimeType] = downloadSpy.mock.calls[0]!;
      expect(fileName).toMatch(/^heliup-radio-backup-.*-\d{8}\.zip$/);
      expect(mimeType).toBe('application/zip');
      const entries = await readZip(zipBytes);
      expect(entries.map((e) => e.name)).toEqual(['MODELS/model01.yml', 'RADIO/radio.yml']);

      const journal = registry.journalEntries(mount.radio.id, {
        device: 'sd',
        facet: 'user-data',
      });
      expect(journal).toHaveLength(1);
      expect(journal[0]!.cause).toBe('capture');
      expect(h.getNotices().at(-1)?.tone).toBe('ok');
      expect(h.getNotices().at(-1)?.text).toContain('Backed up 2 files');
    } finally {
      downloadSpy.mockRestore();
    }
  });
});
