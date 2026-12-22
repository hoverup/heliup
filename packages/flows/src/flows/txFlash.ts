// SPDX-License-Identifier: GPL-3.0-only

/**
 * Scan and flash an internal ExpressLRS TX module over EdgeTX USB VCP serial
 * passthrough (e.g. RadioMaster TX16S / TX15 internal ESP32 / ESP32-S3).
 *
 * Mirrors `rxFlash.ts` closely — one passthrough session:
 *  1. Free refusals before touching the handset (non-empty phrase, zip unpack,
 *     `targets.json` present).
 *  2. Enter EdgeTX CLI passthrough (`enterEdgeTxPassthrough`), settle, and read
 *     the module's CRSF `DEVICE_INFO` (`readElrsTxOverPassthrough`).
 *  3. Refuse unless the module answers, identifies as ExpressLRS, and resolves
 *     to EXACTLY ONE TX entry in the pinned bundle's `targets.json`
 *     (`elrsTxTargetsNamed` — never the first match).
 *  4. Build the multi-part ESP32 flash plan (`elrsTxPartsFromRelease`).
 *  5. Call `confirm(facts)`. Declining writes nothing.
 *  6. Send the CRSF bootloader frame (`enterElrsTxBootloader`) and write all
 *     segments (`flashEsp32Parts`). Map `ElrsWriteError` with `erased === false`
 *     to `RadioTxFlashRefusal` and `erased === true` to `RadioTxFlashIncomplete`.
 *  7. Record the write in the registry journal for `rf` when a radio is
 *     supplied.
 */

import { resolveCrsfVersion } from '../rx.js';
import {
  firmwareImageFingerprint,
  readZip,
  sleep as delay,
  type ArtifactRef,
  type DetectionSource,
  type Registry,
  type SerialTransport,
} from '@heliup/core';
import {
  EDGETX_PASSTHROUGH_SETTLE_MS,
  ElrsWriteError,
  elrsReleaseTargets,
  elrsTxPartsFromRelease,
  elrsTxTargetsNamed,
  enterEdgeTxPassthrough,
  enterElrsTxBootloader,
  flashEsp32Parts,
  readElrsTxOverPassthrough,
  type ElrsRegulatoryDomain,
} from '@heliup/upstream';
import { sha256Hex } from '../flash/artifacts.js';

/** A refusal: nothing was written to the TX module. */
export class RadioTxFlashRefusal extends Error {
  constructor(
    message: string,
    readonly linkConsumed = false,
  ) {
    super(message);
    this.name = 'RadioTxFlashRefusal';
  }
}

/** The write started and did not finish: the module may hold a partial image. */
export class RadioTxFlashIncomplete extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RadioTxFlashIncomplete';
  }
}

export interface ScanRadioTxOptions {
  readonly transport: SerialTransport;
  readonly registry?: Registry;
  readonly radioId?: string;
  readonly source?: DetectionSource;
  readonly baud?: number;
  readonly lineDelayMs?: number;
  readonly settleMs?: number;
  readonly pingTimeoutMs?: number;
  readonly pingAttempts?: number;
  readonly onLog?: (message: string) => void;
}

export interface ScanRadioTxOutcome {
  readonly name: string | undefined;
  readonly version: string | undefined;
  readonly isElrs: boolean;
  readonly recorded: boolean;
}

/**
 * Enter EdgeTX USB passthrough, read the internal TX module's CRSF
 * `DEVICE_INFO`, and optionally record `rf` in the registry.
 */
export async function scanRadioTxOverPassthrough(
  options: ScanRadioTxOptions,
): Promise<ScanRadioTxOutcome> {
  const log = options.onLog ?? ((): void => undefined);
  await enterEdgeTxPassthrough(options.transport, {
    ...(options.baud !== undefined ? { baud: options.baud } : {}),
    ...(options.lineDelayMs !== undefined ? { lineDelayMs: options.lineDelayMs } : {}),
    onLog: log,
  });
  const settleMs = options.settleMs ?? EDGETX_PASSTHROUGH_SETTLE_MS;
  if (settleMs > 0) await delay(settleMs);

  const read = await readElrsTxOverPassthrough(options.transport, {
    ...(options.pingTimeoutMs !== undefined ? { timeoutMs: options.pingTimeoutMs } : {}),
    ...(options.pingAttempts !== undefined ? { attempts: options.pingAttempts } : {}),
    onLog: log,
  });

  const name = read.info?.displayName;
  let version = read.version;
  let recorded = false;
  if (
    options.registry !== undefined &&
    options.radioId !== undefined &&
    read.isElrs &&
    read.version !== undefined
  ) {
    version = resolveCrsfVersion(read.version, options.registry, options.radioId, 'rf');
    await options.registry.recordRadioDetection(options.radioId, [
      {
        device: 'rf',
        version,
        source: options.source ?? 'manual',
        ...(name !== undefined ? { firmwareName: name } : {}),
      },
    ]);
    recorded = true;
  }

  return {
    name,
    version,
    isElrs: read.isElrs,
    recorded,
  };
}

