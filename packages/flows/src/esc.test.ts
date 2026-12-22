// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import {
  MSP,
  MspClient,
  MemoryByteStore,
  MemoryRegistryStore,
  MockFcDevice,
  MockSerialTransport,
  Registry,
  type MockFcConfig,
} from '@heliup/core';
import { type EscScanResult } from '@heliup/upstream';
import {
  am32TimingAdvanceDegrees,
  describeEsc,
  escSettingLines,
  scanAircraftEscs,
  updateAircraftEsc,
  enterPassthroughSamplingPack,
  sharedEscName,
} from './esc.js';
import { MockFourWayDevice } from '@heliup/upstream';
import { MemoryEscBackupStore } from './testing/memoryStores.js';
import { JournalEscBackupStore } from './registry/journalEscBackups.js';
import { seedEscFlash } from './adapters/mockLink.js';

/**
 * A mock FC with an ESC bank behind its motor outputs.
 *
 * `escVersion` and `escsPresent` describe the ESCs, not the FC, so they are
 * given to the mock ESC bank here: a real FC hands the link over and cannot
 * see what answers on the far side. `escCount` stays an FC fact — it is the
 * number of motor outputs, and the FC answers `MSP_SET_PASSTHROUGH` with it
 * whether or not anything is plugged into them.
 */
async function fleet(
  config: MockFcConfig & { readonly escVersion?: string; readonly escsPresent?: number },
) {
  const { escVersion, escsPresent, ...fc } = config;
  const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
  const fcDevice = new MockFcDevice(device, {
    ...fc,
    fourWayDevice: (transport, onExit) =>
      new MockFourWayDevice(transport, {
        escCount: escsPresent ?? fc.escCount ?? 0,
        ...(escVersion !== undefined ? { version: escVersion } : {}),
        onExit,
      }),
  });
  const registry = await Registry.open(new MemoryRegistryStore());
  const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
  return { host, device: fcDevice, registry, aircraftId: aircraft.id };
}

describe('scanAircraftEscs', () => {
  it('records the ESC version against the aircraft', async () => {
    const { host, registry, aircraftId } = await fleet({ escCount: 2, escVersion: '2.20' });

    const outcome = await scanAircraftEscs({ transport: host, registry, aircraftId });

    expect(outcome.recordedVersion).toBe('2.20');
    expect(outcome.mixed).toBe(false);
    expect(registry.getAircraft(aircraftId).devices.esc?.version).toBe('2.20');
    // A changed ESC version on a later scan is heliup's component-swap signal,
    // so the detection has to go through the registry, not just the screen.
    expect(registry.getAircraft(aircraftId).devices.esc?.source).toBe('msp');
  });

  it('records nothing when no ESC answers, rather than inventing a version', async () => {
    // Four outputs configured, nothing wired to any of them.
    const { host, registry, aircraftId } = await fleet({ escCount: 4, escsPresent: 0 });

    const outcome = await scanAircraftEscs({ transport: host, registry, aircraftId });

    expect(outcome.recordedVersion).toBeUndefined();
    expect(outcome.result.escs).toHaveLength(4);
    expect(registry.getAircraft(aircraftId).devices.esc).toBeUndefined();
  });

  it('leaves the 4-way interface so the link is usable afterwards', async () => {
    const { host, registry, aircraftId } = await fleet({ escCount: 1 });
    const outcome = await scanAircraftEscs({ transport: host, registry, aircraftId });
    expect(outcome.result.exited).toBe(true);
  });

  it('records per-ESC versions and clears stale collective esc when ESCs disagree', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 11 });
    new MockFcDevice(device, {
      escCount: 2,
      fourWayDevice: (transport, onExit) => {
        const bank = new MockFourWayDevice(transport, {
          escCount: 2,
          version: '2.20',
          name: 'GOOSKY_3S_F421',
          onExit,
        });
        // Patch ESC 0 settings page to AM32 2.22 while ESC 1 remains 2.20.
        const esc0 = bank.flash.get(0)!;
        esc0.set(0x7c00 + 3, 2);
        esc0.set(0x7c00 + 4, 22);
        return bank;
      },
    });
    const registry = await Registry.open(new MemoryRegistryStore());
    const aircraft = await registry.upsertAircraft({ stm32Uid: 'a'.repeat(24) });
    await registry.recordAircraftDetection(aircraft.id, [
      { device: 'esc', version: '2.20', source: 'msp' },
    ]);

    const outcome = await scanAircraftEscs({ transport: host, registry, aircraftId: aircraft.id });
    const devices = registry.getAircraft(aircraft.id).devices;
    expect(outcome.mixed).toBe(true);
    expect(outcome.recordedVersion).toBeUndefined();
    expect(devices['esc-0']).toMatchObject({ version: '2.22', source: 'msp', firmwareName: 'GOOSKY_3S_F421' });
    expect(devices['esc-1']).toMatchObject({ version: '2.20', source: 'msp', firmwareName: 'GOOSKY_3S_F421' });
    expect(devices.esc).toBeUndefined();
  });
});

