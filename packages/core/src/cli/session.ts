// SPDX-License-Identifier: GPL-3.0-only

import { asciiFromBytes, bytesFromAscii } from '../msp/frame.js';
import { TransportClosedError, type SerialTransport, type Unsubscribe } from '../transport/serial.js';

/**
 * Rotorflight CLI (Betaflight lineage) over a serial transport.
 *
 * While the FC runs in MSP mode, a lone '#' between MSP frames switches it to
 * a line-oriented text CLI that echoes input and terminates every response
 * with a `# ` prompt. `exit` leaves the CLI by REBOOTING the flight
 * controller, which usually drops the USB serial link — after `exit()`,
 * treat the transport as gone and reconnect to talk to the FC again.
 *
 * Prompt detection is deliberately conservative: `diff all` dumps contain
 * comment lines that also start with "# ", and chunk boundaries can land
 * right after such a prefix. A response therefore only counts as complete
 * when the buffer ends with the prompt AND the link has stayed quiet for
 * `settleMs`.
 */

export interface CliSessionOptions {
  /** Overall time to wait for a prompt after enter or a command. Default 5000. */
  readonly timeoutMs?: number;
  /** Quiet time that must follow a trailing prompt before trusting it. Default 60. */
  readonly settleMs?: number;
}

export class CliTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`CLI ${operation}: no prompt within ${timeoutMs}ms`);
    this.name = 'CliTimeoutError';
  }
}

/** What {@link CliSession.runMaybeRebooting} found out. */
export interface CliCommandOutcome {
  /** Everything the FC said. Empty when it rebooted without a word. */
  readonly output: string;
  /** The prompt never came back: the board rebooted and the link is gone. */
  readonly rebooted: boolean;
}

export interface RestoreLineError {
  readonly command: string;
  readonly response: string;
}

export interface RestoreReport {
  /** Commands actually sent (comments, blanks, and the `save` line are skipped). */
  readonly commandsSent: number;
  /** Commands the firmware answered with an error marker. */
  readonly errors: readonly RestoreLineError[];
  /** True when the restore was committed with `save` (FC reboots, link drops). */
  readonly saved: boolean;
  /**
   * Present when the firmware REFUSED to commit. Betaflight-lineage `save`
   * writes nothing when a CLI batch is active and has seen an error
   * (`prepareSave()` returns false), so a restore can otherwise look
   * successful while persisting nothing at all.
   */
  readonly saveWarning?: string;
  /**
   * Lines deliberately NOT replayed — the arming mode mapping, withheld until
   * the configuration is complete. While these are missing the FC cannot arm,
   * which is the point: the safety gate lives in the aircraft, not in
   * heliup's database, so it survives closing the browser.
   */
  readonly heldBack: readonly string[];
}

/**
 * `aux <index> <mode> <channel> <start> <end> <logic>`; mode 0 is BOXARM
 * (verified against rotorflight-firmware `src/main/fc/rc_modes.h`, where
 * `BOXARM = 0`). Withholding these lines leaves an FC that cannot arm.
 *
 * Mode 0 alone is not enough to identify the arm mapping. A `dump all` prints
 * EVERY aux slot, and an unused slot carries mode 0 because that is simply the
 * default — a real S2 Ultra dump has one live arm switch and 18 empty slots
 * that all read `aux N 0 0 1500 1500 0 0`. Those have a zero-width range, so
 * replaying one can leave BOXARM disabled but can never enable arming: it is
 * safe inline, and deferring it only obscures how many real mappings are held.
 * Anything that does not parse is withheld — the gate never guesses.
 */
export function isArmingLine(line: string): boolean {
  const trimmed = line.trim();
  const mode = /^aux\s+\d+\s+(\d+)(?:\s|$)/.exec(trimmed);
  if (mode === null || mode[1] !== '0') return false;
  const range = /^aux\s+\d+\s+0\s+\d+\s+(\d+)\s+(\d+)(?:\s|$)/.exec(trimmed);
  if (range === null) return true;
  return Number(range[1]) < Number(range[2]);
}

