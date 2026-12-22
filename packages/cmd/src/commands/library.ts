// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup library` — firmware's home, from a terminal.
 *
 * `list` is the merged view: the manifest's hash-pinned artifacts first (a
 * VIEW of the knowledge base, never stored) and then everything indexed on
 * this host — operator files and promoted backups, bytes in
 * `<home>/objects/`. `import` is the file → library half of the
 * custom-firmware flow: classify, ask where the bytes do not decide, refuse a
 * contradiction, hash, index.
 *
 * The web app has NO library surface yet, deliberately — the Firmware-files
 * zone's dissolution into the library is deferred until the bench FC-flash
 * ladder completes (`docs/data-model.md` §5.4) — so these commands are named
 * against the model's own noun rather than a screen. When the zone dissolves,
 * §1's map gains the app-side rows.
 *
 * The class question is DATA ENTRY, not consent, which is why `--class` exists
 * where `--yes` never will: naming a class states a fact heliup then judges
 * (a positive contradiction is refused however it arrived), where a consent
 * flag would wave through whatever the flow was going to ask.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  isComponentId,
  libraryClassKey,
  libraryView,
  type LibraryClass,
  type LibraryEntry,
} from '@heliup/core';
import {
  LibraryClassifyError,
  LibraryImportRefusedError,
  importFirmwareFile,
  type AskClassQuestion,
} from '@heliup/flows';
import { FileByteStore, objectsPath } from '@heliup/node';
import { stringOption } from '../args.js';
import type { Cli } from '../context.js';
import { CommandError, Refusal } from '../exit.js';

const SUBCOMMANDS = ['list', 'import'] as const;

export async function commandLibrary(cli: Cli): Promise<number> {
  const [sub, ...rest] = cli.args.rest;
  switch (sub) {
    case undefined:
    case 'list':
      return list(cli);
    case 'import':
      return importOne(cli, rest[0]);
    default:
      throw new CommandError(
        `heliup library has no subcommand "${sub}". It has ${SUBCOMMANDS.join(', ')}.`,
      );
  }
}

function describeEntry(entry: LibraryEntry): string {
  const provenance =
    entry.provenance.kind === 'manifest'
      ? 'manifest'
      : entry.provenance.kind === 'operator-file'
        ? 'imported file'
        : `promoted backup (${entry.provenance.device})`;
  const version = entry.version !== undefined ? ` ${entry.version}` : '';
  const size = entry.bytes > 0 ? ` · ${Math.round(entry.bytes / 1024)} KiB` : '';
  return (
    `${libraryClassKey(entry.deviceClass)}${version} — ${entry.label}` +
    ` · ${provenance}${size} · sha256 ${entry.sha256.slice(0, 12)}…`
  );
}

function entryRecord(entry: LibraryEntry): Readonly<Record<string, unknown>> {
  return {
    type: 'library-entry',
    id: entry.id,
    component: entry.deviceClass.component,
    targetKey: entry.deviceClass.targetKey,
    sha256: entry.sha256,
    bytes: entry.bytes,
    label: entry.label,
    version: entry.version ?? null,
    provenance: entry.provenance.kind,
    addedAt: entry.addedAt ?? null,
  };
}

async function list(cli: Cli): Promise<number> {
  const registry = await cli.openRegistry();
  const view = libraryView(cli.manifest, { entries: [...registry.libraryEntries()].reverse() });
  cli.out.heading('Library — every image heliup can write');
  if (view.length === 0) {
    cli.out.line('Nothing yet. The manifest pins nothing and nothing has been imported.');
  }
  for (const entry of view) cli.out.line(describeEntry(entry));
  for (const entry of view) cli.out.record(entryRecord(entry));
  return 0;
}

/** `--class am32/GOOSKY_3S_F421` → a LibraryClass, or a loud argument error. */
function parseClassOption(raw: string): LibraryClass {
  const slash = raw.indexOf('/');
  const component = slash === -1 ? '' : raw.slice(0, slash);
  const targetKey = slash === -1 ? '' : raw.slice(slash + 1);
  if (!isComponentId(component) || targetKey === '') {
    throw new CommandError(
      `--class takes component/targetKey (e.g. am32/GOOSKY_3S_F421, rotorflight/STM32F405), ` +
        `not "${raw}".`,
    );
  }
  return { component, targetKey };
}

async function importOne(cli: Cli, path: string | undefined): Promise<number> {
  if (path === undefined) {
    throw new CommandError('heliup library import takes a file: heliup library import FILE');
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch (error) {
    throw new Refusal(
      `heliup could not read "${path}" ` +
        `(${error instanceof Error ? error.message : String(error)}).`,
      'Name a file that exists. Nothing was indexed.',
    );
  }

  const explicit = stringOption(cli.args, 'class');
  const answered = explicit !== undefined ? parseClassOption(explicit) : undefined;

  // The ask is DATA ENTRY: an explicit --class answers it, a terminal answers
  // it, and a host with neither leaves the callback out entirely so the flow's
  // own "no way to ask" refusal fires — one message, owned by the flow.
  const askClass =
    answered !== undefined
      ? async (): Promise<LibraryClass | undefined> => answered
      : cli.terminal.interactive
        ? async (question: AskClassQuestion): Promise<LibraryClass | undefined> => {
            cli.out.line();
            cli.out.line(`What is ${question.fileName} for? The bytes say:`);
            for (const line of question.evidence) cli.out.line(`  ${line}`);
            const hint =
              question.component !== undefined
                ? `${question.component}/<target>`
                : 'component/target, e.g. am32/GOOSKY_3S_F421 or elrs/BFPV_Nano_2G4RX';
            const answer = await cli.terminal.question(
              `Device class (${hint}), empty to stop: `,
            );
            const trimmed = answer?.trim();
            if (trimmed === undefined || trimmed === '') return undefined;
            return parseClassOption(trimmed);
          }
        : undefined;

  const registry = await cli.openRegistry();
  try {
    const imported = await importFirmwareFile({
      fileName: basename(path),
      bytes,
      registry,
      store: new FileByteStore(objectsPath(cli.home)),
      ...(askClass !== undefined ? { askClass } : {}),
    });
    cli.out.line(
      imported.existed
        ? `Already in the library — the same bytes, the same entry:`
        : 'Indexed:',
    );
    cli.out.line(`  ${describeEntry(imported.entry)}`);
    cli.out.record({ ...entryRecord(imported.entry), existed: imported.existed });
    return 0;
  } catch (error) {
    // Every classification exit happens before the index is touched, so these
    // are true refusals: nothing was written, not to a device and not to the
    // registry.
    if (error instanceof LibraryImportRefusedError || error instanceof LibraryClassifyError) {
      throw new Refusal(error.message, 'Nothing was indexed.');
    }
    throw error;
  }
}
