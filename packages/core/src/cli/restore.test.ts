// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { CliSession, isArmingLine } from './session.js';
import { MockFcDevice } from '../msp/mockDevice.js';
import { MockSerialTransport } from '../transport/mock.js';

const FAST = { timeoutMs: 500, settleMs: 10 };
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// Shaped like a real dump: ARM on aux 0 (mode 0 = BOXARM), another mode after.
const DUMP = [
  '# version',
  'batch start',
  'board_name GOOSKY_F4MINI',
  'aux 0 0 0 1950 2050 0 0',
  'aux 1 53 2 1950 2050 0 0',
  'set gov_headspeed = 4400',
  'save',
].join('\n');

describe('isArmingLine', () => {
  it('matches only the ARM mode mapping (box id 0)', () => {
    expect(isArmingLine('aux 0 0 0 1950 2050 0 0')).toBe(true);
    expect(isArmingLine('  aux 2 0 1 1700 2100 0 0 ')).toBe(true);
    expect(isArmingLine('aux 1 53 2 1950 2050 0 0')).toBe(false); // some other mode
    expect(isArmingLine('set gov_mode = ELECTRIC')).toBe(false);
  });

  it('ignores the empty aux slots a `dump all` prints', () => {
    // A dump prints every slot; unused ones read mode 0 because that is the
    // default. Their range is zero-width, so they cannot activate anything —
    // replaying one leaves BOXARM disabled and never enables arming.
    expect(isArmingLine('aux 2 0 0 1500 1500 0 0')).toBe(false);
    expect(isArmingLine('aux 19 0 0 900 900 0 0')).toBe(false);
    // Inverted ranges cannot activate either.
    expect(isArmingLine('aux 5 0 0 2050 1950 0 0')).toBe(false);
    // But anything unparseable is withheld: the gate never guesses.
    expect(isArmingLine('aux 3 0')).toBe(true);
    expect(isArmingLine('aux 3 0 0 1500')).toBe(true);
  });

  it('holds back exactly one line for a real S2 Ultra `dump all` aux block', () => {
    // Captured from the aircraft: 20 slots, 19 of them mode 0, one live switch.
    const auxBlock = [
      'aux 0 0 0 1950 2050 0 0',
      'aux 1 53 2 1950 2050 0 0',
      ...Array.from({ length: 18 }, (_, i) => `aux ${i + 2} 0 0 1500 1500 0 0`),
    ];
    expect(auxBlock.filter(isArmingLine)).toEqual(['aux 0 0 0 1950 2050 0 0']);
  });
});

describe('restoreDump with the arming gate', () => {
  const connect = () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 9 });
    const fc = new MockFcDevice(device);
    return { host, fc };
  };

  it('withholds the ARM mapping so the FC cannot arm after a restore', async () => {
    const { host, fc } = connect();
    const session = await CliSession.enter(host, FAST);
    const report = await session.restoreDump(DUMP);
    await settle();

    expect(report.heldBack).toEqual(['aux 0 0 0 1950 2050 0 0']);
    expect(fc.restoredCommands).not.toContain('aux 0 0 0 1950 2050 0 0');
    // Everything else — including other aux modes — is restored.
    expect(fc.restoredCommands).toContain('aux 1 53 2 1950 2050 0 0');
    expect(fc.restoredCommands).toContain('set gov_headspeed = 4400');
    expect(report.saved).toBe(true);
  });

  it('completeRestore applies fixes and the arming lines, then commits', async () => {
    const { host, fc } = connect();
    const first = await CliSession.enter(host, FAST);
    const report = await first.restoreDump(DUMP);
    await settle();

    const second = await CliSession.enter(host, FAST);
    const completion = await second.completeRestore({
      fixes: ['set gov_mode = ELECTRIC'],
      armingLines: report.heldBack,
    });
    await settle();

    expect(completion.errors).toEqual([]);
    expect(completion.saved).toBe(true);
    expect(fc.restoredCommands).toContain('set gov_mode = ELECTRIC');
    expect(fc.restoredCommands).toContain('aux 0 0 0 1950 2050 0 0');
    // Arming is only enabled at the very end, after the fixes.
    expect(fc.restoredCommands.indexOf('set gov_mode = ELECTRIC')).toBeLessThan(
      fc.restoredCommands.indexOf('aux 0 0 0 1950 2050 0 0'),
    );
  });

  it('can be told to restore verbatim when nothing is being migrated', async () => {
    const { host, fc } = connect();
    const session = await CliSession.enter(host, FAST);
    const report = await session.restoreDump(DUMP, { holdArming: false });
    await settle();
    expect(report.heldBack).toEqual([]);
    expect(fc.restoredCommands).toContain('aux 0 0 0 1950 2050 0 0');
  });
});

describe('CLI batch mode voiding the save (the bug that wiped a real aircraft)', () => {
  const connect = () => {
    const [host, device] = MockSerialTransport.pair({ chunkSize: 9 });
    return { host, fc: new MockFcDevice(device) };
  };

  it('never replays batch start/end from the dump', async () => {
    const { host, fc } = connect();
    const session = await CliSession.enter(host, FAST);
    const report = await session.restoreDump(
      ['batch start', 'set gov_headspeed = 4400', 'batch end', 'save'].join('\n'),
    );
    await settle();
    expect(fc.cliCommands).not.toContain('batch start');
    expect(fc.cliCommands).not.toContain('batch end');
    expect(fc.batchActive).toBe(false);
    // With no batch open, a rejected line can no longer void the commit.
    expect(report.saved).toBe(true);
    expect(fc.refusedSaves).toBe(0);
    expect(fc.rebootCount).toBe(1);
  });

  it('reports saved:false when the firmware refuses to commit', async () => {
    const { host, fc } = connect();
    const session = await CliSession.enter(host, FAST);
    // Reproduce the old behaviour: an open batch that has seen an error.
    await session.run('batch start');
    await session.run('totally_bogus_command');
    const report = await session.restoreDump('set gov_headspeed = 4400');
    await settle();

    expect(fc.refusedSaves).toBe(1);
    expect(report.saved).toBe(false);
    expect(report.saveWarning).toContain('PLEASE FIX ERRORS');
    expect(fc.rebootCount).toBe(0); // a refused save does not reboot
  });

  it('a rejected line no longer costs the whole restore', async () => {
    const { host, fc } = connect();
    const session = await CliSession.enter(host, FAST);
    const report = await session.restoreDump(
      ['batch start', 'set gov_headspeed = 4400', 'totally_bogus_command', 'save'].join('\n'),
    );
    await settle();
    expect(report.errors).toHaveLength(1);
    expect(report.saved).toBe(true); // the good lines still persist
    expect(fc.restoredCommands).toContain('set gov_headspeed = 4400');
  });
});
