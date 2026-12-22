// SPDX-License-Identifier: GPL-3.0-only

/**
 * The job layer is where heliup stops being four flashers and becomes a
 * package manager, so these tests are about the claims a job makes rather than
 * about the planner, which has its own.
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  loadManifest,
} from '@heliup/core';
import { type EscScanResult } from '@heliup/upstream';
import manifestJson from '@heliup/manifest/data/manifest.json';
import { detectAircraft, type DetectResult } from '../detect.js';
import { planAircraftJob, planRollbackJob } from './job.js';

const FAST_MSP = { timeoutMs: 500 };
const manifest = loadManifest(manifestJson);

async function detect(fcVersion = '4.5.1'): Promise<DetectResult> {
  const [host, device] = MockSerialTransport.pair({ chunkSize: 6 });
  new MockFcDevice(device, { fcVersion, uid: 'cafe0123beef4567deadd00d' });
  const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
  const result = await detectAircraft({ transport: host, registry, msp: FAST_MSP });
  // The intents the plans below derive from: the rf-2.2-stable template
  // (rotorflight 4.5.1, am32 2.20, elrs 4.1.0 in the shipped manifest),
  // applied. The registry mutates the record the result holds.
  await registry.applyAircraftTemplate(result.aircraft.id, manifest.baseline('rf-2.2-stable'));
  return result;
}

/** An ESC sweep whose entries carry only what the job layer reads. */
const escs = (...versions: string[]): EscScanResult =>
  ({
    escCount: versions.length,
    exited: true,
    escs: versions.map((version, index) => ({
      index,
      info: { version, name: 'GOOSKY_3S_F421' },
    })),
  }) as unknown as EscScanResult;

describe('planning a whole aircraft onto a baseline', () => {
  it('plans against the MCU target, not the board name', async () => {
    // Rotorflight ships per-MCU unified images keyed by targetName
    // (STM32F405). Planning against the board name (GOOSKY_F4MINI) resolves no
    // artifact, and the job would offer a flash it cannot perform.
    const result = await detect();
    const { plan } = planAircraftJob({ detect: result, manifest });
    expect(plan.aircraftId).toBe(result.aircraft.id);
    // An upgrade plan names no baseline: it is derived per device from the
    // aircraft's own intents.
    expect(plan.targetBaselineId).toBeUndefined();
  });

  it('says so when no ESC has been read, rather than planning silently around it', async () => {
    const result = await detect();
    const { notes } = planAircraftJob({ detect: result, manifest });
    expect(notes.map((note) => note.message).join('\n')).toMatch(/No ESC has been read/);
  });
});

describe('two ESCs, a step each', () => {
  it('gives each ESC its own step, judged from its own reading', async () => {
    // An S2 Ultra has a main and a motorised tail. This used to collapse them
    // into ONE version — the oldest — so the job planned a WRITE to an ESC that
    // was already correct, and the note had to admit heliup could not say which
    // one changed. Every unnecessary flash is another erase and another window
    // for a power loss to land on a tail motor.
    const result = await detect();
    const { plan, notes } = planAircraftJob({
      detect: result,
      manifest,
      escs: escs('2.20', '2.17'),
    });
    const steps = plan.actions.filter((action) => action.device === 'esc');
    expect(steps.map((action) => action.id)).toEqual(['esc-0', 'esc-1']);
    expect(steps.map((action) => action.current)).toEqual(['2.20', '2.17']);
    expect(steps.map((action) => action.escIndex)).toEqual([0, 1]);

    const said = notes.map((note) => note.message).join('\n');
    expect(said).toMatch(/not running the same firmware/);
    expect(said).toMatch(/2\.17/);
    expect(said).toMatch(/2\.20/);
    // No longer a warning, and no longer an admission: divergent ESCs are a
    // thing heliup now handles rather than a limitation it has to confess.
    expect(said).toMatch(/own step/);
    expect(said).not.toMatch(/cannot tell you which one changed/);
    expect(notes.some((note) => note.severity === 'warning')).toBe(false);
  });

  it('keeps the ESC that is already correct out of the writing', async () => {
    // The whole point. The baseline's am32 spec accepts what the main is running,
    // so its step is a noop and only the laggard is a flash.
    const result = await detect();
    const target = manifest.baseline('rf-2.2-stable').installTarget('am32');
    const { plan } = planAircraftJob({
      detect: result,
      manifest,
      escs: escs(target ?? '2.20', '1.94'),
    });
    const byId = new Map(plan.actions.map((action) => [action.id, action]));
    expect(byId.get('esc-0')?.kind).toBe('noop');
    expect(byId.get('esc-1')?.kind).toBe('flash');
  });

  it('says nothing when they agree', async () => {
    const result = await detect();
    const { notes } = planAircraftJob({
      detect: result,
      manifest,
      escs: escs('2.20', '2.20'),
    });
    expect(notes.map((note) => note.message).join('\n')).not.toMatch(/not running the same/);
  });

  it('prefers Registry.devices per-ESC versions over stale esc scan readings', async () => {
    const result = await detect();
    const target = manifest.baseline('rf-2.2-stable').installTarget('am32') ?? '2.20';
    result.aircraft.devices['esc-0'] = {
      version: target,
      source: 'msp',
      detectedAt: '2026-08-01T00:00:00.000Z',
      firmwareName: 'GOOSKY_3S_F421',
    };
    result.aircraft.devices['esc-1'] = {
      version: target,
      source: 'msp',
      detectedAt: '2026-08-01T00:00:00.000Z',
      firmwareName: 'GOOSKY_3S_F421',
    };
    // Stale remembered readings still show 1.94 on both ESCs.
    const { plan, notes } = planAircraftJob({
      detect: result,
      manifest,
      escs: escs('1.94', '1.94'),
    });
    const byId = new Map(plan.actions.map((action) => [action.id, action]));
    expect(byId.get('esc-0')?.kind).toBe('noop');
    expect(byId.get('esc-1')?.kind).toBe('noop');
    expect(notes.map((note) => note.message).join('\n')).not.toMatch(/not running the same/);
  });
});

describe('rolling an aircraft back as a unit', () => {
  it('targets the versions the snapshot recorded', async () => {
    // The half of the differentiator that has never existed in the app: a
    // snapshot stores what was running so the WHOLE aircraft can be put back,
    // rather than an operator reconstructing it device by device from memory.
    const result = await detect('4.6.0');
    const { plan } = planRollbackJob({
      detect: result,
      manifest,
      snapshot: {
        id: 'snap-1',
        takenAt: '2026-08-01T00:00:00.000Z',
        baselineId: 'rf-2.2-stable',
        versions: { rotorflight: '4.5.1' },
      },
    });
    const fc = plan.actions.find((action) => action.device === 'fc');
    expect(fc?.target).toBe('4.5.1');
    expect(fc?.current).toBe('4.6.0');
  });

  it('brings an imported snapshot with a failed identity check back with its warning', async () => {
    // The import path records identityVerified precisely so the warning
    // reappears HERE, at the moment those settings would be written to a
    // helicopter — another aircraft's servo trims and swashplate geometry.
    const result = await detect();
    const { notes } = planRollbackJob({
      detect: result,
      manifest,
      snapshot: {
        id: 'snap-2',
        takenAt: '2026-08-01T00:00:00.000Z',
        versions: { rotorflight: '4.5.1' },
        origin: 'import',
        identityVerified: false,
      },
    });
    expect(notes.map((note) => note.message).join('\n')).toMatch(/another helicopter/);
  });
});
