// SPDX-License-Identifier: GPL-3.0-only

/**
 * End-to-end story on mocks — the M0 proof that the pieces compose:
 *
 *   detect a mock FC over MSP → anchor an aircraft to its STM32 uid →
 *   resolve the manifest → snapshot → plan an upgrade (with a shared-Lua
 *   warning) → apply with mock adapters → verify → roll back to the
 *   snapshot as a unit.
 */

import { describe, expect, it } from 'vitest';
import { MockDeviceAdapter } from './adapters/mock.js';
import { evaluateBaseline, loadManifest } from './manifest/resolve.js';
import { componentVersionsOf, intentFor } from './registry/types.js';
import type { DeviceId } from './devices.js';
import { MspClient, readFcIdentity } from './msp/client.js';
import { MockFcDevice } from './msp/mockDevice.js';
import { applyPlan } from './plan/executor.js';
import { planRollback, planUpgrade } from './plan/planner.js';
import { Registry } from './registry/registry.js';
import { MemoryRegistryStore } from './registry/store.js';
import { MockSerialTransport } from './transport/mock.js';
import { FIXTURE_MANIFEST } from './testing/fixtures.js';

describe('heliup end-to-end on mocks', () => {
  it('runs detect → plan → apply → rollback as one coherent flow', async () => {
    // -- Detect: a Goosky S2 running last era's firmware, over mock MSP.
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 5 });
    new MockFcDevice(deviceEnd, {
      variant: 'RTFL',
      fcVersion: '2.1.2',
      uid: 'cafe0123beef4567deadd00d',
      boardId: 'GSKY',
    });
    const msp = new MspClient(hostEnd, { timeoutMs: 200 });
    await msp.open();
    const identity = await readFcIdentity(msp);
    expect(identity.variant).toBe('RTFL');
    await msp.close();

    // -- Register: aircraft anchored to the STM32 uid; radio linked to it,
    //    plus a second aircraft that stays on the old template.
    const manifest = loadManifest(FIXTURE_MANIFEST);
    const registry = await Registry.open(new MemoryRegistryStore(), { manifest });
    const aircraft = await registry.upsertAircraft({
      stm32Uid: identity.uid,
      name: 'Goosky S2 Ultra',
      hardwareTarget: 'GOOSKY_S2',
    });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: identity.fcVersion, source: 'msp' },
      { device: 'rx', version: '3.4.3', source: 'msp' },
      { device: 'esc', version: '4.4.0', source: 'msp' },
    ]);
    const radio = await registry.upsertRadio({ edgetxSerial: 'TX15S-MAX-001', name: 'TX15S Max' });
    await registry.recordRadioDetection(radio.id, [
      { device: 'fw', version: '2.9.0', source: 'sd' },
      { device: 'sd', version: '2.1.2', source: 'sd' },
      { device: 'rf', version: '3.4.3', source: 'manual' },
    ]);
    await registry.link(radio.id, aircraft.id);
    const nightFury = await registry.upsertAircraft({ stm32Uid: 'f'.repeat(24), name: 'Second heli' });
    await registry.applyAircraftTemplate(nightFury.id, manifest.baseline('rf-2.1-stable'));
    await registry.link(radio.id, nightFury.id);

    // -- Apply the template (materialising per-device intents) and snapshot
    //    before changing anything.
    const targetBaseline = manifest.latest('stable')!;
    expect(targetBaseline.id).toBe('rf-2.2-stable');
    await registry.applyAircraftTemplate(aircraft.id, targetBaseline);
    await registry.applyRadioTemplate(radio.id, targetBaseline);
    const snapshot = await registry.addSnapshot(aircraft.id, {
      baselineId: 'rf-2.1-stable',
      versions: { rotorflight: '2.1.2', elrs: '3.4.3', am32: '4.4.0' },
      settingsDump: 'diff all\nset gov_headspeed = 4400',
    });

    // -- Plan: full-system diff, flagging the shared-Lua break for the
    //    second aircraft before anything is flashed.
    // Computed HERE, from the links, rather than by a registry resolver.
    // "Which baseline is this radio managed against" must never consult links —
    // it is the radio's own pin. But "would this suite break other aircraft
    // that share the radio" is a different question, and a caller holding the
    // links may legitimately answer it and hand the result to the planner.
    const otherBaselineIds = [
      ...new Set(
        registry
          .aircraftLinkedTo(radio.id)
          .filter((linked) => linked.id !== aircraft.id)
          .map((linked) => linked.appliedTemplate?.templateId)
          .filter((id): id is string => id !== undefined),
      ),
    ];
    // The (reading, intent) pairs the planner takes now: readings off the
    // registry's devices, intents resolved per id with `intentFor`.
    const readingsOf = (machine: {
      devices: Readonly<Record<string, { readonly version: string } | undefined>>;
      intents?: Parameters<typeof intentFor>[0];
    }): Record<string, { version?: string; intent?: ReturnType<typeof intentFor> }> =>
      Object.fromEntries(
        Object.entries(machine.devices)
          .filter((entry): entry is [string, { version: string }] => entry[1] !== undefined)
          .map(([id, d]) => [
            id,
            {
              version: d.version,
              ...(intentFor(machine.intents, id as DeviceId) !== undefined
                ? { intent: intentFor(machine.intents, id as DeviceId) }
                : {}),
            },
          ]),
      );
    const plan = planUpgrade({
      manifest,
      aircraft: {
        id: aircraft.id,
        hardwareTarget: 'GOOSKY_S2',
        devices: readingsOf(registry.getAircraft(aircraft.id)),
      },
      radio: {
        id: radio.id,
        devices: readingsOf(registry.getRadio(radio.id)),
        otherLinkedBaselines: otherBaselineIds.map((id) => manifest.baseline(id)),
      },
    });
    // `fw` is a NOOP now, not `manual`: the template only ranges over
    // EdgeTX (`>=2.10`), so no intent was materialised and heliup plans
    // nothing for it — the no-intent warning says so.
    expect(plan.actions.map((a) => `${a.id}:${a.kind}`)).toEqual([
      'fc:flash',
      'esc:flash',
      'rx:flash',
      'fw:noop',
      'sd:sync-files',
      'rf:flash',
    ]);
    expect(plan.warnings.map((w) => w.code)).toContain('shared-lua-conflict');

    // -- Apply with mock adapters; backups precede every change.
    const adapters = {
      fc: new MockDeviceAdapter({ device: 'fc', component: 'rotorflight', version: '2.1.2' }),
      esc: new MockDeviceAdapter({ device: 'esc', component: 'am32', version: '4.4.0' }),
      'elrs-rx': new MockDeviceAdapter({ device: 'elrs-rx', component: 'elrs', version: '3.4.3' }),
      'radio-sd': new MockDeviceAdapter({ device: 'radio-sd', component: 'lua-suite', version: '2.1.2' }),
      'elrs-tx': new MockDeviceAdapter({ device: 'elrs-tx', component: 'elrs', version: '3.4.3' }),
    };
    const report = await applyPlan(plan, { adapters });
    expect(report.ok).toBe(true);
    expect(report.results.find((r) => r.actionId === 'fw')?.status).toBe('noop');
    expect(adapters.fc.calls.slice(0, 2)).toEqual(['backup', 'apply:flash']);

    // -- Re-detect and confirm the aircraft now satisfies the new baseline.
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'fc', version: adapters.fc.version!, source: 'mock' },
      { device: 'rx', version: adapters['elrs-rx'].version!, source: 'mock' },
      { device: 'esc', version: adapters.esc.version!, source: 'mock' },
    ]);
    const evaluation = evaluateBaseline(
      targetBaseline,
      componentVersionsOf(registry.getAircraft(aircraft.id).devices),
    );
    expect(evaluation.ok).toBe(true);

    // -- Roll back to the pre-upgrade snapshot as a unit.
    const rollback = planRollback({
      snapshot: registry.getSnapshot(aircraft.id, snapshot.id),
      manifest,
      aircraft: {
        id: aircraft.id,
        hardwareTarget: 'GOOSKY_S2',
        devices: readingsOf(registry.getAircraft(aircraft.id)),
      },
    });
    expect(rollback.actions.map((a) => `${a.id}:${a.kind}`)).toEqual([
      'fc:flash',
      'esc:flash',
      'rx:flash',
      'fc-settings:restore-settings',
    ]);
    const rollbackReport = await applyPlan(rollback, { adapters });
    expect(rollbackReport.ok).toBe(true);
    expect(adapters.fc.version).toBe('2.1.2');
    expect(adapters.esc.version).toBe('4.4.0');
    expect(adapters['elrs-rx'].version).toBe('3.4.3');
    expect(adapters.fc.restoredSnapshots).toEqual([snapshot.id]);
  });
});
