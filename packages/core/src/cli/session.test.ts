// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { CliSession, CliTimeoutError } from './session.js';
import { MspClient, readFcIdentity } from '../msp/client.js';
import { MockFcDevice } from '../msp/mockDevice.js';
import { MockSerialTransport } from '../transport/mock.js';
import { TransportClosedError } from '../transport/serial.js';

const FAST = { timeoutMs: 500, settleMs: 10 };

/** Let the mock device's microtask-driven processing drain. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const DUMP = [
  '# version',
  '# Rotorflight / STM32F7X2 (S7X2) 2.2.1 May 30 2026 / 12:00:00 (0000000) MSP API: 12.8',
  '',
  '# master',
  'set gov_headspeed = 4400',
].join('\n');

describe('CliSession', () => {
  it('enters the CLI and captures diff all without echo or prompt', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 5 });
    const device = new MockFcDevice(deviceEnd, { cliDiffAll: DUMP });
    const session = await CliSession.enter(hostEnd, FAST);
    expect(device.inCliMode).toBe(true);
    const dump = await session.diffAll();
    expect(dump).toBe(DUMP);
    expect(device.cliCommands).toEqual(['diff all']);
    await session.exit();
  });

  it('is not fooled by "# " comment lines split at chunk boundaries', async () => {
    // chunkSize 2 makes some chunk end exactly after a comment line's "# ",
    // which looks like the prompt until more data arrives.
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 2 });
    new MockFcDevice(deviceEnd, { cliDiffAll: DUMP });
    const session = await CliSession.enter(hostEnd, FAST);
    const dump = await session.diffAll();
    expect(dump).toBe(DUMP);
    await session.exit();
  });

  it('runs arbitrary commands and returns the FC error text for unknown ones', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair();
    new MockFcDevice(deviceEnd);
    const session = await CliSession.enter(hostEnd, FAST);
    const output = await session.run('bogus');
    expect(output).toBe("###ERROR: UNKNOWN COMMAND: 'bogus'###");
    await session.exit();
  });

  it('times out with CliTimeoutError when no prompt ever arrives', async () => {
    const [hostEnd] = MockSerialTransport.pair(); // nobody on the device end
    await expect(CliSession.enter(hostEnd, { timeoutMs: 50, settleMs: 5 })).rejects.toBeInstanceOf(
      CliTimeoutError,
    );
  });

  it('exit reboots the FC and closes the session', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair();
    const device = new MockFcDevice(deviceEnd);
    const session = await CliSession.enter(hostEnd, FAST);
    await session.exit();
    await settle();
    expect(device.rebootCount).toBe(1);
    expect(device.inCliMode).toBe(false);
    await expect(session.run('diff all')).rejects.toBeInstanceOf(TransportClosedError);
  });

  it('reboots into the DFU bootloader and closes the session', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair();
    const device = new MockFcDevice(deviceEnd);
    const session = await CliSession.enter(hostEnd, FAST);
    await session.rebootToBootloader();
    await settle();
    expect(device.inDfuMode).toBe(true);
    expect(device.rebootCount).toBe(1);
    await expect(session.run('diff all')).rejects.toBeInstanceOf(TransportClosedError);
  });

  it('restores a dump: skips comments, collects errors, commits with save', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 9 });
    const device = new MockFcDevice(deviceEnd);
    const session = await CliSession.enter(hostEnd, FAST);
    const dump = [
      '# version',
      '# Rotorflight / STM32F405 (S405) 4.5.1 …',
      'batch start',
      'board_name GOOSKY_F4MINI',
      'set gov_headspeed = 4400',
      'totally_bogus 1',
      '',
      '# save configuration',
      'save',
    ].join('\n');
    const report = await session.restoreDump(dump);
    await settle();
    // `batch start` is never replayed (an errored batch makes the firmware
    // refuse to save), and `save` is committed separately, not inline.
    expect(report.commandsSent).toBe(3);
    expect(report.saved).toBe(true);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]!.command).toBe('totally_bogus 1');
    expect(device.restoredCommands).toEqual([
      'board_name GOOSKY_F4MINI',
      'set gov_headspeed = 4400',
    ]);
    expect(device.rebootCount).toBe(1);
    await expect(session.run('status')).rejects.toBeInstanceOf(TransportClosedError);
  });

  /**
   * `save` is the command whose OUTCOME cannot be known in advance, and the
   * console has to report both without hanging. Silence is success; the prompt
   * coming back means the firmware refused and stayed where it was.
   */
  describe('runMaybeRebooting', () => {
    it('reports a save that rebooted, and closes the session', async () => {
      const [hostEnd, deviceEnd] = MockSerialTransport.pair();
      const device = new MockFcDevice(deviceEnd);
      const session = await CliSession.enter(hostEnd, FAST);
      const outcome = await session.runMaybeRebooting('save', 120);
      await settle();
      expect(outcome.rebooted).toBe(true);
      expect(outcome.output).toContain('Saving');
      expect(device.rebootCount).toBe(1);
      await expect(session.run('status')).rejects.toBeInstanceOf(TransportClosedError);
    });

    it('reports a REFUSED save in the firmware’s own words, and stays in the CLI', async () => {
      const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 4 });
      const device = new MockFcDevice(deviceEnd);
      const session = await CliSession.enter(hostEnd, FAST);
      // Exactly the shape that wiped a real aircraft: a batch with an error in
      // it makes `prepareSave()` write nothing at all.
      await session.run('batch start');
      await session.run('totally_bogus 1');
      const outcome = await session.runMaybeRebooting('save', 400);
      expect(outcome.rebooted).toBe(false);
      expect(outcome.output).toContain('PLEASE FIX ERRORS');
      expect(device.refusedSaves).toBe(1);
      expect(device.rebootCount).toBe(0);
      // The session is still usable — the FC is sitting at the prompt, and an
      // operator stranded in CLI mode has to be able to type `exit`.
      expect(await session.run('diff all')).toContain('# version');
      await session.exit();
    });
  });

  it('attaches to a link that may already be in CLI mode and sends exit', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair();
    const device = new MockFcDevice(deviceEnd);
    // The recovery path: `enter` timed out, so heliup does not know which mode
    // the FC is in. `attach` sends nothing and waits for nothing.
    await CliSession.enter(hostEnd, FAST);
    const recovery = CliSession.attach(hostEnd, FAST);
    await recovery.exit();
    await settle();
    expect(device.rebootCount).toBe(1);
    expect(device.inCliMode).toBe(false);
  });

  it('hands the link from MSP to CLI and back: detect → detach → dump → reboot → re-detect', async () => {
    const [hostEnd, deviceEnd] = MockSerialTransport.pair({ chunkSize: 7 });
    const device = new MockFcDevice(deviceEnd, { cliDiffAll: DUMP });

    const msp = new MspClient(hostEnd, { timeoutMs: 200 });
    await msp.open();
    const identity = await readFcIdentity(msp);
    expect(identity.variant).toBe('RTFL');
    msp.detach(); // leave the transport open for the CLI

    const session = await CliSession.enter(hostEnd, FAST);
    const dump = await session.diffAll();
    expect(dump).toBe(DUMP);
    await session.exit();
    await settle();
    expect(device.rebootCount).toBe(1);

    // The mock keeps the link up across its "reboot"; re-attach MSP and re-detect.
    await msp.open();
    const again = await readFcIdentity(msp);
    expect(again.uid).toBe(identity.uid);
    await msp.close();
  });
});
