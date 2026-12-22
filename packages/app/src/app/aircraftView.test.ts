// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  loadManifest,
  type Aircraft,
  type DeviceId,
} from '@heliup/core';
import { AircraftSession } from '@heliup/flows';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { renderAircraftView, type AircraftViewProps } from './aircraftView.js';
import { computeAircraftLiveDevices, orderedBaselines } from './state.js';

const manifest = loadManifest(manifestJson);
const baselines = orderedBaselines(manifest);

async function makeAircraftFixture(options: {
  readonly fcVersion?: string;
  readonly escVersions?: readonly string[];
  readonly rxVersion?: string;
  readonly templateId?: string;
} = {}) {
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const aircraft = await registry.upsertAircraft({
    stm32Uid: '00112233445566778899aabb',
    name: 'Goosky S2 Ultra',
    hardwareTarget: 'STM32F405',
  });
  const readings: Array<{
    device: DeviceId;
    version: string;
    source: 'msp';
    firmwareName?: string;
  }> = [
    { device: 'fc', version: options.fcVersion ?? '4.6.0', source: 'msp' },
    ...(options.escVersions ?? ['2.22']).map((version, idx) => ({
      device: `esc-${idx}` as DeviceId,
      version,
      source: 'msp' as const,
      firmwareName: 'GOOSKY_3S_F421',
    })),
  ];
  if (options.rxVersion !== undefined) {
    readings.push({ device: 'rx', version: options.rxVersion, source: 'msp' });
  }
  await registry.recordAircraftDetection(aircraft.id, readings);
  if (options.templateId !== undefined) {
    const baseline = manifest.tryBaseline(options.templateId);
    if (baseline !== undefined) {
      await registry.applyAircraftTemplate(aircraft.id, baseline);
    }
  }
  return { registry, aircraft: registry.getAircraft(aircraft.id) };
}

function makeLiveSession(
  aircraft: Aircraft,
  options: { readonly batteryVoltage?: number; readonly rxVersion?: string } = {},
): AircraftSession {
  const session = AircraftSession.begin({
    identity: {
      variant: 'RTFL',
      fcVersion: aircraft.devices.fc?.version ?? '4.6.0',
      apiVersion: '12.9',
      uid: aircraft.stm32Uid ?? '00112233445566778899aabb',
    },
    aircraft,
    changes: [],
    raw: [],
  });
  if (options.batteryVoltage !== undefined) {
    session.observeBattery({
      cellCount: 3,
      capacity: 1500,
      voltage: options.batteryVoltage,
      drawn: 0,
      amps: 0,
    });
  }
  if (options.rxVersion !== undefined) {
    session.observe({ rx: { version: options.rxVersion, notes: [] } }, new Date().toISOString());
  }
  return session;
}

