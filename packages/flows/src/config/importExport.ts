// SPDX-License-Identifier: GPL-3.0-only

/**
 * Bringing your own config in, and taking heliup's back out.
 *
 * heliup must not be the only place an aircraft's configuration lives. People
 * already keep `diff all` files from the Configurator, and during a real
 * recovery one of those files was the better copy — so importing one is a
 * first-class path, and every snapshot heliup holds can be written back out to
 * a plain text file that any other tool can read.
 *
 * Platform-free decisions live here; the DOM wiring stays in the app shell.
 */

import {
  matchDumpToAircraft,
  parseDumpMetadata,
  slugify,
  type DumpIdentityMatch,
  type DumpMetadata,
  type SettingsSnapshot,
} from '@heliup/core';

export interface ImportCandidate {
  readonly text: string;
  readonly metadata: DumpMetadata;
  readonly identity: DumpIdentityMatch;
  /** Where the text came from, for the snapshot's note. */
  readonly sourceName: string;
}

/**
 * Parse and identity-check a config the operator supplied. Throws
 * `DumpParseError` when the text is not a Rotorflight dump at all; a wrong
 * aircraft is *not* an error here — it is reported so the UI can say whose
 * config this is and demand an explicit override.
 */
export function reviewImport(options: {
  text: string;
  sourceName: string;
  aircraftUid: string | undefined;
}): ImportCandidate {
  const metadata = parseDumpMetadata(options.text);
  return {
    text: options.text,
    metadata,
    identity: matchDumpToAircraft(metadata, options.aircraftUid),
    sourceName: options.sourceName,
  };
}

/**
 * Why the operator may not import this file without ticking the override.
 * `undefined` means the file proves it belongs to this aircraft.
 */
export function importBlocker(
  candidate: ImportCandidate,
  aircraftUid: string | undefined,
): string | undefined {
  if (candidate.identity === 'match') return undefined;
  if (candidate.identity === 'mismatch') {
    return (
      `This config was saved from a DIFFERENT flight controller: the file says mcu_id ` +
      `${candidate.metadata.mcuId ?? '(none)'}, this board is ${aircraftUid ?? '(unknown)'}. ` +
      `Servo trims, swashplate geometry and travel limits are per-airframe — restoring the ` +
      `wrong ones can drive a servo into its mechanical stops.`
    );
  }
  if (candidate.metadata.mcuId === undefined) {
    return (
      'This file has no mcu_id line, so heliup cannot prove which aircraft it came ' +
      'from. Check it yourself before importing.'
    );
  }
  return (
    'heliup does not know this board’s uid yet, so the file’s identity cannot be ' +
    'checked. Connect the flight controller first if you want that check.'
  );
}

/** The note stored with an imported snapshot — provenance, in one line. */
export function importNote(candidate: ImportCandidate): string {
  const bits = [`imported from ${candidate.sourceName}`];
  if (candidate.metadata.kind !== 'unknown') bits.push(`${candidate.metadata.kind} all`);
  if (candidate.metadata.craftName !== undefined) bits.push(candidate.metadata.craftName);
  if (candidate.identity !== 'match') bits.push(`identity ${candidate.identity}`);
  return bits.join(' · ');
}

/** Versions to record for an imported snapshot, from its `# version` header. */
export function importedVersions(
  candidate: ImportCandidate,
): Partial<Record<'rotorflight', string>> {
  return candidate.metadata.firmwareVersion !== undefined
    ? { rotorflight: candidate.metadata.firmwareVersion }
    : {};
}

/** Filesystem-safe, sortable, and obvious a year later in a backups folder. */
export function exportFileName(snapshot: SettingsSnapshot, aircraftName: string): string {
  const slug = slugify(aircraftName, 'aircraft');
  const stamp = snapshot.takenAt.replace(/[:.]/g, '-').replace(/z$/i, '');
  const version = snapshot.versions.rotorflight;
  return `heliup-${slug}-${version !== undefined ? `rf${version}-` : ''}${stamp}.txt`;
}

/**
 * A dump heliup wrote out. The header is comment lines, so the file can be
 * pasted straight back into the Rotorflight CLI (or into heliup) unchanged.
 */
export function exportFileBody(snapshot: SettingsSnapshot, aircraftName: string): string {
  const header = [
    `# heliup export — ${aircraftName}`,
    `# snapshot ${snapshot.id} captured ${snapshot.takenAt}`,
    ...(snapshot.versions.rotorflight !== undefined
      ? [`# rotorflight ${snapshot.versions.rotorflight}`]
      : []),
    ...(snapshot.note !== undefined ? [`# note: ${snapshot.note}`] : []),
  ].join('\n');
  return `${header}\n\n${snapshot.settingsDump ?? ''}`;
}
