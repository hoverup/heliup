// SPDX-License-Identifier: GPL-3.0-only

/**
 * What heliup last wrote to this card, and therefore what it is entitled to
 * remove.
 *
 * The receipt is heliup's own evidence of ownership, and it is the strongest
 * kind there is: heliup put the file there and recorded its digest. It is
 * read for OWNERSHIP only — never for the installed version. A pilot who
 * unzips a new release over the card leaves the receipt untouched and now
 * stale; its file list is still true (heliup did write those paths) while its
 * version is a lie. `inspectLuaSuite` therefore takes the version from the
 * card's own marker and the ownership from here, never the other way round.
 *
 * The per-file digest is what makes a stale receipt safe rather than
 * dangerous. If something else has rewritten a file heliup installed, the
 * digest no longer matches and the file drops to `heliup-receipt-modified`,
 * which refuses deletion. The receipt can only ever make heliup MORE
 * cautious than a fresh install would be.
 */

import type { SdVolume } from '../transport/storage.js';
import { HELIUP_RECEIPT_FILE, canonicalPath } from './layout.js';
import { readTextFile } from './volume.js';
import type { Observed } from './types.js';

export interface ReceiptFile {
  /** Canonical path, as written. */
  readonly path: string;
  readonly bytes: number;
  /** MD5 hex of the bytes heliup wrote. Change detection only. */
  readonly digest: string;
}

export interface LuaInstallReceipt {
  readonly schemaVersion: 1;
  /** The version heliup installed. Provenance for a human; NEVER the answer to "what is installed". */
  readonly version: string;
  readonly installedAt: string;
  /** Manifest baseline the artifact came from, when it came from one. */
  readonly baselineId?: string;
  /** Every path heliup wrote, with the digest of what it wrote. */
  readonly files: readonly ReceiptFile[];
}

const SOURCE = `/${HELIUP_RECEIPT_FILE}`;

function isReceiptFile(value: unknown): value is ReceiptFile {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['path'] === 'string' &&
    record['path'] !== '' &&
    typeof record['bytes'] === 'number' &&
    typeof record['digest'] === 'string'
  );
}

/**
 * Parse a receipt, rejecting anything malformed outright.
 *
 * A partially-understood receipt is worse than none: every entry heliup fails
 * to recognise is a file it will decline to delete, which is safe, but an
 * entry it MIS-reads could name a path heliup never wrote. So the whole file
 * is refused unless every entry parses, and the caller then treats the card
 * as if heliup had never installed to it.
 */
export function parseInstallReceipt(text: string): LuaInstallReceipt | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) return null;
  if (typeof record['version'] !== 'string' || record['version'] === '') return null;
  if (typeof record['installedAt'] !== 'string') return null;
  const rawFiles = record['files'];
  if (!Array.isArray(rawFiles)) return null;
  const files: ReceiptFile[] = [];
  for (const entry of rawFiles) {
    if (!isReceiptFile(entry)) return null;
    let path: string;
    try {
      path = canonicalPath(entry.path);
    } catch {
      return null;
    }
    if (path === '') return null;
    files.push({ path, bytes: entry.bytes, digest: entry.digest });
  }
  // A receipt is a file on somebody's SD card, so it is a wire format too:
  // accept the pre-rename `setId` spelling when `baselineId` is absent. Losing
  // it costs only provenance (ownership rides on `files`), but a receipt that
  // silently forgets where it came from is a receipt that has been read wrong.
  const baselineId = record['baselineId'] ?? record['setId'];
  return {
    schemaVersion: 1,
    version: record['version'],
    installedAt: record['installedAt'],
    ...(typeof baselineId === 'string' ? { baselineId } : {}),
    files,
  };
}

export async function readInstallReceipt(volume: SdVolume): Promise<Observed<LuaInstallReceipt>> {
  const result = await readTextFile(volume, HELIUP_RECEIPT_FILE);
  if (result.kind === 'absent') return { status: 'absent', source: SOURCE };
  if (result.kind === 'error') {
    return { status: 'unreadable', source: SOURCE, detail: result.detail };
  }
  const receipt = parseInstallReceipt(result.text);
  if (receipt === null) {
    return { status: 'unreadable', source: SOURCE, detail: 'not a heliup install receipt' };
  }
  return { status: 'read', value: receipt, source: SOURCE };
}

export async function writeInstallReceipt(
  volume: SdVolume,
  receipt: LuaInstallReceipt,
): Promise<void> {
  const files = [...receipt.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const data = new TextEncoder().encode(JSON.stringify({ ...receipt, files }, null, 2));
  await volume.write(HELIUP_RECEIPT_FILE, data);
}
