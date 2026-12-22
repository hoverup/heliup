// SPDX-License-Identifier: GPL-3.0-only

/**
 * Reading a Rotorflight CLI dump that heliup did not capture itself.
 *
 * People already keep `diff all` / `dump all` files from the Configurator,
 * and those are often the best copy of an aircraft's configuration — better
 * than anything heliup holds, as a real recovery proved. Importing one is
 * therefore a first-class path, but an unverified config file is dangerous
 * input: restoring another helicopter's servo trims and geometry onto this
 * one is a mechanical-damage risk. Everything here exists to identify a
 * dump before it is offered for restore.
 */

export type DumpKind =
  /** `diff all` — only what differs from the running firmware's defaults. */
  | 'diff'
  /** `dump all` — absolute state, independent of what the firmware defaults to. */
  | 'dump'
  | 'unknown';

export interface DumpMetadata {
  readonly kind: DumpKind;
  /** Firmware version from the `# version` header, e.g. "4.5.1". */
  readonly firmwareVersion?: string;
  /** MCU target from the header, e.g. "STM32F405". */
  readonly targetName?: string;
  /** `mcu_id` line — the aircraft's identity, matched against the live board. */
  readonly mcuId?: string;
  readonly boardName?: string;
  readonly craftName?: string;
  /** Lines that would actually be replayed (comments/blanks/batch excluded). */
  readonly commandCount: number;
  readonly lineCount: number;
}

export class DumpParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DumpParseError';
  }
}

const VERSION_RE =
  /^#\s*Rotorflight\s*\/\s*(\S+)\s*\([^)]*\)\s*(\d+\.\d+\.\d+(?:[-\w.]*)?)/i;

/**
 * Identify a dump. Throws when the text is not a Rotorflight CLI dump at
 * all — better to refuse than to replay arbitrary lines into a flight
 * controller.
 */
export function parseDumpMetadata(text: string): DumpMetadata {
  const lines = text.split(/\r?\n/);
  let firmwareVersion: string | undefined;
  let targetName: string | undefined;
  let mcuId: string | undefined;
  let boardName: string | undefined;
  let craftName: string | undefined;
  let commandCount = 0;
  let sawDumpMarker = false;
  let sawDiffMarker = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#')) {
      const version = VERSION_RE.exec(line);
      if (version) {
        targetName = version[1];
        firmwareVersion = version[2];
      }
      // `dump all` prints every value including defaults; `diff all` says so.
      if (/^#\s*diff\b/i.test(line)) sawDiffMarker = true;
      if (/^#\s*dump\b/i.test(line)) sawDumpMarker = true;
      const name = /^#\s*name:\s*(.+)$/i.exec(line);
      if (name) craftName = name[1]!.trim();
      continue;
    }
    if (/^batch\s+(start|end)\b/i.test(line) || line === 'save') continue;
    commandCount++;
    const mcu = /^mcu_id\s+([0-9a-f]+)$/i.exec(line);
    if (mcu) mcuId = mcu[1]!.toLowerCase();
    const board = /^board_name\s+(\S+)$/i.exec(line);
    if (board) boardName = board[1];
    const craft = /^set\s+name\s*=\s*(.+)$/i.exec(line);
    if (craft) craftName ??= craft[1]!.trim();
  }

  if (commandCount === 0) {
    throw new DumpParseError('no CLI commands found — is this a Rotorflight dump?');
  }
  // A dump always re-establishes identity or settings; a random text file will not.
  if (firmwareVersion === undefined && mcuId === undefined && boardName === undefined) {
    throw new DumpParseError(
      'missing the version header, mcu_id and board_name — refusing to treat this as a config dump',
    );
  }

  return {
    kind: sawDumpMarker ? 'dump' : sawDiffMarker ? 'diff' : 'unknown',
    ...(firmwareVersion !== undefined ? { firmwareVersion } : {}),
    ...(targetName !== undefined ? { targetName } : {}),
    ...(mcuId !== undefined ? { mcuId } : {}),
    ...(boardName !== undefined ? { boardName } : {}),
    ...(craftName !== undefined ? { craftName } : {}),
    commandCount,
    lineCount: lines.length,
  };
}

export type DumpIdentityMatch =
  /** The dump names this exact board. */
  | 'match'
  /** The dump names a DIFFERENT board — restoring it is a safety risk. */
  | 'mismatch'
  /** No mcu_id in the dump; identity cannot be proven either way. */
  | 'unknown';

/**
 * Compare a dump's `mcu_id` with the connected aircraft's STM32 uid.
 * A mismatch means the file belongs to another helicopter: its servo trims
 * and swashplate geometry would be wrong for this one.
 */
export function matchDumpToAircraft(
  metadata: DumpMetadata,
  stm32Uid: string | undefined,
): DumpIdentityMatch {
  if (metadata.mcuId === undefined || stm32Uid === undefined) return 'unknown';
  return metadata.mcuId.toLowerCase() === stm32Uid.toLowerCase() ? 'match' : 'mismatch';
}
