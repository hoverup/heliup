// SPDX-License-Identifier: GPL-3.0-only

/**
 * FILE → LIBRARY: the import half of the custom-firmware flow.
 *
 * The whole flow is file → library (classed, hashed) → attach to device →
 * stage; this is the first arrow. It classifies ({@link sniffFirmwareImage}),
 * asks when the bytes do not decide (`askClass` — a browser's ask is a dialog,
 * a terminal's is a prompt, and the flow must not care which), refuses a
 * contradiction and refuses to guess, stores the bytes in the host's
 * content-addressed `ByteStore`, and indexes the entry on the registry.
 *
 * Dedupe is the byte store's own property carried up: importing a file whose
 * hash is already indexed stores nothing new and returns the existing entry
 * with `existed: true` — the same entry observed twice.
 */

import type { ByteStore, LibraryClass, LibraryEntry, Registry } from '@heliup/core';
import {
  classContradiction,
  sniffFirmwareImage,
  LibraryClassifyError,
  type SniffedImage,
} from './classify.js';

export class LibraryImportRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryImportRefusedError';
  }
}

/** Everything a host needs to put the question in front of a person. */
export interface AskClassQuestion {
  readonly fileName: string;
  readonly sizeBytes: number;
  /** What the bytes said — shown whole, because the answer is judged against it. */
  readonly evidence: readonly string[];
  /** The component the bytes already decided, when they decided one. */
  readonly component?: LibraryClass['component'];
}

export interface ImportFirmwareInput {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly registry: Registry;
  readonly store: ByteStore;
  /**
   * How this host asks which class an undecidable image is. Returning
   * undefined is a cancel. ABSENT MEANS REFUSE when the bytes do not decide:
   * heliup does not guess a class it will later match flashes against.
   */
  readonly askClass?: (question: AskClassQuestion) => Promise<LibraryClass | undefined>;
  readonly note?: string;
}

export interface ImportedFirmware {
  readonly entry: LibraryEntry;
  /** True when this hash was already indexed — the same entry observed twice. */
  readonly existed: boolean;
  readonly sniff: SniffedImage;
}

/**
 * Import one operator file into the library. Every exit that is not an entry
 * is a refusal with the reason; nothing touches any device.
 */
export async function importFirmwareFile(input: ImportFirmwareInput): Promise<ImportedFirmware> {
  const sniff = await sniffFirmwareImage({ fileName: input.fileName, bytes: input.bytes });

  let deviceClass = sniff.deviceClass;
  if (deviceClass === undefined) {
    // The bytes did not decide. The operator's answer is the only way forward,
    // and its absence — no callback, or a cancel — is a refusal: heliup does
    // not guess a class it will later match flashes against.
    if (input.askClass === undefined) {
      throw new LibraryImportRefusedError(
        `heliup cannot tell what "${input.fileName}" is for (${sniff.evidence.join('; ')}) ` +
          'and this host gave it no way to ask — refusing to guess a device class',
      );
    }
    const answer = await input.askClass({
      fileName: input.fileName,
      sizeBytes: sniff.flat.image.length,
      evidence: sniff.evidence,
      ...(sniff.positiveComponent !== undefined ? { component: sniff.positiveComponent } : {}),
    });
    if (answer === undefined) {
      throw new LibraryImportRefusedError(
        `import of "${input.fileName}" cancelled — no device class was chosen and heliup ` +
          'does not guess one',
      );
    }
    // The answer wins over a failed sniff, never over a positive contradiction.
    const contradiction = classContradiction(sniff, answer);
    if (contradiction !== undefined) {
      throw new LibraryImportRefusedError(
        `refusing to index "${input.fileName}" as ${answer.component}/${answer.targetKey}: ` +
          contradiction,
      );
    }
    deviceClass = answer;
  }

  // The flattened image is what is stored and hashed: it is the byte-for-byte
  // region a device would hold (an official AM32 hex flattens to exactly the
  // application region a backup reads off the ESC), so dedupe works across
  // provenances rather than only across identical files.
  const stored = await input.store.put(sniff.flat.image);
  if (stored !== sniff.sha256) {
    throw new LibraryClassifyError(
      `the byte store hashed "${input.fileName}" to ${stored.slice(0, 12)}… where the sniff ` +
        `read ${sniff.sha256.slice(0, 12)}… — refusing an index entry that contradicts its bytes`,
    );
  }
  const result = await input.registry.addLibraryEntry({
    deviceClass,
    sha256: sniff.sha256,
    bytes: sniff.flat.image.length,
    ...(sniff.layout === 'bin' ? {} : { startAddress: sniff.flat.startAddress }),
    label: input.fileName,
    ...(sniff.version !== undefined ? { version: sniff.version } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    provenance: { kind: 'operator-file', fileName: input.fileName },
  });
  return { entry: result.entry, existed: result.existed, sniff };
}