describe('the pack an ESC write is gated on', () => {
  /**
   * The gate has been unpassable on real hardware TWICE, and both times the
   * cause was the same shape: it depended on a reading somebody had taken
   * EARLIER, and something invalidated it.
   *
   * First a re-detect cleared the session cache seconds after a scan filled
   * it. Then only the ESC scan ever wrote to that cache, so an aircraft
   * showing "12.17 V · 3S · 4.06 V/cell" on screen was refused for having no
   * reading at all. Neither is a battery problem — both are cache
   * invalidation.
   *
   * So the reading is taken on the way INTO passthrough, on the MSP client
   * `updateAircraftEsc` already holds, microseconds before the FC stops
   * answering. Nothing can go stale in between because there is no "between".
   */
  it('reads the pack itself, with no reading supplied by the caller', async () => {
    const { host, aircraftId } = await fleet({
      escCount: 1,
      escVersion: '2.20',
      battery: { cellCount: 3, voltage: 12.17 },
    });
    const logs: string[] = [];
    // No `battery` option at all — the caller supplies nothing, which is the
    // case that used to refuse.
    await updateAircraftEsc({
      transport: host,
      aircraftId,
      escIndex: 0,
      image: new Uint8Array(256),
      backups: new MemoryEscBackupStore(),
      confirm: async () => false, // Stop before writing; the gate is the subject.
      onLog: (message) => logs.push(message),
    }).catch(() => undefined);

    const said = logs.join('\n');
    // The pack is reported ONCE: the cell count as it is sampled here, the
    // voltage and the verdict together in `updateEscFirmware`, where the gate
    // that acts on them lives. It used to be two lines a line apart, both
    // carrying the voltage.
    expect(said).toContain('pack sampled: 3S');
    expect(said).toContain('12.17 V');
    expect(said).toContain('V/cell');
    expect(said.match(/12\.17/g) ?? []).toHaveLength(1);
    // ...and it never reported the refusal that three bench sessions saw.
    expect(said).not.toContain('no battery reading was taken');
  });

  it('says the FC did not answer, rather than pretending nobody asked', async () => {
    // An FC that serves no MSP_BATTERY_STATE at all. `updateEscFirmware` still
    // refuses — that is core's gate — but the log says heliup ASKED.
    const { host, aircraftId } = await fleet({ escCount: 1, escVersion: '2.20' });
    const logs: string[] = [];
    await updateAircraftEsc({
      transport: host,
      aircraftId,
      escIndex: 0,
      image: new Uint8Array(256),
      backups: new MemoryEscBackupStore(),
      confirm: async () => false,
      onLog: (message) => logs.push(message),
    }).catch(() => undefined);
    expect(logs.join('\n')).toContain('did not answer with a pack reading');
  });
});

