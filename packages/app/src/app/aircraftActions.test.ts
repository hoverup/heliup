// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MSP,
  MSP_SET_PASSTHROUGH,
  MemoryByteStore,
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  MspTimeoutError,
  Registry,
  loadManifest,
  type Aircraft,
} from '@heliup/core';
import * as flows from '@heliup/flows';
import {
  AircraftSession,
  JournalEscBackupStore,
  LinkSession,
  MockOwnedLink,
  seedEscFlash,
  sha256Hex,
  type EscDiscoveryStatus,
  type RadioMount,
} from '@heliup/flows';
import { MockFourWayDevice } from '@heliup/upstream';
import manifestJson from '@heliup/manifest/data/manifest.json';
import type { IdbDeviceReadingsStore } from '../registry/deviceReadings.js';
import * as elrsController from '../controllers/elrsController.js';
import * as dialog from './dialog.js';
import * as webserial from '../transport/webserial.js';
import type { WebSerialTransport } from '../transport/webserial.js';
import { createAircraftActions } from './aircraftActions.js';
import { createHistoryActions } from './historyActions.js';
import type { ActionContext, NoticeTone } from './actions.js';
import {
  ActivityPhase,
  type BusyState,
  type DeviceActivity,
  type Selection,
} from './state.js';

const HEALTHY_PACK = { cellCount: 3, capacity: 1500, voltage: 12.17, amps: 0 } as const;

function intelHexRecord(type: number, address: number, data: readonly number[]): string {
  const bytes = [data.length, (address >> 8) & 0xff, address & 0xff, type, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  const checksum = (-sum) & 0xff;
  return `:${[...bytes, checksum].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}`;
}

/** Build a small valid Intel HEX image targeting STM32F051 app start (0x08001000). */
function buildTestAm32Hex(length = 2048): string {
  const lines = [intelHexRecord(0x04, 0, [0x08, 0x00])];
  for (let offset = 0; offset < length; offset += 16) {
    const chunk: number[] = [];
    for (let i = 0; i < Math.min(16, length - offset); i++) {
      chunk.push(((offset + i) * 13 + 7) & 0xff);
    }
    lines.push(intelHexRecord(0x00, 0x1000 + offset, chunk));
  }
  lines.push(intelHexRecord(0x01, 0, []));
  return `${lines.join('\n')}\n`;
}

async function buildTestManifest() {
  const hex = buildTestAm32Hex();
  const bytes = new TextEncoder().encode(hex);
  const sha256 = await sha256Hex(bytes);
  const cloned = structuredClone(manifestJson);
  const baseline = cloned.baselines.find((b) => b.id === 'rf-2.3.1')!;
  const target = baseline.artifacts.am32.targets.GOOSKY_3S_F421;
  target.sha256 = sha256;
  target.sizeBytes = bytes.length;
  const manifest = loadManifest(cloned);
  return {
    manifest,
    targetBaseline: manifest.tryBaseline('rf-2.3.1')!,
    artifactPath: `artifacts/${sha256}.hex`,
    hex,
  };
}

function stubArtifactFetch(artifactPath: string, body: string): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === artifactPath) {
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return new Response('not found', { status: 404 });
  });
}

