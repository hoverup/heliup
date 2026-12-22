// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryRegistryStore,
  Registry,
  loadManifest,
  type DeviceId,
  type Radio,
} from '@heliup/core';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { renderRadioView, type RadioViewProps } from './radioView.js';
import { orderedBaselines } from './state.js';

const manifest = loadManifest(manifestJson);
const baselines = orderedBaselines(manifest);

async function makeRadioFixture(options: {
  readonly sdVersion?: string;
  readonly fwVersion?: string;
  readonly rfVersion?: string;
  readonly templateId?: string;
} = {}) {
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const radio = await registry.upsertRadio({
    edgetxSerial: 'TX16S-TEST-001',
    name: 'RadioMaster TX16S',
  });
  const readings: Array<{ device: DeviceId; version: string; source: 'sd' | 'msp' }> = [];
  if (options.sdVersion !== undefined) {
    readings.push({ device: 'sd', version: options.sdVersion, source: 'sd' });
  }
  if (options.fwVersion !== undefined) {
    readings.push({ device: 'fw', version: options.fwVersion, source: 'sd' });
  }
  if (options.rfVersion !== undefined) {
    readings.push({ device: 'rf', version: options.rfVersion, source: 'msp' });
  }
  if (readings.length > 0) {
    await registry.recordRadioDetection(radio.id, readings);
  }
  if (options.templateId !== undefined) {
    const baseline = manifest.tryBaseline(options.templateId);
    if (baseline !== undefined) {
      await registry.applyRadioTemplate(radio.id, baseline);
    }
  }
  return { registry, radio: registry.getRadio(radio.id) };
}

function baseProps(
  radio: Radio,
  registry: Registry,
  overrides: Partial<RadioViewProps> = {},
): RadioViewProps {
  return {
    radio,
    sdMounted: false,
    liveDevices: new Set<DeviceId>(),
    activeMode: 'sd',
    activeTab: 'overview',
    busy: false,
    deviceActivity: undefined,
    manifest,
    baselines,
    registry,
    onApplyTemplate: vi.fn(async () => undefined),
    onRenameRadio: vi.fn(async () => undefined),
    onOpenSd: vi.fn(async () => undefined),
    onBackupSd: vi.fn(async () => undefined),
    onFlashFw: vi.fn(async () => undefined),
    onSyncLua: vi.fn(async () => undefined),
    onScanRf: vi.fn(async () => undefined),
    onFlashRf: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('renderRadioView', () => {
  it('renders mutually exclusive SD Card sub-view with only the sd row', async () => {
    const target = manifest.tryBaseline('rf-2.3.1')!;
    const { registry, radio } = await makeRadioFixture({
      sdVersion: target.installTarget('lua-suite')!,
      fwVersion: target.installTarget('edgetx')!,
      rfVersion: target.installTarget('elrs')!,
      templateId: target.id,
    });

    const root = document.createElement('div');
    renderRadioView(
      root,
      baseProps(radio, registry, {
        activeMode: 'sd',
        sdMounted: true,
        liveDevices: new Set<DeviceId>(['sd']),
      }),
    );

    expect(root.querySelector('.app-card[data-radio-mode="sd"]')).not.toBeNull();
    expect(root.querySelector('.app-card[data-radio-mode="rf"]')).toBeNull();
    expect([...root.querySelectorAll('tr[data-device-id]')].map((r) => r.getAttribute('data-device-id'))).toEqual([
      'sd',
    ]);
    expect(root.querySelector('tr[data-device-id="sd"] .app-dot')?.className).toBe('app-dot ok');
    const footerLabels = [...root.querySelectorAll('.app-card-footer button')].map((b) => b.textContent);
    expect(footerLabels).toContain('Backup SD');
    expect(footerLabels).toContain('Up to date');
  });

  it('renders mutually exclusive Firmware & RF sub-view with EdgeTX DFU and Internal RF rows', async () => {
    const { registry, radio } = await makeRadioFixture({
      sdVersion: '2.3.0',
      fwVersion: '2.10.0',
      rfVersion: '3.5.0',
      templateId: 'rf-2.3.1',
    });

    const root = document.createElement('div');
    renderRadioView(
      root,
      baseProps(radio, registry, {
        activeMode: 'rf',
        sdMounted: false,
        liveDevices: new Set<DeviceId>(['rf']),
      }),
    );

    expect(root.querySelector('.app-card[data-radio-mode="rf"]')).not.toBeNull();
    expect(root.querySelector('.app-card[data-radio-mode="sd"]')).toBeNull();
    expect([...root.querySelectorAll('tr[data-device-id]')].map((r) => r.getAttribute('data-device-id'))).toEqual([
      'fw',
      'rf',
    ]);

    // RF is live and outdated -> amber warn dot.
    expect(root.querySelector('tr[data-device-id="rf"] .app-dot')?.className).toBe('app-dot warn');
    // FW is recalled (not in liveDevices) -> idle dot, never live green/amber.
    expect(root.querySelector('tr[data-device-id="fw"] .app-dot')?.className).toBe('app-dot idle');

    // Shared header and tab bar structure.
    expect(root.querySelector('.app-header .app-title-text')?.textContent).toBe('RadioMaster TX16S');
    expect(root.querySelectorAll('.app-tab[role="tab"]')).toHaveLength(2);
    expect(root.querySelector('.app-card-footer button.primary')?.textContent).toBe('Update');
  });

  it('renders Up to date footer when both fw and rf have RowStatus.kind === up-to-date even when offline', async () => {
    const target = manifest.tryBaseline('rf-2.3.1')!;
    const { registry, radio } = await makeRadioFixture({
      fwVersion: target.installTarget('edgetx')!,
      rfVersion: target.installTarget('elrs')!,
      templateId: target.id,
    });

    const root = document.createElement('div');
    renderRadioView(
      root,
      baseProps(radio, registry, {
        activeMode: 'rf',
        liveDevices: new Set<DeviceId>(),
      }),
    );

    expect(root.querySelector('tr[data-device-id="fw"] .app-dot')?.className).toBe('app-dot idle');
    expect(root.querySelector('tr[data-device-id="rf"] .app-dot')?.className).toBe('app-dot idle');
    expect(root.querySelector('tr[data-device-id="fw"] .app-pill')?.textContent).toBe(
      'Last seen up to date',
    );
    expect(root.querySelector('tr[data-device-id="rf"] .app-pill')?.textContent).toBe(
      'Last seen up to date',
    );
    expect(root.querySelector('.app-card-footer button')?.textContent).toBe('Up to date');
  });
});
