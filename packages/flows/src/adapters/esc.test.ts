// SPDX-License-Identifier: GPL-3.0-only

/**
 * The ESC adapter, driven the way `applyPlan` drives it.
 *
 * The mock ESC here is the faithful one from core, and one of its properties
 * is doing all the work: `DeviceReset` sets `booted`, after which
 * `DeviceInitFlash` in the SAME 4-way session fails — exactly as a real AM32
 * ESC does. heliup once shipped a verify AFTER that reset and reported its
 * first complete hardware flash as a failure; nine tests passed because the
 * mock of the day kept answering. So the test that matters most here is the
 * one asserting that `verify()` speaks to nothing at all.
 */

import { describe, expect, it } from 'vitest';
import {
  FOURWAY_CMD,
  MSP,
  MSP_SET_PASSTHROUGH,
  MockFcDevice,
  MockSerialTransport,
  type MockFcConfig,
  type PlanAction,
} from '@heliup/core';
import { AM32_LAYOUT_SIZE, MockFourWayDevice } from '@heliup/upstream';
import { LinkSession } from '../state/session.js';
import { MockOwnedLink, seedEscFlash } from './mockLink.js';
import { EscDeviceAdapter } from './esc.js';
import { MemoryEscBackupStore } from '../testing/memoryStores.js';

const FAST_MSP = { timeoutMs: 500 };
const FAST_FOURWAY = { timeoutMs: 500 };
/** 6S at 4.1 V/cell — a pack an ESC write can be judged against. */
const HEALTHY_PACK = { cellCount: 6, capacity: 5000, voltage: 24.6, amps: 0 } as const;


function escAction(over: Partial<PlanAction> = {}): PlanAction {
  return {
    id: 'esc',
    device: 'esc',
    component: 'am32',
    kind: 'flash',
    current: '1.99',
    target: '2.20',
    reason: '1.99 does not satisfy 2.x; flash 2.20',
    dependsOn: [],
    requiresBackup: true,
    ...over,
  };
}

interface BenchOptions {
  readonly fc?: MockFcConfig;
  /**
   * ESCs actually wired up behind the FC's outputs. A far-side fact, so it is
   * handed to the mock ESC bank and not to the mock FC: real firmware relays
   * 4-way traffic to whatever is on the motor outputs and cannot see how many
   * answer. Defaults to 2, matching `escCount`.
   */
  readonly escsPresent?: number;
  readonly escIndex?: number;
  readonly imageBytes?: number;
  readonly imageVersion?: string;
  /**
   * The pack the mock FC reports over `MSP_BATTERY_STATE`. Omitting it models
   * an FC that will not answer that command at all, which is what "heliup
   * could not read the pack" actually IS on the wire.
   *
   * There is no stub here on purpose. The adapter used to take a `readBattery`
   * callback, and every test satisfied the gate by handing it an answer — so
   * the one thing the gate depends on, a real reading taken over a real link
   * at the last moment MSP works, was the one thing no test exercised.
   */
  readonly battery?: MockFcConfig['battery'];
  readonly confirm?: (lines: readonly string[]) => Promise<boolean>;
}

async function bench(options: BenchOptions = {}) {
  const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 31 });
  // The ESC bank behind the motor outputs. The mock FC is handed a factory
  // rather than a description of it, because a real FC has neither: it selects
  // a UART and pumps bytes. Keeping the concrete reference here is also what
  // lets the assertions below read `commands` — this test built the ESCs, so
  // it knows their type, where reaching through `MockFcDevice.fourway` would
  // only see the far side as the FC does, which is to say not at all.
  let escs: MockFourWayDevice | undefined;
  const device = new MockFcDevice(deviceEnd, {
    escCount: 2,
    battery: HEALTHY_PACK,
    ...options.fc,
    ...('battery' in options ? { battery: options.battery } : {}),
    fourWayDevice: (transport, onExit) =>
      (escs = new MockFourWayDevice(transport, {
        escCount: options.escsPresent ?? 2,
        version: '2.20',
        name: 'GOOSKY_3S_F421',
        onExit,
      })),
  });
  const seeds = seedEscFlash(device);
  const session = new LinkSession<MockOwnedLink>();
  const link = new MockOwnedLink(hostEnd);
  await session.adopt(link, 'RTFL 4.5.1');
  const backups = new MemoryEscBackupStore();
  const logs: string[] = [];
  const confirmed: string[][] = [];

  const adapter = new EscDeviceAdapter<MockOwnedLink>({
    session,
    aircraftId: 'aircraft-1',
    escIndex: options.escIndex ?? 0,
    image: Uint8Array.from({ length: options.imageBytes ?? 4096 }, (_, i) => (i * 11) & 0xff),
    ...(options.imageVersion !== undefined ? { imageVersion: options.imageVersion } : {}),
    backups,
    confirm:
      options.confirm ??
      (async (lines) => {
        confirmed.push([...lines]);
        return true;
      }),
    msp: FAST_MSP,
    fourWay: FAST_FOURWAY,
    // The 2 s settle is real and empirical, but it is the FC's wait for the
    // ESCs to notice a quiet signal line — there is nothing to wait for here.
    settleMs: 0,
    onLog: (message) => logs.push(message),
  });

  return { adapter, session, device, backups, logs, confirmed, link, seeds, escs: () => escs };
}

