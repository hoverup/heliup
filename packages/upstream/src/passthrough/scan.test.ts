// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  FOURWAY_CMD,
  MockFcDevice,
  MockSerialTransport,
  MspClient,
  PassthroughError,
  readFcIdentity,
} from '@heliup/core';
import {
  PASSTHROUGH_SETTLE_MS,
  scanElrsViaCli,
  scanEscs,
  summariseEscVersions,
  type EscScanEntry,
} from './scan.js';
import { MockFourWayDevice } from './mockDevices.js';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const FAST = { msp: { timeoutMs: 300 }, fourWay: { timeoutMs: 300 }, settleMs: 0 };

describe('scanEscs', () => {
  it('reads every ESC through the FC and leaves the interface', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 7 });
    const fc = new MockFcDevice(device, {
      escCount: 4,
      fourWayDevice: (t, onExit) => new MockFourWayDevice(t, { escCount: 4, version: '2.20', onExit }),
    });

    const result = await scanEscs(host, FAST);

    expect(result.escCount).toBe(4);
    expect(result.interfaceName).toBe('m4wFCIntf');
    expect(result.escs.map((esc) => esc.info?.version)).toEqual(['2.20', '2.20', '2.20', '2.20']);
    expect(result.escs[0]?.info?.name).toBe('AM32_F051_16');
    // The interface is ALWAYS left — a passthrough the FC never exits blocks
    // every later MSP conversation on this link.
    expect(result.exited).toBe(true);
    await settle();
    expect(fc.inPassthrough).toBe(false);
  });

  it('writes nothing and resets each scanned ESC out of its bootloader', async () => {
    const [host, device] = MockSerialTransport.pair();
    // The ESCs are built here, so the assertion below can read what they were
    // sent with their own type. The FC relays to whatever is on the motor
    // outputs and has no view of it.
    let escs: MockFourWayDevice | undefined;
    new MockFcDevice(device, {
      escCount: 1,
      fourWayDevice: (t, onExit) => (escs = new MockFourWayDevice(t, { escCount: 1, onExit })),
    });

    await scanEscs(host, FAST);

    const sent = escs?.commands ?? [];
    expect(sent).not.toContain(FOURWAY_CMD.DeviceWrite);
    expect(sent).not.toContain(FOURWAY_CMD.DevicePageErase);
    expect(sent).toContain(FOURWAY_CMD.DeviceReset);
  });

  it('reports a dead output instead of abandoning the other ESCs', async () => {
    // Four motor outputs configured, two ESCs actually wired — the ordinary
    // case. Indexes 2 and 3 answer with an invalid-channel ACK.
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, {
      escCount: 4,
      fourWayDevice: (t, onExit) => new MockFourWayDevice(t, { escCount: 2, version: '2.17', onExit }),
    });

    const result = await scanEscs(host, FAST);

    expect(result.escs).toHaveLength(4);
    expect(result.escs.slice(0, 2).map((esc) => esc.info?.version)).toEqual(['2.17', '2.17']);
    expect(result.escs[2]?.info).toBeUndefined();
    expect(result.escs[2]?.error).toBeDefined();
    // The sweep still finished and still left the interface.
    expect(result.exited).toBe(true);
    expect(summariseEscVersions(result)).toEqual({
      version: '2.17',
      mixed: false,
      readCount: 2,
    });
  });

  it('lets the ESCs settle before the first device command', async () => {
    // Entering passthrough disables the motor outputs; ask an ESC for its
    // bootloader too soon and DeviceInitFlash fails with D_GENERAL_ERROR,
    // which is what heliup hit on hardware. Upstream waits 2s.
    expect(PASSTHROUGH_SETTLE_MS).toBe(2000);
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device, {
      escCount: 1,
      fourWayDevice: (t, onExit) => new MockFourWayDevice(t, { escCount: 1, onExit }),
    });
    const started = Date.now();
    await scanEscs(host, { ...FAST, settleMs: 60 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  it('refuses when the FC has no motor outputs configured', async () => {
    const [host, device] = MockSerialTransport.pair();
    new MockFcDevice(device); // escCount defaults to 0
    await expect(scanEscs(host, FAST)).rejects.toBeInstanceOf(PassthroughError);
  });

  it('hands the link back so MSP detect works again afterwards', async () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 5 });
    new MockFcDevice(device, {
      escCount: 2,
      fourWayDevice: (t, onExit) => new MockFourWayDevice(t, { escCount: 2, onExit }),
    });

    await scanEscs(host, FAST);
    await settle();

    // The FC is speaking MSP again — this is what the app relies on to
    // re-detect rather than forcing the operator to replug.
    const msp = new MspClient(host, { timeoutMs: 300 });
    await msp.open();
    const identity = await readFcIdentity(msp);
    expect(identity.variant).toBe('RTFL');
    await msp.close();
  });
});

describe('summariseEscVersions', () => {
  const entry = (index: number, version: string): EscScanEntry => ({
    index,
    info: {
      version,
      name: 'AM32_F051_16',
      mcu: 'STM32F051',
      signature: 0x1f06,
      eepromLayout: 2,
      bootloaderRevision: 8,
      bootloaderMarker: true,
    },
  });

  it('reports one version when the ESCs agree', () => {
    const summary = summariseEscVersions({
      escCount: 2,
      escs: [entry(0, '2.20'), entry(1, '2.20')],
      exited: true,
    });
    expect(summary).toEqual({ version: '2.20', mixed: false, readCount: 2 });
  });

  it('flags a mixed set rather than letting one ESC win silently', () => {
    const summary = summariseEscVersions({
      escCount: 2,
      escs: [entry(0, '2.20'), entry(1, '2.17')],
      exited: true,
    });
    expect(summary.mixed).toBe(true);
  });

  it('records nothing when no ESC could be read', () => {
    const summary = summariseEscVersions({
      escCount: 1,
      escs: [{ index: 0, error: 'no answer' }],
      exited: true,
    });
    expect(summary).toEqual({ mixed: false, readCount: 0 });
  });
});

describe('scanElrsViaCli leaves the FC usable when it fails', () => {
  it('exits the CLI rather than abandoning the operator at a prompt', async () => {
    // The common failure here is an FC with no UART carrying the serial-RX
    // function: it fails having handed NOTHING over. Walking away with
    // `dispose()` left the FC at a `# ` prompt with MSP silent, so a scan that
    // never started still cost a full replug. A reboot at least lands somewhere
    // heliup's auto-reconnect can recover from.
    const [host, device] = MockSerialTransport.pair();
    const fc = new MockFcDevice(device); // no receiver UART configured
    await expect(scanElrsViaCli(host, { cli: { settleMs: 5, timeoutMs: 300 } })).rejects.toThrow(
      /serial-RX function/,
    );
    // `exit` is sent fire-and-forget — nothing ever answers it, because the FC
    // is rebooting — so give the mock's inbox a tick to see it.
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 20));
    expect(fc.cliCommands).toContain('exit');
    // And it really did reboot, which is the state auto-reconnect handles.
    expect(fc.rebootCount).toBeGreaterThan(0);
  });
});