describe('the pack sample before passthrough', () => {
  it('asks again when a still-settling FC misses the first request', async () => {
    const { host } = await fleet({ escCount: 1, battery: { cellCount: 3, voltage: 12.17 } });
    const real = MspClient.prototype.request;
    let dropped = false;
    const spy = vi.spyOn(MspClient.prototype, 'request').mockImplementation(async function (
      this: MspClient,
      ...args: Parameters<typeof real>
    ) {
      if (args[0] === MSP.BATTERY_STATE && !dropped) {
        dropped = true;
        throw new Error('MSP command 130 timed out');
      }
      return real.apply(this, args);
    });
    const logs: string[] = [];
    const battery = await enterPassthroughSamplingPack(host, (m) => logs.push(m), { settleMs: 1 });
    spy.mockRestore();
    expect(dropped).toBe(true);
    expect(battery?.cellCount).toBe(3);
    expect(logs.join('\n')).not.toContain('did not answer with a pack reading');
  });
});

describe('the journal record of an ESC write', () => {
  it('a completed write appends firmware entries: the backup capture and the write itself', async () => {
    const { host, device, registry, aircraftId } = await fleet({
      escCount: 1,
      escVersion: '2.20',
      battery: { cellCount: 3, voltage: 12.17 },
    });
    // A blank ESC refuses a flash (nothing worth backing up); give it firmware.
    seedEscFlash(device);
    const outcome = await updateAircraftEsc({
      transport: host,
      aircraftId,
      escIndex: 0,
      image: Uint8Array.from({ length: 4096 }, (_, i) => (i * 11) & 0xff),
      backups: new JournalEscBackupStore({ registry, bytes: new MemoryByteStore() }),
      version: '2.21',
      journal: { registry },
      confirm: async () => true,
    });
    expect(outcome.verified).toBe(true);

    const firmware = registry.journalEntries(aircraftId, { device: 'esc-0', facet: 'firmware' });
    expect(firmware.map((entry) => entry.cause)).toEqual(['write', 'capture']);
    // The write names what it wrote; the capture is the way back.
    expect(firmware[0]?.version).toBe('2.21');
    expect(firmware[0]?.fingerprint.subject).toBe('firmware-image');
    expect(firmware[1]?.escBackup?.id).toBe(outcome.backupId);
    // The settings page travelled too, on its own facet.
    expect(
      registry.journalEntries(aircraftId, { device: 'esc-0', facet: 'settings' }),
    ).toHaveLength(1);
    // Registry.devices['esc-0'] updated immediately alongside the journal.
    expect(registry.getAircraft(aircraftId).devices['esc-0']?.version).toBe('2.21');
    expect(registry.getAircraft(aircraftId).devices.esc?.version).toBe('2.21');
  });
});

/**
 * A BACKUP IS CHOSEN BY VERSION WHEN SOMETHING HAS GONE WRONG, so the label
 * must name the bytes inside it — never the image that displaced them.
 *
 * Found on the bench 2026-08-07: flashing 2.19 over 2.20 stored the byte-exact
 * copy of 2.20 under `version: "2.19"`, because the record took the version of
 * the image being WRITTEN. Back-to-back flashes make every label name its own
 * successor, which is the worst direction for a recovery label to be wrong in.
 */
describe('the version a backup is labelled with', () => {
  it('names the firmware in the backup, not the image being written over it', async () => {
    const { host, device, registry, aircraftId } = await fleet({
      escCount: 1,
      escVersion: '2.20',
      battery: { cellCount: 3, voltage: 12.17 },
    });
    seedEscFlash(device);
    const backups = new JournalEscBackupStore({ registry, bytes: new MemoryByteStore() });
    const outcome = await updateAircraftEsc({
      transport: host,
      aircraftId,
      escIndex: 0,
      image: Uint8Array.from({ length: 4096 }, (_, i) => (i * 11) & 0xff),
      backups,
      // The image going ON is 2.19; the ESC currently holds 2.20.
      version: '2.19',
      confirm: async () => true,
    });
    const stored = await backups.get(outcome.backupId);
    expect(stored?.version).toBe('2.20');
    // ...and the settings page it came from says so itself — one read, one
    // label, so the two cannot drift.
    expect(stored?.settings[0x03]).toBe(2);
    expect(stored?.settings[0x04]).toBe(20);
  });
});