const WRITES = [
  FOURWAY_CMD.DeviceWrite,
  FOURWAY_CMD.DeviceWriteEEprom,
  FOURWAY_CMD.DevicePageErase,
  FOURWAY_CMD.DeviceEraseAll,
  FOURWAY_CMD.DeviceReset,
] as readonly number[];

describe('EscDeviceAdapter.backup', () => {
  it('returns the settings page and writes nothing at all', async () => {
    // The settings page is what a flash can destroy and no firmware image puts
    // back — a flash that silently changed motor direction or timing is a
    // crash on a heli's tail motor. And because the whole read is read-only,
    // every refusal below it costs nothing.
    const b = await bench();

    const artifact = await b.adapter.backup();

    expect(artifact).not.toBeNull();
    expect(artifact?.device).toBe('esc');
    expect((artifact?.data as Uint8Array).length).toBe(AM32_LAYOUT_SIZE);
    expect((artifact?.data as Uint8Array)[0]).toBe(0x01); // AM32 boot marker
    expect(artifact?.label).toContain('GOOSKY_3S_F421');
    const commands = b.escs()?.commands ?? [];
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((command) => WRITES.includes(command))).toEqual([]);
    // The 4-way session remains open for apply(); clean it up explicitly here
    // since this standalone test stops after backup().
    expect(b.session.canOperate).toBe(false);
    b.adapter.beginAction(escAction());
  }, 20_000);

  it('fails rather than returning null when the ESC cannot be read, exiting 4-way and retaking the link', async () => {
    // null means "this device genuinely has nothing to back up". An ESC that
    // did not answer is not that, and papering over it here would let a flash
    // start against a device heliup never identified.
    const b = await bench({ fc: { escCount: 2 }, escsPresent: 0 });

    await expect(b.adapter.backup()).rejects.toThrow(/could not be read/);
    expect(b.escs()?.exited).toBe(true);
    expect(b.device.inPassthrough).toBe(false);
    expect(b.session.canOperate).toBe(true);
    expect(b.session.link.detail).toBe('ESC 0 backup failed');
  }, 20_000);

  it('shares one 4-way session across backup and apply, and takes the link back afterwards', async () => {
    const b = await bench({ imageVersion: '2.20' });
    await b.adapter.backup();
    await b.adapter.apply({ action: escAction() });

    // One passthrough entry, one pack sample, one flash + reset + exit.
    expect(
      b.device.receivedCommands.filter((c) => c === MSP_SET_PASSTHROUGH),
    ).toHaveLength(1);
    expect(
      b.device.receivedCommands.filter((c) => c === MSP.BATTERY_STATE),
    ).toHaveLength(1);
    expect(b.escs()?.resets).toBe(1);
    expect(b.escs()?.exited).toBe(true);
    expect(b.device.inPassthrough).toBe(false);
    // Handed to the 4-way interface and handed back: the phase has to follow,
    // or nothing else is allowed to touch a link that is in fact fine.
    expect(b.session.canOperate).toBe(true);
    expect(b.session.link.detail).toBe('ESC 0 updated');
  }, 30_000);

  it('exits 4-way and retakes the link when apply fails after backup', async () => {
    const b = await bench({ imageVersion: '2.20', confirm: async () => false });
    await b.adapter.backup();

    await expect(b.adapter.apply({ action: escAction() })).rejects.toThrow(/not confirmed/);
    expect(
      b.device.receivedCommands.filter((c) => c === MSP_SET_PASSTHROUGH),
    ).toHaveLength(1);
    expect(b.escs()?.erasedPages ?? []).toEqual([]);
    expect(b.escs()?.exited).toBe(true);
    expect(b.device.inPassthrough).toBe(false);
    expect(b.session.canOperate).toBe(true);
  }, 20_000);
});