function baseProps(
  aircraft: Aircraft,
  registry: Registry,
  overrides: Partial<AircraftViewProps> = {},
): AircraftViewProps {
  return {
    aircraft,
    connected: false,
    liveDevices: new Set<DeviceId>(),
    activeTab: 'overview',
    busy: false,
    deviceActivity: undefined,
    pendingEscUpdate: undefined,
    manifest,
    baselines,
    selectedBaseline: manifest.tryBaseline('rf-2.3.1'),
    registry,
    liveSession: undefined,
    escDiscoveryStatus: undefined,
    onSelectTab: vi.fn(),
    onApplyTemplate: vi.fn(async () => undefined),
    onRenameAircraft: vi.fn(async () => undefined),
    onConfigureDeviceTarget: vi.fn(async () => undefined),
    onUnpinDevice: vi.fn(async () => undefined),
    onRunUpdate: vi.fn(async () => undefined),
    onCancelPendingEscUpdate: vi.fn(),
    onConfirmPendingEscUpdate: vi.fn(async () => undefined),
    onScanEscs: vi.fn(async () => undefined),
    onScanRx: vi.fn(async () => undefined),
    onFlashRx: vi.fn(async () => undefined),
    onRecordHistory: vi.fn(async () => undefined),
    onExportSnapshot: vi.fn(async () => undefined),
    onRestoreSnapshot: vi.fn(async () => undefined),
    onCopySettings: vi.fn(async () => undefined),
    onRedetect: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('renderAircraftView', () => {
  it('renders FC green when live and ESCs muted grey (NOT green) when no live battery is present', async () => {
    const { registry, aircraft } = await makeAircraftFixture({
      fcVersion: '4.6.0',
      escVersions: ['2.22', '2.22'],
      rxVersion: '4.1.0',
      templateId: 'rf-2.3.1',
    });
    // Connected with USB only (no flight battery), even with escDiscoveryStatus === 'scanned'.
    const liveSession = makeLiveSession(aircraft, { batteryVoltage: 0 });
    const liveDevices = computeAircraftLiveDevices(aircraft, true, liveSession, 'scanned');

    expect(liveDevices.has('fc')).toBe(true);
    expect(liveDevices.has('esc-0')).toBe(false);
    expect(liveDevices.has('esc-1')).toBe(false);
    expect(liveDevices.has('rx')).toBe(false);

    const root = document.createElement('div');
    renderAircraftView(
      root,
      baseProps(aircraft, registry, {
        connected: true,
        liveSession,
        liveDevices,
        escDiscoveryStatus: 'scanned',
      }),
    );

    const fcDot = root.querySelector('tr[data-device-id="fc"] .app-dot');
    const esc0Dot = root.querySelector('tr[data-device-id="esc-0"] .app-dot');
    const esc0Pill = root.querySelector('tr[data-device-id="esc-0"] .app-pill');
    const rxDot = root.querySelector('tr[data-device-id="rx"] .app-dot');

    expect(fcDot?.className).toBe('app-dot ok');
    expect(esc0Dot?.className).toBe('app-dot idle');
    expect(esc0Pill?.textContent).toBe('Last seen up to date');
    expect(rxDot?.className).toBe('app-dot idle');
  });

  it('renders ESCs and RX green only when live battery and live RX scan succeeded', async () => {
    const target = manifest.tryBaseline('rf-2.3.1')!;
    const rxTarget = target.installTarget('elrs')!;
    const { registry, aircraft } = await makeAircraftFixture({
      fcVersion: target.installTarget('rotorflight')!,
      escVersions: [target.installTarget('am32')!, target.installTarget('am32')!],
      rxVersion: rxTarget,
      templateId: target.id,
    });
    const liveSession = makeLiveSession(aircraft, { batteryVoltage: 12.2, rxVersion: rxTarget });
    const liveDevices = computeAircraftLiveDevices(aircraft, true, liveSession, 'scanned');

    expect(liveDevices.has('fc')).toBe(true);
    expect(liveDevices.has('esc-0')).toBe(true);
    expect(liveDevices.has('esc-1')).toBe(true);
    expect(liveDevices.has('rx')).toBe(true);

    const root = document.createElement('div');
    renderAircraftView(
      root,
      baseProps(aircraft, registry, {
        connected: true,
        liveSession,
        liveDevices,
        escDiscoveryStatus: 'scanned',
      }),
    );

    expect(root.querySelector('tr[data-device-id="fc"] .app-dot')?.className).toBe('app-dot ok');
    expect(root.querySelector('tr[data-device-id="esc-0"] .app-dot')?.className).toBe('app-dot ok');
    expect(root.querySelector('tr[data-device-id="esc-1"] .app-dot')?.className).toBe('app-dot ok');
    expect(root.querySelector('tr[data-device-id="rx"] .app-dot')?.className).toBe('app-dot ok');

    // RX is up-to-date (RowStatus.kind === 'up-to-date'), so Flash button is hidden.
    const rxButtons = [...root.querySelectorAll('tr[data-device-id="rx"] button')].map(
      (b) => b.textContent,
    );
    expect(rxButtons).not.toContain('Flash');
  });

  it('renders amber warn pill for outdated live devices and shows inline ESC confirmation footer', async () => {
    const { registry, aircraft } = await makeAircraftFixture({
      fcVersion: '4.6.0',
      escVersions: ['2.20'],
      rxVersion: '3.6.3',
      templateId: 'rf-2.3.1',
    });
    const liveSession = makeLiveSession(aircraft, { batteryVoltage: 12.1, rxVersion: '3.6.3' });
    const liveDevices = computeAircraftLiveDevices(aircraft, true, liveSession, 'scanned');
    const targetBaseline = manifest.tryBaseline('rf-2.3.1')!;
    const onConfirm = vi.fn(async () => undefined);

    const root = document.createElement('div');
    renderAircraftView(
      root,
      baseProps(aircraft, registry, {
        connected: true,
        liveSession,
        liveDevices,
        escDiscoveryStatus: 'scanned',
        selectedBaseline: targetBaseline,
        pendingEscUpdate: {
          aircraftId: aircraft.id,
          targetBaseline,
          warning: 'Remove the main and tail blades before flashing ESCs.',
        },
        onConfirmPendingEscUpdate: onConfirm,
      }),
    );

    expect(root.querySelector('tr[data-device-id="esc-0"] .app-dot')?.className).toBe('app-dot warn');
    expect(root.querySelector('tr[data-device-id="rx"] .app-dot')?.className).toBe('app-dot warn');

    // ELRS updates go through the card's primary Update/Apply footer button, never a row Flash button.
    const rxButtons = [...root.querySelectorAll('tr[data-device-id="rx"] button')].map(
      (b) => b.textContent,
    );
    expect(rxButtons).not.toContain('Flash');

    // Shared header, tab bar, and inline alert footer.
    expect(root.querySelector('.app-header .app-title-text')?.textContent).toBe('Goosky S2 Ultra');
    expect(root.querySelectorAll('.app-tab[role="tab"]')).toHaveLength(2);
    const footer = root.querySelector('.app-card-footer.is-confirm[role="alert"]');
    expect(footer?.textContent).toContain('Remove the main and tail blades');
    const flashEscBtn = [...footer!.querySelectorAll('button')].find(
      (b) => b.textContent === 'Flash ESCs',
    );
    flashEscBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('never renders live green or amber when offline even if versions match or differ', async () => {
    const { registry, aircraft } = await makeAircraftFixture({
      fcVersion: '4.6.0',
      escVersions: ['2.20'],
      rxVersion: '4.1.0',
      templateId: 'rf-2.3.1',
    });

    const root = document.createElement('div');
    renderAircraftView(root, baseProps(aircraft, registry, { connected: false }));

    const dots = [...root.querySelectorAll('tr[data-device-id] .app-dot')].map((d) => d.className);
    expect(dots).toEqual(['app-dot idle', 'app-dot idle', 'app-dot idle']);
    expect(root.querySelector('.app-subtitle')?.textContent).toContain('Offline');
  });
});
