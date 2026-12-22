// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Registry } from '@heliup/core';
import { JsonFileRegistryStore } from '@heliup/node';
import { Refusal } from '../exit.js';
import { EXIT, removeHome, runCli, tempHome } from '../testing/harness.js';
import { parseTxDomain } from './tx.js';

describe('parseTxDomain', () => {
  it('accepts lbt/fcc in any case and refuses missing or unknown domains', () => {
    expect(parseTxDomain('lbt')).toBe('LBT');
    expect(parseTxDomain('FCC')).toBe('FCC');
    for (const bad of [undefined, '', 'ce', 'eu']) {
      expect(() => parseTxDomain(bad)).toThrow(Refusal);
    }
  });
});

describe('heliup rf (and legacy alias tx)', () => {
  let home: string;

  beforeEach(async () => {
    home = await tempHome();
  });

  afterEach(async () => {
    await removeHome(home);
  });

  it('refuses rf update and alias tx update without an interactive terminal (exit 3)', async () => {
    for (const cmd of ['rf', 'tx']) {
      const res = await runCli([cmd, 'update', '--domain', 'lbt'], {
        home,
        answers: 'no-tty',
      });
      expect(res.code, cmd).toBe(EXIT.refused);
    }
  });

  it('refuses rf update and alias tx update without --domain (exit 3)', async () => {
    for (const cmd of ['rf', 'tx']) {
      const res = await runCli([cmd, 'update', '--keep-binding'], {
        home,
        answers: ['yes'],
      });
      expect(res.code, cmd).toBe(EXIT.refused);
    }
  });

  it('refuses rf update when no transmitter is registered (exit 3)', async () => {
    const res = await runCli(['rf', 'update', '--domain', 'lbt', '--keep-binding'], {
      home,
      answers: ['yes'],
    });
    expect(res.code).toBe(EXIT.refused);
  });

  it('refuses rf/tx update when transmitter has no rf intent, via --transmitter and --radio (exit 3)', async () => {
    const registry = await Registry.open(new JsonFileRegistryStore(home));
    const radio = await registry.upsertRadio({ sdId: 'card-tx', name: 'TX16S' });
    const withTransmitter = await runCli(
      ['rf', 'update', '--domain', 'lbt', '--transmitter', radio.id, '--keep-binding'],
      { home, answers: ['yes'] },
    );
    expect(withTransmitter.code).toBe(EXIT.refused);
    expect(withTransmitter.stderr).toContain('Internal RF Module');

    const withLegacy = await runCli(
      ['tx', 'update', '--domain', 'lbt', '--radio', radio.id, '--keep-binding'],
      { home, answers: ['yes'] },
    );
    expect(withLegacy.code).toBe(EXIT.refused);
  });

  it('refuses conflicting --transmitter and --radio values (exit 1)', async () => {
    const res = await runCli(
      ['rf', 'update', '--domain', 'lbt', '--transmitter', 'a', '--radio', 'b', '--keep-binding'],
      { home, answers: ['yes'] },
    );
    expect(res.code).toBe(EXIT.error);
  });

  it('accepts scan rf and legacy tx scan with --transmitter or --radio (fails cleanly without port)', async () => {
    const registry = await Registry.open(new JsonFileRegistryStore(home));
    const radio = await registry.upsertRadio({ sdId: 'card-tx', name: 'TX16S' });
    const scanRf = await runCli(['scan', 'rf', '--transmitter', radio.id], { home, ports: [] });
    expect(scanRf.stderr).not.toContain('cannot scan "rf"');
    expect(scanRf.stderr).not.toContain('does not take --transmitter');

    const scanTx = await runCli(['tx', 'scan', '--radio', radio.id], { home, ports: [] });
    expect(scanTx.stderr).not.toContain('no command "tx"');
    expect(scanTx.stderr).not.toContain('does not take --radio');
  });
});
