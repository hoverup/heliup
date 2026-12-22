// SPDX-License-Identifier: GPL-3.0-only

/**
 * Flashing EdgeTX handset firmware over STM32 DFU.
 *
 * Mirrors `flashFlow.ts` and `txFlash.ts`:
 *  1. Extract and validate the target `.bin` from the pinned EdgeTX release zip
 *     (`extractEdgeTxFirmware`). UF2 targets and invalid vector tables fail
 *     before any dialog or USB access.
 *  2. Ask `confirm(facts)`. Declining returns `{ status: 'refused' }` without
 *     calling `openDfu()`.
 *  3. Open the DFU transport via `openDfu()`, connect, download (sector-by-sector
 *     erase + write + read-back verify in `Stm32Dfuse`), leave DFU, disconnect.
 *  4. Record the flashed version (`source: 'dfu'`) and append a firmware journal
 *     entry referencing `bundle.artifact.sha256` in `Registry`.
 */

import {
  firmwareImageFingerprint,
  type ArtifactRef,
  type DfuProgress,
  type DfuTransport,
  type Registry,
} from '@heliup/core';
import { extractEdgeTxFirmware } from '@heliup/upstream';
import { sha256Hex } from '../flash/artifacts.js';

export interface EdgeTxFlashBundle {
  readonly bytes: Uint8Array;
  readonly artifact: ArtifactRef;
  readonly version: string;
}

export interface EdgeTxFlashFacts {
  readonly displayName: string;
  readonly boardFlavour: string;
  readonly fileName: string;
  readonly currentVersion?: string;
  readonly targetVersion: string;
  readonly startAddress: number;
  readonly totalBytes: number;
  readonly bundleSha256: string;
}

export interface FlashRadioEdgeTxInput {
  readonly bundle: EdgeTxFlashBundle;
  readonly boardFlavour: string;
  readonly openDfu: () => Promise<DfuTransport>;
  readonly confirm: (facts: EdgeTxFlashFacts) => Promise<boolean>;
  readonly registry?: Registry;
  readonly radioId?: string;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (progress: DfuProgress) => void;
}

export type EdgeTxFlashOutcome =
  | { readonly status: 'flashed'; readonly facts: EdgeTxFlashFacts; readonly bytesWritten: number }
  | { readonly status: 'refused'; readonly reason: string; readonly facts: EdgeTxFlashFacts };

export async function flashRadioEdgeTx(
  input: FlashRadioEdgeTxInput,
): Promise<EdgeTxFlashOutcome> {
  const log = input.onLog ?? ((): void => undefined);
  const image = await extractEdgeTxFirmware(input.bundle.bytes, input.boardFlavour);
  const segment = image.segments[0]!;
  const currentVersion =
    input.registry !== undefined && input.radioId !== undefined
      ? input.registry.getRadio(input.radioId).devices.fw?.version
      : undefined;

  const facts: EdgeTxFlashFacts = {
    displayName: image.target.displayName,
    boardFlavour: image.target.flavour,
    fileName: image.fileName,
    ...(currentVersion !== undefined ? { currentVersion } : {}),
    targetVersion: input.bundle.version,
    startAddress: segment.address,
    totalBytes: image.totalBytes,
    bundleSha256: input.bundle.artifact.sha256,
  };

  log(
    `prepared EdgeTX ${facts.targetVersion} (${facts.fileName}, ${facts.totalBytes} bytes at 0x${facts.startAddress.toString(16)})`,
  );

  if (!(await input.confirm(facts))) {
    log('cancelled — DFU device was not opened');
    return { status: 'refused', reason: 'declined', facts };
  }

  const dfu = await input.openDfu();
  await dfu.connect();
  try {
    await dfu.download(segment.data, {
      startAddress: segment.address,
      ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
    });
    await dfu.leaveDfu();
  } finally {
    await dfu.disconnect();
  }

  if (input.registry !== undefined && input.radioId !== undefined) {
    await input.registry.appendJournal(input.radioId, {
      device: 'fw',
      facet: 'firmware',
      cause: 'write',
      provenance:
        `heliup flashed EdgeTX ${facts.targetVersion} (${facts.boardFlavour}, ${facts.fileName}) ` +
        'over STM32 DFU',
      fingerprint: firmwareImageFingerprint({
        sha256: await sha256Hex(segment.data),
        bytes: segment.data.byteLength,
      }),
      content: {
        kind: 'artifact',
        sha256: input.bundle.artifact.sha256,
        ...(input.bundle.artifact.url !== undefined ? { url: input.bundle.artifact.url } : {}),
      },
      version: facts.targetVersion,
    });
    await input.registry.recordRadioDetection(input.radioId, [
      {
        device: 'fw',
        version: facts.targetVersion,
        source: 'dfu',
      },
    ]);
  }

  log(`flashed EdgeTX ${facts.targetVersion} (${facts.totalBytes} bytes)`);
  return { status: 'flashed', facts, bytesWritten: facts.totalBytes };
}