/** Everything the operator agrees to, gathered before writing to the TX module. */
export interface RadioTxFlashFacts {
  /** What the internal TX module called itself over CRSF. */
  readonly name: string;
  readonly currentVersion: string | undefined;
  readonly targetVersion: string;
  /** `vendor.category.id` in the bundle's `targets.json`. */
  readonly targetKey: string;
  readonly productName: string;
  readonly domain: ElrsRegulatoryDomain;
  readonly firmwarePath: string;
  readonly layoutPath: string;
  readonly parts: readonly { readonly name: string; readonly offset: number; readonly bytes: number }[];
  readonly totalBytes: number;
  readonly binding: 'phrase' | 'keep';
  readonly uidHex?: string;
  readonly bundleSha256: string;
}

export interface FlashRadioTxOptions {
  readonly transport: SerialTransport;
  readonly registry?: Registry;
  readonly radioId?: string;
  readonly bundle: {
    readonly bytes: Uint8Array;
    readonly artifact: ArtifactRef;
    readonly version: string;
  };
  readonly domain: ElrsRegulatoryDomain;
  /** Binding phrase to write, or undefined to leave the stored binding alone. */
  readonly phrase: string | undefined;
  /** Fresh per flash. Supplied so flows stays free of host randomness. */
  readonly flashDiscriminator: number;
  readonly confirm: (facts: RadioTxFlashFacts) => Promise<boolean>;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (written: number, total: number) => void;
  readonly baud?: number;
  readonly lineDelayMs?: number;
  readonly settleMs?: number;
  readonly bootloaderSettleMs?: number;
  readonly pingTimeoutMs?: number;
  readonly pingAttempts?: number;
  readonly sync?: { readonly attempts: number; readonly timeoutMs: number };
}

export interface RadioTxFlashOutcome {
  readonly facts: RadioTxFlashFacts;
  readonly partsWritten: number;
  readonly bytesWritten: number;
  readonly running: boolean;
}

/**
 * Flash an internal ExpressLRS TX module over EdgeTX USB VCP serial
 * passthrough in one session.
 */
