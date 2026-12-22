// SPDX-License-Identifier: GPL-3.0-only

/**
 * One helicopter's settings onto another of the same model.
 *
 * The result is the SOURCE's dump with every per-airframe line taken from the
 * TARGET's own live dump, so it can be replayed like any restore: nothing stale
 * is left on the target, and nothing that describes the source board or its
 * mechanics travels. Pure — the caller reads, backs up, confirms and writes.
 */

import { parseDumpMetadata, type DumpMetadata } from './dump.js';

export type CopySettingsRefusal = 'different-board' | 'different-firmware' | 'unidentified';

export type CopySettingsResult =
  | { readonly ok: true; readonly dump: string }
  | { readonly ok: false; readonly reason: CopySettingsRefusal };

const PER_AIRFRAME: readonly RegExp[] = [
  // Board identity.
  /^(mcu_id|signature|board_name|board_design|manufacturer_id)\b/,
  /^(# name):/,
  // Servo centres and limits: they level this swash.
  /^(servo\s+\d+)\s/,
  // Names, calibration, mechanical trims and this airframe's flight log.
  /^set\s+(name|model_id|acc_calibration|acc_trim\w*|align_board_\w+|swash_trim|swash_collective_trim|stats_\w+)\s*=/,
];

function airframeKey(line: string): string | undefined {
  for (const pattern of PER_AIRFRAME) {
    const key = pattern.exec(line.trim())?.[1];
    if (key !== undefined) return key.replace(/\s+/g, ' ');
  }
  return undefined;
}

/** Where master settings end, so an added line cannot land inside a profile. */
const AFTER_MASTER = /^(profile\s+\d|rateprofile\s+\d|save\b|batch\s+end\b)/;

function compatibility(from: DumpMetadata, to: DumpMetadata): CopySettingsRefusal | undefined {
  if (
    from.boardName === undefined ||
    to.boardName === undefined ||
    from.firmwareVersion === undefined ||
    to.firmwareVersion === undefined
  ) {
    return 'unidentified';
  }
  if (from.boardName !== to.boardName) return 'different-board';
  if (from.firmwareVersion !== to.firmwareVersion) return 'different-firmware';
  return undefined;
}

export function copySettingsDump(source: string, target: string): CopySettingsResult {
  const reason = compatibility(parseDumpMetadata(source), parseDumpMetadata(target));
  if (reason !== undefined) return { ok: false, reason };

  const own = new Map<string, string>();
  for (const line of target.split(/\r?\n/)) {
    const key = airframeKey(line);
    if (key !== undefined) own.set(key, line);
  }

  const lines: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const key = airframeKey(line);
    if (key === undefined) {
      lines.push(line);
      continue;
    }
    // A line the target does not have is a value at its default: drop it.
    const mine = own.get(key);
    if (mine !== undefined) lines.push(mine);
    own.delete(key);
  }

  const boundary = lines.findIndex((line) => AFTER_MASTER.test(line.trim()));
  lines.splice(boundary < 0 ? lines.length : boundary, 0, ...own.values());
  return { ok: true, dump: lines.join('\n') };
}