async function makeBench(options: {
  readonly failWrite?: boolean;
  readonly fcVersion?: string;
  readonly escVersion?: string;
  readonly cliDiffAll?: string;
} = {}) {
  const { manifest, targetBaseline, artifactPath, hex } = await buildTestManifest();
  stubArtifactFetch(artifactPath, hex);

  const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 31 });
  let escs: MockFourWayDevice | undefined;
  const fc = new MockFcDevice(deviceEnd, {
    escCount: 1,
    battery: HEALTHY_PACK,
    ...(options.cliDiffAll !== undefined ? { cliDiffAll: options.cliDiffAll } : {}),
    fcVersion: options.fcVersion ?? '4.6.0',
    fourWayDevice: (transport, onExit) => {
      escs = new MockFourWayDevice(transport, {
        escCount: 1,
        version: options.escVersion ?? '2.20',
        name: 'GOOSKY_3S_F421',
        onExit,
      });
      // Match real AM32 2.20+ Goosky S2 Ultra ESCs (EEPROM layout 3) so
      // manifest escSettings edits (BRAKE_ON_ZERO_THROTTLE) apply and verify.
      escs.flash.get(0)?.set(0x7c00 + 1, 0x03);
      if (options.failWrite === true) {
        escs.failWrite = () => true;
      }
      return escs;
    },
  });
  seedEscFlash(fc);

  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const aircraft: Aircraft = await registry.upsertAircraft({
    stm32Uid: '00112233445566778899aabb',
    name: 'Goosky S2 Ultra',
    hardwareTarget: 'STM32F405',
  });
  await registry.recordAircraftDetection(aircraft.id, [
    { device: 'fc', version: options.fcVersion ?? '4.6.0', source: 'msp' },
    { device: 'esc-0', version: options.escVersion ?? '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' },
  ]);
  const refreshed = registry.getAircraft(aircraft.id);

  const session = new LinkSession<WebSerialTransport>();
  const link = new MockOwnedLink(hostEnd);
  await session.adopt(link as unknown as WebSerialTransport, 'RTFL 4.6.0');

  let liveSession: AircraftSession | undefined = AircraftSession.begin({
    identity: {
      variant: 'RTFL',
      fcVersion: options.fcVersion ?? '4.6.0',
      apiVersion: '12.9',
      uid: refreshed.stm32Uid ?? '00112233445566778899aabb',
    },
    aircraft: refreshed,
    changes: [],
    raw: [],
  });
  let escDiscoveryStatus: EscDiscoveryStatus | undefined = 'scanned';
  let radioMount: RadioMount | undefined;
  let selection: Selection | undefined;
  const notices: Array<{ text: string | undefined; tone: NoticeTone | undefined }> = [];
  const logs: string[] = [];
  const busyStates: BusyState[] = [];
  const byteStore = new MemoryByteStore();
  const escBackups = new JournalEscBackupStore({ registry, bytes: byteStore });

  const ctx: ActionContext = {
    manifest,
    migrationRules: [],
    registryPromise: Promise.resolve(registry),
    readingsStore: {
      get: async () => undefined,
      merge: async () => undefined,
      forget: async () => undefined,
    } as unknown as IdbDeviceReadingsStore,
    byteStore,
    escBackups,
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
    setDeviceLive: () => undefined,
    clearDeviceLive: () => undefined,
    clearMachineLiveDevices: () => undefined,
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
    renderAll: () => undefined,
    renderMain: () => undefined,
    renderChrome: () => undefined,
  };

  return {
    actions: createAircraftActions(ctx),
    ctx,
    aircraft: refreshed,
    targetBaseline,
    registry,
    fc,
    session,
    getEscDiscoveryStatus: () => escDiscoveryStatus,
    getEscs: () => escs,
    notices,
    logs,
    busyStates,
    getLiveSession: () => liveSession,
    deviceBusy: () =>
      busyStates
        .filter((s): s is Extract<BusyState, { kind: 'device' }> => s.kind === 'device')
        .map((s) => s.activity),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('executeAircraftUpdate', () => {
  it('drives a real mock ESC update end-to-end in one 4-way session, updating inline status, registry, and notice', async () => {
    const b = await makeBench();

    await b.actions.executeAircraftUpdate(b.aircraft, b.targetBaseline);

    // Inline row status starts with PreparingUpdate and transitions through WritingFirmware.
    const phases = b.deviceBusy().map((a: DeviceActivity) => a.phase);
    expect(phases[0]).toBe(ActivityPhase.PreparingUpdate);
    expect(phases).toContain(ActivityPhase.WritingFirmware);
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });

    // Backup + apply shared a single 4-way passthrough session.
    expect(b.fc.receivedCommands.filter((c) => c === MSP_SET_PASSTHROUGH)).toHaveLength(1);
    expect(b.getEscs()?.exited).toBe(true);
    expect(b.session.canOperate).toBe(true);

    // Registry updated and ok notice surfaced.
    const updated = b.registry.getAircraft(b.aircraft.id);
    expect(updated.devices['esc-0']?.version).toBe('2.22');
    expect(b.notices.at(-1)).toEqual({ text: `Updated ${b.aircraft.name}`, tone: 'ok' });
  }, 30_000);

  it('logs the failure detail and surfaces an error notice when apply fails', async () => {
    const b = await makeBench({ failWrite: true });

    await b.actions.executeAircraftUpdate(b.aircraft, b.targetBaseline);

    // Inline busy state is cleared when finished.
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });

    // Failure error message is both logged and shown in the error notice.
    const failLog = b.logs.find((line) => line.includes('failed:'));
    expect(failLog).toBeDefined();
    expect(b.notices.at(-1)?.tone).toBe('error');
    expect(b.notices.at(-1)?.text).toContain('failed');
    expect(b.notices.at(-1)?.text?.length).toBeGreaterThan('ESC 0 failed'.length);
  }, 30_000);

  it('onRequestAircraftUpdate prepares an FC-only update exactly once', async () => {
    const b = await makeBench({ fcVersion: '4.5.1', escVersion: '2.22' });
    const startJobSpy = vi.spyOn(flows, 'startAircraftJob');
    const runnerSpy = vi.spyOn(flows, 'createJobRunner').mockReturnValue({
      blockers: () => [],
      plan: () => undefined,
      start: async () => ({
        kind: 'finished',
        report: {
          results: [{ actionId: 'fc', status: 'applied' }],
        },
      }),
    } as unknown as ReturnType<typeof flows.createJobRunner>);

    await b.actions.onRequestAircraftUpdate(b.aircraft, b.targetBaseline);

    expect(startJobSpy).toHaveBeenCalledTimes(1);
    expect(runnerSpy).toHaveBeenCalledTimes(1);
    expect(b.notices.at(-1)).toEqual({ text: `Updated ${b.aircraft.name}`, tone: 'ok' });
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
  });

  it('onConnect maps typed MspTimeoutError(MSP.API_VERSION) to a clear notice without string matching', async () => {
    const b = await makeBench();
    const fakePort = {} as SerialPort;
    vi.stubGlobal('navigator', {
      serial: {
        requestPort: async () => fakePort,
        getPorts: async () => [fakePort],
      },
    });
    vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValueOnce(fakePort);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValueOnce(undefined);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'close').mockResolvedValueOnce(undefined);
    vi.spyOn(flows, 'detectAircraftSession').mockRejectedValueOnce(
      new MspTimeoutError(MSP.API_VERSION, 1500),
    );
    vi.spyOn(flows, 'probeEdgeTxCli').mockResolvedValueOnce(false);

    await b.actions.onConnect();

    expect(b.notices.at(-1)).toEqual({
      text: 'No Rotorflight flight controller or EdgeTX transmitter answered on this serial port.',
      tone: 'error',
    });
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
  });

  it('onRedetect refreshes the connected aircraft session and runs auto-scan', async () => {
    const b = await makeBench();
    // MockOwnedLink does not define serialPort; stub one so onRedetect proceeds.
    Object.defineProperty(b.session.transport!, 'serialPort', {
      value: {} as SerialPort,
      configurable: true,
    });
    const redetectSpy = vi.spyOn(flows, 'detectAircraftSession').mockResolvedValueOnce(
      b.getLiveSession()!,
    );
    const autoScanSpy = vi.spyOn(flows, 'autoScanEscsIfPowered').mockResolvedValueOnce({
      status: 'armed',
      reason: 'FC armed',
    });

    await b.actions.onRedetect();

    expect(redetectSpy).toHaveBeenCalledTimes(1);
    expect(autoScanSpy).toHaveBeenCalledTimes(1);
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
  });

  describe('onConnect reads devices in UI order (FC → ELRS → ESCs)', () => {
    function stubPort(b: Awaited<ReturnType<typeof makeBench>>): SerialPort {
      const fakePort = {} as SerialPort;
      vi.stubGlobal('navigator', {
        serial: { requestPort: async () => fakePort, getPorts: async () => [fakePort] },
      });
      vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValue(fakePort);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValue(undefined);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'close').mockResolvedValue(undefined);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'isOpen', 'get').mockReturnValue(true);
      vi.spyOn(flows, 'detectAircraftSession').mockResolvedValue(b.getLiveSession()!);
      vi.spyOn(flows, 'probeBatteryState').mockResolvedValue(undefined);
      return fakePort;
    }

    it('reads the receiver before the ESCs', async () => {
      const b = await makeBench();
      stubPort(b);
      const order: string[] = [];
      vi.spyOn(flows, 'autoScanEscsIfPowered').mockImplementation(async () => {
        order.push('esc');
        return { status: 'armed', reason: 'FC armed' };
      });
      vi.spyOn(flows, 'autoScanRxIfCompatible').mockImplementation(async () => {
        order.push('rx');
        return { status: 'incompatible', linkConsumed: false };
      });

      await b.actions.onConnect();

      expect(order).toEqual(['rx', 'esc']);
      expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
    });

  });

  it('retries the re-detect when the FC is not answering yet after the ESC scan on connect', async () => {
    const b = await makeBench();
    const fakePort = {} as SerialPort;
    vi.stubGlobal('navigator', {
      serial: { requestPort: async () => fakePort, getPorts: async () => [fakePort] },
    });
    vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValue(fakePort);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValue(undefined);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'close').mockResolvedValue(undefined);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'isOpen', 'get').mockReturnValue(true);
    vi.spyOn(flows, 'probeBatteryState').mockResolvedValue(undefined);
    vi.spyOn(flows, 'autoScanRxIfCompatible').mockResolvedValue({
      status: 'incompatible',
      linkConsumed: false,
    });
    vi.spyOn(flows, 'autoScanEscsIfPowered').mockResolvedValue({ status: 'scanned', escCount: 2 });
    const detect = vi
      .spyOn(flows, 'detectAircraftSession')
      .mockResolvedValueOnce(b.getLiveSession()!)
      .mockRejectedValueOnce(new MspTimeoutError(MSP.API_VERSION, 1000))
      .mockResolvedValue(b.getLiveSession()!);

    await b.actions.onConnect();

    expect(detect).toHaveBeenCalledTimes(3);
    expect(b.logs.some((line) => line.startsWith('post-scan re-detect failed'))).toBe(false);
  }, 15_000);

  it('reconnects when the job leaves the FC rebooting, so the rows do not end offline', async () => {
    const b = await makeBench();
    const fakePort = {} as SerialPort;
    vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValue(fakePort);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValue(undefined);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'isOpen', 'get').mockReturnValue(true);
    vi.spyOn(flows, 'probeBatteryState').mockResolvedValue(undefined);
    const detect = vi
      .spyOn(flows, 'detectAircraftSession')
      .mockResolvedValue(b.getLiveSession()!);
    const realRunner = flows.createJobRunner;
    vi.spyOn(flows, 'createJobRunner').mockImplementation((options) => {
      const runner = realRunner(options);
      // A wrapper, not an assignment: the runner's methods may be read-only.
      return Object.create(runner, {
        start: {
          value: async (selection?: readonly string[]) => {
            const outcome = await runner.start(selection);
            b.session.abandon('FC rebooting after the save');
            return outcome;
          },
        },
      }) as typeof runner;
    });

    await b.actions.executeAircraftUpdate(b.aircraft, b.targetBaseline);

    expect(detect).toHaveBeenCalledOnce();
    expect(b.session.isLive).toBe(true);
    expect(b.notices.at(-1)).toEqual({ text: `Updated ${b.aircraft.name}`, tone: 'ok' });
  }, 30_000);

  it('reads an unknown receiver before planning an update, and leaves a known one alone', async () => {
    const b = await makeBench();
    const scan = vi
      .spyOn(flows, 'autoScanRxIfCompatible')
      .mockResolvedValue({ status: 'incompatible', linkConsumed: false });

    await b.actions.onRequestAircraftUpdate(b.aircraft, b.targetBaseline);
    expect(scan).toHaveBeenCalledOnce();

    scan.mockClear();
    await b.registry.recordAircraftDetection(b.aircraft.id, [
      { device: 'rx', version: '4.1.0', source: 'msp' },
    ]);
    await b.actions.onRequestAircraftUpdate(b.aircraft, b.targetBaseline);
    expect(scan).not.toHaveBeenCalled();
  });

  it('asks about the receiver before writing anything, and cancelling writes nothing', async () => {
    const b = await makeBench();
    await b.registry.recordAircraftDetection(b.aircraft.id, [
      { device: 'rx', version: '3.6.3', source: 'msp' },
    ]);
    vi.spyOn(dialog, 'elrsFlashDialog').mockResolvedValue(undefined);
    vi.spyOn(elrsController, 'resolveElrsBundle').mockReturnValue({
      version: '4.1.0',
      artifact: { sha256: 'b'.repeat(64), redistributable: true },
    });
    const flash = vi.spyOn(elrsController, 'flashElrsReceiverController');

    await b.actions.executeAircraftUpdate(b.aircraft, b.targetBaseline);

    expect(flash).not.toHaveBeenCalled();
    expect(b.fc.receivedCommands).not.toContain(MSP_SET_PASSTHROUGH);
    expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
  }, 30_000);

  it('flashes the receiver before the ESCs, in the order the rows are drawn', async () => {
    const b = await makeBench();
    const fakePort = {} as SerialPort;
    await b.registry.recordAircraftDetection(b.aircraft.id, [
      { device: 'rx', version: '3.6.3', source: 'msp' },
    ]);
    vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValue(fakePort);
    vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValue(undefined);
    vi.spyOn(dialog, 'elrsFlashDialog').mockResolvedValue({ domain: 'lbt', binding: 'keep' });
    vi.spyOn(elrsController, 'resolveElrsBundle').mockReturnValue({
      version: '4.1.0',
      artifact: { sha256: 'b'.repeat(64), redistributable: true },
    });
    let escSessionsAtRxFlash: number | undefined;
    vi.spyOn(elrsController, 'flashElrsReceiverController').mockImplementation(async () => {
      escSessionsAtRxFlash = b.fc.receivedCommands.filter((c) => c === MSP_SET_PASSTHROUGH).length;
      return { status: 'cancelled', linkConsumed: false };
    });

    await b.actions.executeAircraftUpdate(b.aircraft, b.targetBaseline);

    expect(escSessionsAtRxFlash).toBe(0);
    expect(dialog.elrsFlashDialog).toHaveBeenCalledOnce();
    // Cancelling the receiver stops there: the ESCs are not written behind it.
    expect(b.fc.receivedCommands).not.toContain(MSP_SET_PASSTHROUGH);
    expect(b.notices.at(-1)?.text).toContain('not updated');
  }, 30_000);

  describe('after an ELRS receiver flash', () => {
    async function flashBench(readBack: boolean) {
      const b = await makeBench();
      const fakePort = {} as SerialPort;
      vi.spyOn(webserial, 'getAuthorizedPort').mockResolvedValue(fakePort);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'open').mockResolvedValue(undefined);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'close').mockResolvedValue(undefined);
      vi.spyOn(webserial.WebSerialTransport.prototype, 'isOpen', 'get').mockReturnValue(true);
      vi.spyOn(flows, 'detectAircraftSession').mockResolvedValue(b.getLiveSession()!);
      vi.spyOn(flows, 'probeBatteryState').mockResolvedValue(undefined);
      vi.spyOn(dialog, 'elrsFlashDialog').mockResolvedValue({ domain: 'lbt', binding: 'keep' });
      vi.spyOn(elrsController, 'resolveElrsBundle').mockReturnValue({
        version: '4.1.0',
        artifact: { sha256: 'b'.repeat(64), redistributable: true },
      });
      vi.spyOn(elrsController, 'flashElrsReceiverController').mockResolvedValue({
        status: 'flashed',
        linkConsumed: true,
        outcome: {
          running: true,
          facts: { name: 'BFPV Nano 2G4RX', targetVersion: '4.1.0' } as never,
          ...(readBack ? { readBack: { version: '4.1.0', isElrs: true } as never } : {}),
        },
      });
      const rescan = vi
        .spyOn(flows, 'autoScanRxIfCompatible')
        .mockResolvedValue({ status: 'incompatible', linkConsumed: false });
      return { b, rescan };
    }

    it('does not reboot the FC again when the new firmware already answered', async () => {
      const { b, rescan } = await flashBench(true);
      await b.actions.onFlashRx(b.aircraft);
      expect(rescan).not.toHaveBeenCalled();
      expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
    }, 15_000);

    it('rescans once the FC is back when the new firmware did not answer in time', async () => {
      const { b, rescan } = await flashBench(false);
      await b.actions.onFlashRx(b.aircraft);
      expect(rescan).toHaveBeenCalledOnce();
      expect(b.busyStates.at(-1)).toEqual({ kind: 'idle' });
    }, 15_000);
  });
});

