// SPDX-License-Identifier: GPL-3.0-only

/**
 * Shared EdgeTX USB VCP CLI command/prompt runner.
 *
 * EdgeTX's CLI is single-threaded and line-oriented over one serial stream,
 * echoing each command and terminating its response with a `> ` prompt. Both
 * `edgetxPassthrough.ts` (probes, radio marker, passthrough entry) and
 * `edgetxCliVolume.ts` (`CLI_FILE_ACCESS` SD volume) speak this exact framing.
 */

import { sleep, type SerialTransport } from '@heliup/core';

const DEFAULT_CLI_TIMEOUT_MS = 5000;
const PROMPT_PATTERN = /(?:^|\r?\n)> $/;
const encoder = new TextEncoder();

/** Concatenate byte chunks into a single contiguous `Uint8Array`. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Strip the trailing `> ` prompt and optional echoed command line from an
 * EdgeTX CLI response.
 */
export function stripCliFraming(raw: string, command: string): string {
  let text = raw.replace(/(?:^|\r?\n)> $/, '');
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  while (lines.length > 0 && lines[0]!.trim() === '') {
    lines.shift();
  }
  if (lines.length > 0) {
    const first = lines[0]!.replace(/^>\s*/, '').trim();
    if (first === command.trim()) {
      lines.shift();
    }
  }
  return lines.join('\n').trimEnd();
}

/** True when `output` contains a body line break and ends at the CLI prompt. */
export function hasEdgeTxPrompt(output: string): boolean {
  const hasBody = output.includes('\n') || output.includes('\r');
  return hasBody && output.endsWith('> ') && PROMPT_PATTERN.test(output);
}

/** Return the text following the first line break (i.e. after command echo). */
export function afterEdgeTxEcho(output: string): string {
  const firstNewline = Math.max(output.indexOf('\n'), output.indexOf('\r'));
  return firstNewline >= 0 ? output.slice(firstNewline + 1) : '';
}

export interface EdgeTxCliSessionOptions {
  /** Idle timeout per CLI command in ms (default `5000`). */
  readonly timeoutMs?: number;
  /** Optional log callback. */
  readonly onLog?: (message: string) => void;
}

export interface EdgeTxCliCommandOptions {
  /** Optional raw binary payload written immediately after `${command}\n`. */
  readonly rawPayload?: Uint8Array;
  /** Override idle timeout for this command in ms. */
  readonly timeoutMs?: number;
  /** Custom error factory when the idle timeout expires. */
  readonly onTimeoutError?: (timeoutMs: number) => Error;
}

export type EdgeTxProbeMatch<T> = { readonly done: true; readonly value: T } | { readonly done: false };

export interface EdgeTxCliProbeOptions<T> {
  /** Total wait timeout in ms. */
  readonly timeoutMs: number;
  /** Optional log line emitted before sending the command. */
  readonly logLabel?: string;
  /** Evaluate accumulated output after each chunk. */
  readonly onOutput: (output: string, chunk: Uint8Array) => EdgeTxProbeMatch<T>;
  /** Value returned when `timeoutMs` expires before `onOutput` matches. */
  readonly onTimeout: (output: string) => T;
  /** Value returned when writing to the transport throws. */
  readonly onError: () => T;
}

/**
 * Serialized line-oriented EdgeTX CLI session over a {@link SerialTransport}.
 */
export class EdgeTxCliSession {
  private readonly defaultTimeoutMs: number;
  private readonly log: (message: string) => void;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly transport: SerialTransport,
    options: EdgeTxCliSessionOptions = {},
  ) {
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this.log = options.onLog ?? ((): void => undefined);
  }

  /** Serialize async work over the single-threaded EdgeTX CLI link. */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Write a single newline-terminated command line. */
  async writeLine(command: string): Promise<void> {
    await this.transport.write(encoder.encode(`${command}\n`));
  }

  /**
   * Send a command (and optional raw payload bytes), wait for the trailing `> `
   * prompt with an idle timeout, and return the stripped response body.
   */
  runCommand(command: string, options: EdgeTxCliCommandOptions = {}): Promise<string> {
    return this.enqueue(() => this.runCommandUnlocked(command, options));
  }

  /**
   * Unserialized variant for callers already executing inside {@link enqueue}.
   */
  async runCommandUnlocked(
    command: string,
    options: EdgeTxCliCommandOptions = {},
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const decoder = new TextDecoder('utf-8');
    const chunks: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let resolveCmd: ((text: string) => void) | undefined;
    let rejectCmd: ((error: Error) => void) | undefined;

    const done = new Promise<string>((resolve, reject) => {
      resolveCmd = resolve;
      rejectCmd = reject;
    });

    const resetTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rejectCmd?.(
          options.onTimeoutError !== undefined
            ? options.onTimeoutError(timeoutMs)
            : new Error(`EdgeTX CLI "${command}" timed out after ${timeoutMs} ms`),
        );
      }, timeoutMs);
    };

    const unsubscribe = this.transport.onData((chunk) => {
      if (settled) return;
      chunks.push(chunk);
      resetTimer();
      // Fast tail check before concatenating/decoding the entire response buffer.
      if (chunk.length > 0 && chunk[chunk.length - 1] !== 0x20) return;
      const output = decoder.decode(concatBytes(chunks));
      if (hasEdgeTxPrompt(output)) {
        settled = true;
        resolveCmd?.(stripCliFraming(output, command));
      }
    });

    try {
      resetTimer();
      await this.writeLine(command);
      if (options.rawPayload !== undefined && options.rawPayload.length > 0) {
        await this.transport.write(options.rawPayload);
      }
      return await done;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    }
  }

  /**
   * Run a non-throwing probe command with custom incremental output matching
   * and a hard timeout.
   */
  async runProbe<T>(command: string, options: EdgeTxCliProbeOptions<T>): Promise<T> {
    const decoder = new TextDecoder('utf-8');
    const chunks: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let resolveProbe: ((value: T) => void) | undefined;

    const done = new Promise<T>((resolve) => {
      resolveProbe = resolve;
    });

    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      resolveProbe?.(value);
    };

    const unsubscribe = this.transport.onData((chunk) => {
      if (settled) return;
      chunks.push(chunk);
      const output = decoder.decode(concatBytes(chunks));
      const match = options.onOutput(output, chunk);
      if (match.done) {
        finish(match.value);
      }
    });

    try {
      timer = setTimeout(() => {
        finish(options.onTimeout(decoder.decode(concatBytes(chunks))));
      }, options.timeoutMs);
      if (options.logLabel !== undefined) this.log(options.logLabel);
      await this.writeLine(command);
      return await done;
    } catch {
      return options.onError();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    }
  }

  /**
   * Send a sequence of CLI commands spaced by `lineDelayMs`, capturing and
   * returning all output emitted during the sequence.
   */
  async runSequence(
    commands: readonly string[],
    options: { readonly lineDelayMs?: number } = {},
  ): Promise<string> {
    const lineDelayMs = options.lineDelayMs ?? 50;
    const decoder = new TextDecoder('utf-8');
    const chunks: Uint8Array[] = [];
    const unsubscribe = this.transport.onData((chunk) => {
      chunks.push(chunk);
    });
    try {
      for (const cmd of commands) {
        this.log(`EdgeTX CLI> ${cmd}`);
        await this.writeLine(cmd);
        if (lineDelayMs > 0) await sleep(lineDelayMs);
      }
      return decoder.decode(concatBytes(chunks));
    } finally {
      unsubscribe();
    }
  }
}
