// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Output, type Verbosity } from './output.js';
import { EXIT, removeHome, runCli, tempHome, type HarnessFc } from './testing/harness.js';

function sinks(): { out: string[]; err: string[]; sinks: { out(t: string): void; err(t: string): void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sinks: { out: (t) => out.push(t), err: (t) => err.push(t) } };
}

const S2_ULTRA: HarnessFc = {
  fcVersion: '4.5.1',
  uid: 'cafe0123beef4567deadd00d',
  cliDiffAll: '# diff all\nset motor_pwm_protocol = DSHOT600\n',
};

describe('Output verbosity', () => {
  const cases: { verbosity: Verbosity; expectInfo: boolean; expectDetail: boolean }[] = [
    { verbosity: 'quiet', expectInfo: false, expectDetail: false },
    { verbosity: 'normal', expectInfo: true, expectDetail: false },
    { verbosity: 'verbose', expectInfo: true, expectDetail: true },
  ];

  for (const { verbosity, expectInfo, expectDetail } of cases) {
    it(`filters info and detail for ${verbosity}`, () => {
      const s = sinks();
      const output = new Output(s.sinks, false, verbosity);
      output.line('always');
      output.info('chatter');
      output.detail('hex');
      output.detailLines(['hex-1', 'hex-2']);
      output.problem('warn');

      expect(output.verbosity).toBe(verbosity);
      const out = s.out.join('');
      expect(out).toContain('always\n');
      expect(out.includes('chatter\n')).toBe(expectInfo);
      expect(out.includes('hex\n')).toBe(expectDetail);
      expect(out.includes('hex-1\n')).toBe(expectDetail);
      expect(out.includes('hex-2\n')).toBe(expectDetail);
      expect(s.err.join('')).toBe('warn\n');
    });
  }

  it('defaults to normal and never suppresses --json records under quiet', () => {
    const s = sinks();
    const normal = new Output(s.sinks, false);
    expect(normal.verbosity).toBe('normal');

    const sq = sinks();
    const quietJson = new Output(sq.sinks, true, 'quiet');
    quietJson.info('silenced');
    quietJson.line('kept');
    quietJson.record({ type: 'ok' });
    expect(sq.err.join('')).toBe('kept\n');
    expect(sq.out.join('')).toBe('{"type":"ok"}\n');
  });
});

describe('CLI verbosity flags', () => {
  let home: string;

  beforeEach(async () => {
    home = await tempHome();
  });

  afterEach(async () => {
    await removeHome(home);
  });

  it('rejects --verbose and --quiet together', async () => {
    const result = await runCli(['fleet', '-v', '-q'], { home });
    expect(result.code).toBe(EXIT.error);
    expect(result.stderr).toContain('--verbose and --quiet cannot be used together');
  });

  it('omits raw MSP payloads in default detect and includes them with -v', async () => {
    const normal = await runCli(['detect'], { home, fc: S2_ULTRA });
    expect(normal.code).toBe(EXIT.ok);
    expect(normal.stdout).not.toContain('Raw MSP payloads');

    const verbose = await runCli(['detect', '-v'], { home, fc: S2_ULTRA });
    expect(verbose.code).toBe(EXIT.ok);
    expect(verbose.stdout).toContain('Raw MSP payloads');
    expect(verbose.stdout).toContain('MSP_UID');
  });

  it('accepts --quiet on any command', async () => {
    const result = await runCli(['detect', '-q'], { home, fc: S2_ULTRA });
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain('RTFL 4.5.1');
    expect(result.stdout).not.toContain('Raw MSP payloads');
  });
});
