// SPDX-License-Identifier: GPL-3.0-only

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { formatLogLine, type LogEntry } from '../app/log.js';
import { IdbLogStore } from './logStore.js';

const entry = (message: string): LogEntry => ({
  at: new Date(2026, 11, 22, 12, 6, 32).getTime(),
  subject: 'S2 Ultra #1',
  source: 'esc-1',
  level: 'error',
  message,
});

describe('the console log', () => {
  it('survives a reopen, keeps the newest lines, and clears', async () => {
    const first = new IdbLogStore('log-test', 2);
    for (const message of ['one', 'two', 'three']) await first.append(entry(message));
    const reopened = new IdbLogStore('log-test', 2);
    expect((await reopened.load()).map((e) => e.message)).toEqual(['two', 'three']);
    await reopened.clear();
    expect(await reopened.load()).toEqual([]);
  });

  it('prints every line as date, subject, source, level, message', () => {
    expect(formatLogLine(entry('refused'))).toMatch(
      /^2026-12-22 12:06:32 {2}S2 Ultra #1 {2}.+ {2}error {2}refused$/,
    );
  });
});