export async function flashRadioTxOverPassthrough(
  options: FlashRadioTxOptions,
): Promise<RadioTxFlashOutcome> {
  const log = options.onLog ?? ((): void => undefined);

  // ── Free refusals: nothing has been handed over yet. ─────────────────────
  if (options.phrase !== undefined && options.phrase === '') {
    throw new RadioTxFlashRefusal('the binding phrase is empty', false);
  }
  const entries = await readZip(options.bundle.bytes);
  const targets = elrsReleaseTargets(entries);

  // ── Hand-over: from here every refusal has consumed the serial link. ─────
  await enterEdgeTxPassthrough(options.transport, {
    ...(options.baud !== undefined ? { baud: options.baud } : {}),
    ...(options.lineDelayMs !== undefined ? { lineDelayMs: options.lineDelayMs } : {}),
    onLog: log,
  });
  const settleMs = options.settleMs ?? EDGETX_PASSTHROUGH_SETTLE_MS;
  if (settleMs > 0) await delay(settleMs);

  const read = await readElrsTxOverPassthrough(options.transport, {
    ...(options.pingTimeoutMs !== undefined ? { timeoutMs: options.pingTimeoutMs } : {}),
    ...(options.pingAttempts !== undefined ? { attempts: options.pingAttempts } : {}),
    onLog: log,
  });
  if (read.info === undefined) {
    throw new RadioTxFlashRefusal(
      'the internal TX module did not answer CRSF over EdgeTX passthrough; nothing was written',
      true,
    );
  }
  if (!read.isElrs) {
    throw new RadioTxFlashRefusal(
      `"${read.info.displayName}" did not identify as ExpressLRS; heliup will not write ExpressLRS firmware to it`,
      true,
    );
  }

  const name = read.info.displayName;
  const matches = elrsTxTargetsNamed(targets, name);
  if (matches.length !== 1) {
    throw new RadioTxFlashRefusal(
      matches.length === 0
        ? `no transmitter in ExpressLRS ${options.bundle.version} matches "${name}"`
        : `${matches.length} transmitters in ExpressLRS ${options.bundle.version} match ` +
            `"${name}" (${matches.map((m) => m.key).join(', ')}) — heliup will not guess`,
      true,
    );
  }
  const target = matches[0]!;

  let built;
  try {
    built = elrsTxPartsFromRelease({
      entries,
      target,
      domain: options.domain,
      ...(options.phrase !== undefined ? { phrase: options.phrase } : {}),
      flashDiscriminator: options.flashDiscriminator,
    });
  } catch (error) {
    throw new RadioTxFlashRefusal(error instanceof Error ? error.message : String(error), true);
  }

  const uid = built.options.uid;
  const totalBytes = built.parts.reduce((sum, part) => sum + part.data.byteLength, 0);
  const facts: RadioTxFlashFacts = {
    name,
    currentVersion: read.version,
    targetVersion: options.bundle.version,
    targetKey: target.key,
    productName: target.entry.product_name,
    domain: options.domain,
    firmwarePath: built.firmwarePath,
    layoutPath: built.layoutPath,
    parts: built.parts.map((part) => ({
      name: part.name,
      offset: part.offset,
      bytes: part.data.byteLength,
    })),
    totalBytes,
    binding: uid !== undefined ? 'phrase' : 'keep',
    ...(uid !== undefined
      ? { uidHex: uid.map((byte) => byte.toString(16).padStart(2, '0')).join(' ') }
      : {}),
    bundleSha256: options.bundle.artifact.sha256,
  };

  if (!(await options.confirm(facts))) {
    throw new RadioTxFlashRefusal('the flash was declined', true);
  }

  // ── Enter ROM bootloader and write all segments. ─────────────────────────
  await enterElrsTxBootloader(options.transport, { onLog: log });
  const bootSettleMs = options.bootloaderSettleMs ?? 100;
  if (bootSettleMs > 0) await delay(bootSettleMs);

  let outcome;
  try {
    outcome = await flashEsp32Parts(options.transport, built.parts, {
      onLog: log,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      ...(options.sync !== undefined
        ? { syncAttempts: options.sync.attempts, syncTimeoutMs: options.sync.timeoutMs }
        : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof ElrsWriteError && !error.erased) {
      throw new RadioTxFlashRefusal(
        `the TX module did not enter its bootloader (${detail}); nothing was erased`,
        true,
      );
    }
    if (!(error instanceof ElrsWriteError)) {
      throw new RadioTxFlashRefusal(
        `the TX module did not enter its bootloader (${detail}); nothing was erased`,
        true,
      );
    }
    throw new RadioTxFlashIncomplete(`the TX module write stopped: ${detail}`);
  }

  if (options.registry !== undefined && options.radioId !== undefined) {
    await options.registry.appendJournal(options.radioId, {
      device: 'rf',
      facet: 'firmware',
      cause: 'write',
      provenance:
        `heliup wrote ExpressLRS ${options.bundle.version} (${options.domain}, ${target.key}) ` +
        'over EdgeTX USB serial passthrough',
      fingerprint: firmwareImageFingerprint({
        sha256: await sha256Hex(built.image),
        bytes: built.image.byteLength,
      }),
      content: {
        kind: 'artifact',
        sha256: options.bundle.artifact.sha256,
        ...(options.bundle.artifact.url !== undefined ? { url: options.bundle.artifact.url } : {}),
      },
      version: options.bundle.version,
    });
    await options.registry.recordRadioDetection(options.radioId, [
      {
        device: 'rf',
        version: options.bundle.version,
        source: 'msp',
        ...(name !== undefined ? { firmwareName: name } : {}),
      },
    ]);
  }

  return {
    facts,
    partsWritten: outcome.partsWritten,
    bytesWritten: outcome.bytesWritten,
    running: outcome.ran,
  };
}