describe('EscDeviceAdapter.detect', () => {
  it('reads the AM32 version through the FC', async () => {
    const b = await bench();
    expect(await b.adapter.detect()).toEqual({
      component: 'am32',
      version: '2.20',
      source: 'msp',
    });
  }, 20_000);

  it('reports an ESC that did not answer as not detected', async () => {
    const b = await bench({ fc: { escCount: 2 }, escsPresent: 0 });
    expect(await b.adapter.detect()).toBeNull();
  }, 20_000);
});

describe('EscDeviceAdapter.apply', () => {
  it('refuses to start when the FC will not report the pack', async () => {
    // An ESC write cannot be aborted half way to save a battery, so the pack
    // is checked before the first page erase and never again. No reading is a
    // refusal, not a shrug. `battery: undefined` makes the mock answer
    // MSP_BATTERY_STATE with an error frame, which is what an FC that does not
    // support the command really does.
    const b = await bench({ battery: undefined });

    await expect(b.adapter.apply({ action: escAction() })).rejects.toThrow(
      /did not answer MSP_BATTERY_STATE/,
    );

    expect(b.escs()?.erasedPages ?? []).toEqual([]);
    expect(
      (b.escs()?.commands ?? []).filter((c) => c === FOURWAY_CMD.DeviceWrite),
    ).toEqual([]);
  }, 20_000);

  it('reads the pack over MSP, on this link, immediately before passthrough', async () => {
    // The gate has been broken twice, both times by answering "is there a
    // charged pack on this helicopter" from somewhere other than the wire: a
    // cache a re-detect had cleared, then a cache only the ESC scan ever
    // filled. So what is asserted here is not the verdict but WHERE the fact
    // came from — a real MSP_BATTERY_STATE on the same link, after the FC's
    // identification and before MSP_SET_PASSTHROUGH ends MSP on it.
    const b = await bench({ imageVersion: '2.20' });

    await b.adapter.apply({ action: escAction() });

    const asked = b.device.receivedCommands.indexOf(MSP.BATTERY_STATE);
    const handedOver = b.device.receivedCommands.indexOf(MSP_SET_PASSTHROUGH);
    expect(asked).toBeGreaterThan(-1);
    expect(handedOver).toBeGreaterThan(asked);
    // Cell count here, voltage in the gate's own line — one pack, one report.
    expect(b.logs.join('\n')).toContain('pack sampled: 6S');
    expect(b.logs.join('\n')).toContain('24.60 V');
  }, 30_000);

  it('refuses an image that is not the version the action asks for', async () => {
    // Wrong firmware, and nothing downstream would catch it: the flash checks
    // the bytes it was handed, not what they are.
    const b = await bench({ imageVersion: '2.19' });

    await expect(b.adapter.apply({ action: escAction({ target: '2.20' }) })).rejects.toThrow(
      /AM32 2.19 but this action targets 2.20/,
    );

    // Refused before passthrough was even entered.
    expect(b.device.fourway).toBeUndefined();
  });

  it('writes, verifies, and resets LAST', async () => {
    const b = await bench({ imageVersion: '2.20' });

    await b.adapter.apply({ action: escAction() });

    const commands = b.escs()?.commands ?? [];
    const reset = commands.lastIndexOf(FOURWAY_CMD.DeviceReset);
    expect(reset).toBeGreaterThan(-1);
    expect(b.escs()?.resets).toBe(1);
    // Everything that reads or writes the ESC happened BEFORE the reset. The
    // reset is what takes it out of its bootloader, so anything after it that
    // opens with DeviceInitFlash fails — that ordering reported heliup's first
    // complete hardware flash as a failure when it was the other way round.
    expect(commands.lastIndexOf(FOURWAY_CMD.DeviceWrite)).toBeLessThan(reset);
    expect(commands.lastIndexOf(FOURWAY_CMD.DeviceRead)).toBeLessThan(reset);
    // Nothing but leaving the interface follows it. The mock only clears its
    // `booted` flag on InterfaceExit, because a fresh 4-way session bit-bangs
    // the ESC back INTO its bootloader — which is precisely why the verify has
    // to happen before the reset and inside the same session.
    expect(commands.slice(reset + 1)).toEqual([FOURWAY_CMD.InterfaceExit]);
  }, 30_000);

  it('stores a byte-exact backup of the old firmware before erasing anything', async () => {
    const b = await bench({ imageVersion: '2.20' });

    await b.adapter.apply({ action: escAction() });

    expect(b.seeds()).toBeGreaterThan(0); // the ESC really did hold firmware
    const stored = await b.backups.list('aircraft-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.escIndex).toBe(0);
    expect(stored[0]?.version).toBe('2.20');
    expect(stored[0]?.application.length).toBeGreaterThan(0);
    // A backup nothing can restore is a comfort, not a safety net: the hash is
    // what a restore checks itself against before writing it back.
    expect(stored[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it('shows the operator the plan before the first page erase', async () => {
    const b = await bench({ imageVersion: '2.20', confirm: async () => false });

    await expect(b.adapter.apply({ action: escAction() })).rejects.toThrow(/not confirmed/);

    expect(b.escs()?.erasedPages ?? []).toEqual([]);
  }, 20_000);

  it('walks away from the link when the ESC work fails mid-passthrough', async () => {
    // Four outputs, one ESC wired, and the plan aimed at index 2. The FC's
    // link state is unknown afterwards, so the port is abandoned — never
    // closed, the device may be rebooting — and the app reconnects.
    const b = await bench({ fc: { escCount: 4 }, escsPresent: 1, escIndex: 2 });

    await expect(b.adapter.apply({ action: escAction() })).rejects.toThrow();

    expect(b.link.closes).toBe(0);
    expect(b.link.abandons).toBe(1);
    expect(b.session.mayAutoReconnect).toBe(true);
    // No evidence, so no verification.
    expect(await b.adapter.verify('2.20')).toBe(false);
  }, 20_000);

  it('rejects an action it cannot run', async () => {
    const b = await bench();
    await expect(
      b.adapter.apply({ action: escAction({ kind: 'sync-files' }) }),
    ).rejects.toThrow(/cannot run a "sync-files" action/);
  });

  it('refuses a restore step whose backup is not in the store — before passthrough', () => {
    // `restore-image` and `restore-settings` ARE this adapter's work now: the
    // ESC card's `Restore firmware…` and `Restore settings…` buttons were a
    // second orchestration that never touched `applyPlan`, and they are gone.
    // A step naming a backup the store no longer holds has to fail while
    // refusing is still free, which is before the 4-way interface is entered.
    return bench().then(async (b) => {
      await expect(
        b.adapter.apply({ action: escAction({ kind: 'restore-image', backupId: 'gone' }) }),
      ).rejects.toThrow(/no longer stored/);
      await expect(
        b.adapter.apply({ action: escAction({ kind: 'restore-image' }) }),
      ).rejects.toThrow(/names no backup/);
      expect(b.link.abandons).toBe(0);
    });
  });
});

describe('EscDeviceAdapter.verify', () => {
  it('is false with no evidence at all', async () => {
    const b = await bench();
    expect(await b.adapter.verify('2.20')).toBe(false);
  });

  it('reports what the flash proved WITHOUT touching the ESC again', async () => {
    const b = await bench({ imageVersion: '2.20' });
    await b.adapter.apply({ action: escAction() });
    const before = (b.escs()?.commands ?? []).length;

    expect(await b.adapter.verify('2.20')).toBe(true);

    // Not one more byte on the wire. The ESC is out of its bootloader by now
    // and would answer DeviceInitFlash with D_GENERAL_ERROR; and its settings
    // page still reports the OLD version, because the new firmware only
    // rewrites that when it first boots. Asking would produce a confident
    // wrong answer either way.
    expect((b.escs()?.commands ?? []).length).toBe(before);
  }, 30_000);

  it('is false when the image was not the version being verified', async () => {
    const b = await bench({ imageVersion: '2.20' });
    await b.adapter.apply({ action: escAction() });

    expect(await b.adapter.verify('2.21')).toBe(false);
  }, 30_000);

  it('forgets its evidence when a new action starts', async () => {
    const b = await bench({ imageVersion: '2.20' });
    await b.adapter.apply({ action: escAction() });
    expect(await b.adapter.verify('2.20')).toBe(true);

    b.adapter.beginAction(escAction({ target: '2.21' }));

    expect(await b.adapter.verify('2.20')).toBe(false);
  }, 30_000);
});