describe('copy settings from another aircraft', () => {
  const settings = (uid: string, servo: number, gain: number): string =>
    [
      '# version',
      '# Rotorflight / STM32F405 (S405) 4.6.0 Dec 20 2026 (abc) MSP API: 12.9',
      'defaults nosave',
      'board_name GOOSKY_F4MINI',
      `mcu_id ${uid}`,
      `servo 1 ${servo} -700 700 500 500 333 50 0`,
      'profile 0',
      `set pitch_p_gain = ${gain}`,
    ].join('\n');

  async function setup(confirm: boolean) {
    const b = await makeBench({ cliDiffAll: settings('00112233445566778899aabb', 1418, 35) });
    const source = await b.registry.upsertAircraft({
      stm32Uid: 'ffeeddccbbaa998877665544',
      name: 'Source',
    });
    await b.registry.addSnapshot(source.id, {
      versions: {},
      settingsDump: settings('ffeeddccbbaa998877665544', 1380, 55),
    });
    vi.spyOn(dialog, 'chooseDialog').mockImplementation(async (o) => o.options[0]!.value);
    const confirmed = vi.spyOn(dialog, 'confirmDialog').mockResolvedValue(confirm);
    const history = createHistoryActions(b.ctx, { reconnectAfterReboot: async () => undefined });
    await history.onCopySettings(b.aircraft);
    return { b, confirmed };
  }

  it('backs the target up, then writes the source tune onto its own airframe lines', async () => {
    const { b } = await setup(true);
    expect(b.fc.restoredCommands).toContain('set pitch_p_gain = 55');
    expect(b.fc.restoredCommands).toContain('servo 1 1418 -700 700 500 500 333 50 0');
    expect(b.fc.restoredCommands.join('\n')).not.toContain('ffeeddccbbaa998877665544');
    const backup = b.registry.getAircraft(b.aircraft.id).snapshots.at(-1);
    expect(backup?.settingsDump).toContain('set pitch_p_gain = 35');
  });

  it('writes and records nothing when cancelled', async () => {
    const { b, confirmed } = await setup(false);
    expect(confirmed).toHaveBeenCalled();
    expect(b.fc.restoredCommands).toEqual([]);
    expect(b.registry.getAircraft(b.aircraft.id).snapshots).toEqual([]);
  });
});
