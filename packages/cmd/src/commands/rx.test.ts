// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { Refusal } from '../exit.js';
import { Output } from '../output.js';
import type { Terminal } from '../tty.js';
import { askPhrase, parseDomain } from './rx.js';

function collector(): { lines: string[]; out: Output } {
  const lines: string[] = [];
  return { lines, out: new Output({ out: (t) => lines.push(t), err: (t) => lines.push(t) }, false) };
}
const scripted = (answers: readonly string[]): Terminal => {
  const queue = [...answers];
  return { interactive: true, question: async () => queue.shift() };
};

describe('parseDomain', () => {
  // A default would ship a regulatory decision, and an LBT handset will not
  // link with an FCC receiver.
  it('takes lbt or fcc, in any case, and nothing else — and there is no default', () => {
    expect(parseDomain('lbt')).toBe('LBT');
    expect(parseDomain('FCC')).toBe('FCC');
    for (const bad of [undefined, '', 'eu', 'ce', 'fcc915']) {
      expect(() => parseDomain(bad), String(bad)).toThrow(Refusal);
    }
  });
});

describe('askPhrase', () => {
  // The ROM cannot read the old binding back, so typing it twice is the only
  // check this route has against a typo replacing a working binding.
  it('returns the phrase only when it is typed the same twice', async () => {
    const { out } = collector();
    expect(await askPhrase(scripted(['example phrase', 'example phrase']), out)).toBe('example phrase');
    expect(await askPhrase(scripted(['example phrase', 'another phrase']), out)).toBeUndefined();
    expect(await askPhrase(scripted(['', '']), out)).toBeUndefined();
    expect(await askPhrase(scripted([]), out)).toBeUndefined();
  });

  it('answers no without a terminal', async () => {
    const { out } = collector();
    expect(await askPhrase({ interactive: false, question: async () => 'x' }, out)).toBeUndefined();
  });

  it('says the phrase REPLACES the stored binding before asking for it', async () => {
    const { out, lines } = collector();
    await askPhrase(scripted(['a', 'a']), out);
    expect(lines.join('\n')).toContain('replaces whatever the receiver is bound to now');
  });
});