describe('describeEsc', () => {
  const entry = (
    info: Partial<NonNullable<EscScanResult['escs'][number]['info']>>,
  ): EscScanResult['escs'][number] => ({
    index: 0,
    info: {
      version: '2.20',
      name: 'AM32_F051_16',
      mcu: 'STM32F051',
      signature: 0x1f06,
      eepromLayout: 2,
      bootloaderRevision: 8,
      bootloaderMarker: true,
      ...info,
    },
  });

  it('reads out the identity', () => {
    expect(describeEsc(entry({}))).toBe(
      'ESC 0: AM32_F051_16 2.20 on STM32F051 (settings layout 2, bootloader 8)',
    );
  });

  it('says so when the boot byte is missing — this may not be an AM32 ESC', () => {
    expect(describeEsc(entry({ bootloaderMarker: false }))).toContain('may not be AM32');
  });

  it('falls back to the raw signature when the name block is unprogrammed', () => {
    const described = describeEsc(entry({ name: undefined, mcu: undefined }));
    expect(described).toContain('unnamed (signature 0x1f06)');
  });

  it('names why an ESC could not be read', () => {
    expect(describeEsc({ index: 3, error: 'no answer' })).toBe('ESC 3: not readable — no answer');
  });
});

describe('AM32 setting conversions', () => {
  // Raw bytes read off a real Goosky S2 Ultra, checked line-by-line against
  // what the AM32 configurator displayed for the same two ESCs at the same
  // time. heliup's first attempt invented these units and got every one wrong.
  const MAIN = {
    MOTOR_POLES: 24,
    MOTOR_KV: 12,
    ADVANCE_LEVEL: 26,
    PWM_FREQUENCY: 18,
    STARTUP_POWER: 50,
    LOW_CELL_VOLT_CUTOFF: 50,
    LIMITS_TEMPERATURE: 255,
    LIMITS_CURRENT: 102,
    BI_DIRECTION: 0,
    BRAKE_ON_STOP: 0,
  };
  const TAIL = { ...MAIN, MOTOR_KV: 52, MOTOR_POLES: 12, PWM_FREQUENCY: 24, STARTUP_POWER: 100 };

  const lines = (settings: Record<string, number>): string[] =>
    escSettingLines({
      index: 0,
      info: {
        version: '2.20',
        signature: 0x1f06,
        eepromLayout: 3,
        bootloaderRevision: 1,
        bootloaderMarker: true,
        settings,
      },
    });

  it('matches what the configurator showed for the main motor ESC', () => {
    const out = lines(MAIN);
    expect(out).toContain('motor: 500 KV'); // main.c:651 — raw*40 + 20
    expect(out).toContain('motor poles: 24');
    expect(out).toContain('timing advance: 15°'); // (26-10) * 0.9375
    expect(out).toContain('PWM: 18 kHz');
    expect(out).toContain('startup power: 50%');
    expect(out).toContain('cutoff threshold: 3.00V/cell'); // main.c:674 — raw + 250
    expect(out).toContain('temperature limit: disabled'); // outside 70..140
    expect(out).toContain('current limit: disabled'); // outside 1..100
  });

  it('matches what the configurator showed for the tail ESC', () => {
    const out = lines(TAIL);
    expect(out).toContain('motor: 2100 KV');
    expect(out).toContain('motor poles: 12');
    expect(out).toContain('PWM: 24 kHz');
    expect(out).toContain('startup power: 100%');
  });

  it('names the v2.21/v2.22 zero-throttle and demag settings the way the firmware acts on them', () => {
    const one = (key: string, raw: number): string | undefined =>
      lines({ [key]: raw }).find((line) => line.startsWith(key === 'DEMAG_COMP' ? 'demag' : 'brake on zero'));
    // AM32 v2.22 main.c: 1 = comp_pwm off (coast), 2 = comp_pwm on (brake) —
    // the opposite of the release notes' numbering.
    expect(one('BRAKE_ON_ZERO_THROTTLE', 0)).toBe('brake on zero throttle: off');
    expect(one('BRAKE_ON_ZERO_THROTTLE', 1)).toBe('brake on zero throttle: coast');
    expect(one('BRAKE_ON_ZERO_THROTTLE', 2)).toBe('brake on zero throttle: brake');
    expect(one('BRAKE_ON_ZERO_THROTTLE', 3)).toBe('brake on zero throttle: brake after 1 s');
    expect(one('BRAKE_ON_ZERO_THROTTLE', 9)).toBe('brake on zero throttle: brake after 7 s');
    expect(one('BRAKE_ON_ZERO_THROTTLE', 0x34)).toBe('brake on zero throttle: off'); // >9 forced to 0
    expect(one('DEMAG_COMP', 0)).toBe('demag compensation: off');
    expect(one('DEMAG_COMP', 1)).toBe('demag compensation: coast only');
    expect(one('DEMAG_COMP', 2)).toBe('demag compensation: cut power to 1/32');
    expect(one('DEMAG_COMP', 3)).toBe('demag compensation: cut power to 1/16');
    expect(one('DEMAG_COMP', 4)).toBe('demag compensation: cut power to 1/8');
    expect(one('DEMAG_COMP', 5)).toBe('demag compensation: off'); // >4 forced to 0
  });

  it('handles both historical timing encodings the way the firmware does', () => {
    // main.c:619-628 picks by VALUE RANGE, not by eeprom layout version.
    expect(am32TimingAdvanceDegrees(26)).toBeCloseTo(15); // new format, 10..42
    expect(am32TimingAdvanceDegrees(10)).toBeCloseTo(0);
    expect(am32TimingAdvanceDegrees(42)).toBeCloseTo(30);
    expect(am32TimingAdvanceDegrees(2)).toBeCloseTo(15); // pre-1.90 format: raw << 3
    expect(am32TimingAdvanceDegrees(99)).toBeCloseTo(15); // out of range → 16 steps
    expect(am32TimingAdvanceDegrees(7)).toBeCloseTo(15); // 4..9 is also invalid
  });

  it('reports the limits enabled when they are in the firmware ranges', () => {
    const out = lines({ ...MAIN, LIMITS_TEMPERATURE: 90, LIMITS_CURRENT: 50 });
    expect(out).toContain('temperature limit: 90°C');
    expect(out).toContain('current limit: 100A'); // main.c:1426 — raw * 2
  });
});

describe('sharedEscName', () => {
  const esc = (index: number, name?: string) =>
    ({ index, info: { version: '2.16', ...(name !== undefined ? { name } : {}) } }) as unknown as EscScanResult['escs'][number];
  const result = (...escs: EscScanResult['escs'][number][]) => ({ escs }) as unknown as EscScanResult;

  it('names the build only when every readable ESC reports the same one', () => {
    expect(sharedEscName(result(esc(0, 'GSK_3S_F421 '), esc(1, 'GSK_3S_F421')))).toBe('GSK_3S_F421');
    expect(sharedEscName(result(esc(0, 'GSK_3S_F421'), esc(1, 'GOOSKY_3S_F421')))).toBeUndefined();
    expect(sharedEscName(result(esc(0, 'GSK_3S_F421'), esc(1)))).toBeUndefined();
    expect(sharedEscName(result({ index: 0 } as EscScanResult['escs'][number]))).toBeUndefined();
  });
});
