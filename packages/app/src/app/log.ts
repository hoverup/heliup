// SPDX-License-Identifier: GPL-3.0-only

/** The console's one line shape: what every entry carries and how it prints. */

import type { DeviceId } from '@heliup/core';
import { deviceLabel } from './state.js';

/** What a line is about: a device, the cable to it, or heliup itself. */
export type LogSource = DeviceId | 'link' | 'app';

export type LogLevel = 'info' | 'warn' | 'error';

export type Log = (source: LogSource, message: string, level?: LogLevel) => void;

export interface LogEntry {
  /** Milliseconds since the epoch. */
  readonly at: number;
  /** The aircraft or transmitter the line was about, by name. */
  readonly subject?: string;
  readonly source: LogSource;
  readonly level: LogLevel;
  readonly message: string;
}

export function logSourceLabel(source: LogSource): string {
  if (source === 'link') return 'Link';
  if (source === 'app') return 'heliup';
  return deviceLabel(source);
}

/** Local time as `YYYY-MM-DD HH:MM:SS`. */
export function logStamp(at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
  );
}

/** The fields after the timestamp, in order. */
export function logFields(entry: LogEntry): readonly string[] {
  return [entry.subject ?? '—', logSourceLabel(entry.source), entry.level, entry.message];
}

export function formatLogLine(entry: LogEntry): string {
  return [logStamp(entry.at), ...logFields(entry)].join('  ');
}
