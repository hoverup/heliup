// SPDX-License-Identifier: GPL-3.0-only

/**
 * Two streams, one rule: whatever the operator asked to be redirected goes to
 * stdout, and everything else goes to stderr.
 *
 * In the default mode that is the human text, because the human text IS the
 * output. Under `--json` it is the NDJSON, and the human text moves to stderr —
 * so `heliup show --json > readings.ndjson` yields a file of records and a
 * terminal that still tells the operator what happened. Neither mode ever
 * interleaves the two on one stream, which is the failure that makes a tool
 * unusable from a script.
 *
 * ## Absent is a value
 *
 * Every record emitted here is built with {@link nullable}: a field heliup did
 * not read is `null` with the KEY PRESENT, never omitted and never zero. Same
 * rule as the everything-page, for the same reason — omission reads as "there
 * is nothing there" and zero reads as a measurement, and both hide exactly the
 * failure the field exists to reveal. It also means two runs of one command
 * produce records of the same shape, which is what makes them diffable.
 *
 * `--json` is a rendering choice and NOTHING ELSE. It is not consent to any
 * operation, it does not imply a yes to a question heliup would otherwise ask,
 * and no command may consult it to decide whether to act.
 */

export interface Sinks {
  out(text: string): void;
  err(text: string): void;
}

/** `undefined` becomes `null`; the key stays. */
export function nullable<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

export type Verbosity = 'quiet' | 'normal' | 'verbose';

export class Output {
  constructor(
    private readonly sinks: Sinks,
    readonly json: boolean,
    readonly verbosity: Verbosity = 'normal',
  ) {}

  /** One line of human text. */
  line(text = ''): void {
    const target = this.json ? this.sinks.err : this.sinks.out;
    target(`${text}\n`);
  }

  lines(lines: readonly string[]): void {
    for (const line of lines) this.line(line);
  }

  /** Progress chatter / explanatory notes silenced by `--quiet` (`-q`). */
  info(text = ''): void {
    if (this.verbosity === 'quiet') return;
    this.line(text);
  }

  /** Diagnostic detail (raw MSP hex, traces) shown only with `--verbose` (`-v`). */
  detail(text = ''): void {
    if (this.verbosity !== 'verbose') return;
    this.line(text);
  }

  detailLines(lines: readonly string[]): void {
    for (const line of lines) this.detail(line);
  }

  /** A heading, so a wall of readings has somewhere for the eye to land. */
  heading(text: string): void {
    this.line();
    this.line(text);
    this.line('─'.repeat(Math.min(text.length, 72)));
  }

  /** One NDJSON record. Emitted only under `--json`, and only ever to stdout. */
  record(record: Readonly<Record<string, unknown>>): void {
    if (!this.json) return;
    this.sinks.out(`${JSON.stringify(record)}\n`);
  }

  /**
   * Bytes the operator asked heliup to hand over — a settings dump, and nothing
   * else. Always stdout, in both modes, because `heliup snapshot export ID >
   * config.txt` has to produce the file and not a description of it.
   */
  payload(text: string): void {
    this.sinks.out(text);
  }

  /** Something went wrong or heliup declined. Always stderr, in both modes. */
  problem(text: string): void {
    this.sinks.err(`${text}\n`);
  }
}
