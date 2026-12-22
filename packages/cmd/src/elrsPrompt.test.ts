// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  askBindingPhrase,
  newFlashDiscriminator,
  parseElrsDomain,
  resolveBindingPhrase,
} from './elrsPrompt.js';
import { Refusal } from './exit.js';
import { Output } from './output.js';
import type { Terminal } from './tty.js';

function collector(): { lines: string[]; out: Output } {
  const lines: string[] = [];
  return { lines, out: new Output({ out: (t) => lines.push(t), err: (t) => lines.push(t) }, false) };
}

const scripted = (answers: readonly string[]): Terminal => {
  const queue = [...answers];
  return { interactive: true, question: async () => queue.shift() };
};

describe('elrsPrompt', () => {
  it('validates --domain lbt|fcc strictly with no default', () => {
    expect(parseElrsDomain('lbt', 'heliup rf update')).toBe('LBT');
    expect(parseElrsDomain('FCC', 'heliup rf update')).toBe('FCC');
    for (const bad of [undefined, '', 'eu', 'ce']) {
      expect(() => parseElrsDomain(bad, 'heliup rf update')).toThrow(Refusal);
    }
  });

  it('requires matching double-entry binding phrase and formats target label', async () => {
    const { out, lines } = collector();
    expect(await askBindingPhrase(scripted(['abc', 'abc']), out, 'Internal RF Module')).toBe('abc');
    expect(lines.join('\n')).toContain('replaces whatever the Internal RF Module is bound to now');
    expect(await askBindingPhrase(scripted(['abc', 'xyz']), out, 'receiver')).toBeUndefined();
  });

  it('skips prompt when --keep-binding is true and refuses unconfirmed phrase otherwise', async () => {
    const { out } = collector();
    expect(await resolveBindingPhrase(scripted([]), out, true, 'receiver')).toBeUndefined();
    await expect(resolveBindingPhrase(scripted(['a', 'b']), out, false, 'receiver')).rejects.toThrow(
      Refusal,
    );
  });

  it('generates non-zero flash discriminators', () => {
    for (let i = 0; i < 10; i++) {
      expect(newFlashDiscriminator()).toBeGreaterThan(0);
    }
  });
});