/**
 * `batch start` / `batch end` from a dump are NEVER replayed.
 *
 * The firmware's batch mode exists so a human can spot errors before
 * committing: while a batch is active and any command has failed,
 * `save` refuses to write EEPROM at all (rotorflight-firmware
 * `cli.c: prepareSave()`), printing "PLEASE FIX ERRORS THEN 'SAVE'".
 * heliup already tracks every rejected line itself, so replaying
 * `batch start` buys nothing and can silently void the whole restore —
 * which is exactly what wiped a real aircraft's configuration.
 */
export function isBatchLine(line: string): boolean {
  return /^batch\s+(start|end)\b/i.test(line.trim());
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_SETTLE_MS = 60;

export class CliSession {
  private buffer = '';
  private unsubscribe: Unsubscribe | undefined;
  private notify: (() => void) | undefined;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly settleMs: number;

  private constructor(
    private readonly transport: SerialTransport,
    options: CliSessionOptions,
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.unsubscribe = transport.onData((chunk) => {
      this.buffer += asciiFromBytes(chunk);
      this.notify?.();
    });
  }

  /**
   * Switch an FC currently in MSP mode into CLI mode and wait for the banner
   * prompt. Nothing else may be consuming the transport — detach any
   * MspClient first.
   */
  static async enter(transport: SerialTransport, options: CliSessionOptions = {}): Promise<CliSession> {
    const session = new CliSession(transport, options);
    try {
      await session.transport.write(bytesFromAscii('#'));
      await session.waitForPrompt('enter');
    } catch (error) {
      session.dispose();
      throw error;
    }
    return session;
  }

  /**
   * Take over a link that may ALREADY be in CLI mode, sending nothing.
   *
   * For recovery, and only for recovery. When {@link CliSession.enter} times
   * out heliup does not know which mode the FC is in — the `#` may have
   * arrived and the prompt been lost — and the only way back to a known state
   * is `exit`, which needs a session to send it. Writing `exit\n` at an FC
   * that is still in MSP mode is harmless: the MSP parser is looking for `$`
   * and a lone `#` is what switches modes, so none of those bytes mean
   * anything.
   *
   * No prompt is awaited and nothing is written by this call itself.
   */
  static attach(transport: SerialTransport, options: CliSessionOptions = {}): CliSession {
    return new CliSession(transport, options);
  }

  /** Run one command and return its output without the echo and the prompt. */
  async run(command: string): Promise<string> {
    if (this.closed) throw new TransportClosedError(`cli: ${command}`);
    this.buffer = '';
    await this.transport.write(bytesFromAscii(`${command}\n`));
    await this.waitForPrompt(command);
    return this.stripEchoAndPrompt(command);
  }

  /**
   * Run a command that might reboot the flight controller, and find out which
   * it did.
   *
   * `save` is the case this exists for and the reason it cannot be `run`: a
   * successful save writes EEPROM and REBOOTS, so no prompt ever comes back
   * and `run` would sit through its whole timeout before reporting a failure
   * that did not happen. The silence IS the success signal. A prompt coming
   * back means the firmware stayed in the CLI, which for `save` means it
   * REFUSED — and the output is then the firmware's own words about why.
   *
   * The same shape is right for anything heliup has not watched on hardware
   * (`reboot`, `bl`, `msc`): it asks the FC rather than claiming to know.
   *
   * `rebooted: true` disposes the session — the link is gone. `false` leaves it
   * open, because the FC is still sitting at the prompt and a console that
   * dropped the session there would strand an operator in CLI mode with no way
   * to type `exit`.
   */
  async runMaybeRebooting(command: string, waitMs = 1500): Promise<CliCommandOutcome> {
    if (this.closed) throw new TransportClosedError(`cli: ${command}`);
    const prompted = await this.sendAndSettle(command, waitMs);
    if (!prompted) {
      const output = this.buffer.trim();
      this.dispose();
      return { output, rebooted: true };
    }
    return { output: this.stripEchoAndPrompt(command), rebooted: false };
  }

  /** Capture the `diff all` settings dump used for snapshots. */
  diffAll(): Promise<string> {
    return this.run('diff all');
  }

  /**
   * Leave the CLI. The FC reboots and the link usually drops; a write failure
   * from the link going down mid-exit is expected and swallowed.
   */
  exit(): Promise<void> {
    return this.sendAndClose('exit');
  }

  /**
   * Reboot into the DFU bootloader. Like `exit`, the serial link drops — the
   * FC re-enumerates as a USB DFU device (WebUSB territory, not WebSerial).
   * The command name is CLI-lineage dependent; 'dfu' pending hardware
   * validation on the Goosky S2.
   */
  rebootToBootloader(command = 'dfu'): Promise<void> {
    return this.sendAndClose(command);
  }

  /**
   * Send a command the FC will never answer, then stop listening.
   *
   * `serialpassthrough` is the case this exists for: like `dfu` it hands the
   * link to something else and no prompt ever comes back, so waiting for one
   * would only time out.
   */
  sendFinalCommand(command: string): Promise<void> {
    return this.sendAndClose(command);
  }

  private async sendAndClose(command: string): Promise<void> {
    if (this.closed) return;
    try {
      await this.transport.write(bytesFromAscii(`${command}\n`));
    } catch (error) {
      if (!(error instanceof TransportClosedError)) throw error;
    } finally {
      this.dispose();
    }
  }

  /**
   * Replay a `diff all` dump — the restore half of the snapshot story.
   * Comment and blank lines are skipped; every other line runs as a command,
   * and lines the firmware rejects are collected rather than aborting
   * (settings renamed across versions are expected — the error list is the
   * seed of the migration report). A literal `save` line in the dump is
   * never run inline: with `save: true` (the default) the restore commits at
   * the end via `save`, which REBOOTS the FC and drops the link.
   */
  async restoreDump(
    dump: string,
    options: {
      save?: boolean;
      onProgress?: (sent: number, total: number) => void;
      /**
       * Withhold the arming mode mapping (default). The FC ends up fully
       * configured but unable to arm until {@link completeRestore} applies
       * the held-back lines — so an interrupted or partially-rejected
       * restore cannot leave a flyable aircraft with a silently defaulted
       * setting.
       */
      holdArming?: boolean;
    } = {},
  ): Promise<RestoreReport> {
    const save = options.save ?? true;
    const holdArming = options.holdArming ?? true;
    const all = dump
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line !== '' && !line.startsWith('#') && line !== 'save' && !isBatchLine(line),
      );
    const heldBack = holdArming ? all.filter(isArmingLine) : [];
    const lines = holdArming ? all.filter((line) => !isArmingLine(line)) : all;
    const errors: RestoreLineError[] = [];
    let commandsSent = 0;
    for (const line of lines) {
      const response = await this.run(line);
      commandsSent++;
      options.onProgress?.(commandsSent, lines.length);
      if (response.includes('###ERROR')) errors.push({ command: line, response });
    }
    if (!save) return { commandsSent, errors, saved: false, heldBack };
    const commit = await this.commitSave();
    return {
      commandsSent,
      errors,
      saved: commit.saved,
      ...(commit.warning !== undefined ? { saveWarning: commit.warning } : {}),
      heldBack,
    };
  }

  /**
   * Commit with `save` and find out whether it actually took.
   *
   * A successful save writes EEPROM and REBOOTS, so the prompt never comes
   * back — that silence is the success signal. A refused save prints a
   * warning and returns to the prompt, which is how we catch it instead of
   * reporting a restore that persisted nothing.
   */
  private async commitSave(waitMs = 1500): Promise<{ saved: boolean; warning?: string }> {
    // The prompt coming back is the tell: the FC did not reboot, so it did not
    // write EEPROM, and the buffer holds the firmware's own words about why.
    const prompted = await this.sendAndSettle('save', waitMs);
    const warning = prompted ? this.buffer.trim() : undefined;
    // Either way this session is finished: a save that took has rebooted the
    // board, and a save that was refused ends the restore.
    this.dispose();
    return prompted ? { saved: false, warning } : { saved: true };
  }

  /**
   * Send a command and wait `waitMs` to see whether the prompt comes back.
   *
   * Resolves TRUE when it did — the FC is still in the CLI — and FALSE when
   * the wait ran out or the write failed because the link had already gone,
   * which are the same fact: it rebooted. Never rejects and never disposes;
   * both callers decide that for themselves.
   *
   * The settle window is the same one {@link waitForPrompt} needs and for the
   * same reason: `# ` is also how a dump's comment lines begin, and a chunk
   * boundary can land right after one. Trusting the first trailing prompt would
   * report a save as refused because a fragment of its own output happened to
   * end that way.
   */
  private sendAndSettle(command: string, waitMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      this.buffer = '';
      let settleTimer: unknown;
      const finish = (prompted: boolean): void => {
        clearTimeout(overallTimer);
        clearTimeout(settleTimer);
        this.notify = undefined;
        resolve(prompted);
      };
      const overallTimer = setTimeout(() => finish(false), waitMs);
      this.notify = () => {
        clearTimeout(settleTimer);
        if (!this.endsWithPrompt()) return;
        settleTimer = setTimeout(() => finish(true), this.settleMs);
      };
      // A write that fails because the link is already gone is the FC
      // rebooting faster than we could ask.
      this.transport.write(bytesFromAscii(`${command}\n`)).catch(() => finish(false));
    });
  }

  /**
   * Finish a restore: apply migration fixes, then the withheld arming lines,
   * then commit. Refuses to arm-enable an aircraft whose configuration is
   * still unresolved — the caller must settle every rejected line first.
   */
  async completeRestore(options: {
    /** Replacement lines from resolved migrations (may be empty). */
    fixes?: readonly string[];
    /** The lines `restoreDump` withheld. */
    armingLines: readonly string[];
    save?: boolean;
  }): Promise<RestoreReport> {
    const errors: RestoreLineError[] = [];
    let commandsSent = 0;
    for (const line of [...(options.fixes ?? []), ...options.armingLines]) {
      const response = await this.run(line);
      commandsSent++;
      if (response.includes('###ERROR')) errors.push({ command: line, response });
    }
    if (options.save === false) return { commandsSent, errors, saved: false, heldBack: [] };
    const commit = await this.commitSave();
    return {
      commandsSent,
      errors,
      saved: commit.saved,
      ...(commit.warning !== undefined ? { saveWarning: commit.warning } : {}),
      heldBack: [],
    };
  }

  /** Stop listening without sending anything (e.g. after the link died). */
  dispose(): void {
    this.closed = true;
    this.notify = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private endsWithPrompt(): boolean {
    return this.buffer.endsWith('\n# ') || this.buffer === '# ';
  }

  private waitForPrompt(operation: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settleTimer: unknown;
      const overallTimer = setTimeout(() => {
        clearTimeout(settleTimer);
        this.notify = undefined;
        reject(new CliTimeoutError(operation, this.timeoutMs));
      }, this.timeoutMs);
      const onData = (): void => {
        clearTimeout(settleTimer);
        if (!this.endsWithPrompt()) return;
        settleTimer = setTimeout(() => {
          clearTimeout(overallTimer);
          this.notify = undefined;
          resolve();
        }, this.settleMs);
      };
      this.notify = onData;
      onData(); // the prompt may already be buffered
    });
  }

  private stripEchoAndPrompt(command: string): string {
    const text = this.buffer.replace(/\r\n?/g, '\n');
    const promptAt = text.lastIndexOf('\n# ');
    const body = promptAt === -1 ? text : text.slice(0, promptAt);
    const lines = body.split('\n');
    if (lines[0]?.trim() === command.trim()) lines.shift();
    return lines.join('\n').trim();
  }
}
