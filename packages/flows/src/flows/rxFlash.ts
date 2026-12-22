// SPDX-License-Identifier: GPL-3.0-only

/**
 * Flash an ExpressLRS receiver THROUGH THE FLIGHT CONTROLLER, in one
 * passthrough session: read what is there, resolve its target, ask, write.
 *
 * One session, because the FC's `serialPassthrough` has no exit — once the
 * receiver's UART is bridged the FC never speaks MSP again until it reboots
 * (CLAUDE.md; upstream RF-1). A scan followed by a flash would cost the
 * operator two replugs of USB AND the flight battery; reading over the link the
 * flash is about to use costs one, and the flash needs that one anyway.
 *
 * ## What is refused, and when
 *
 * Everything that can be decided without the receiver is decided BEFORE the
 * link is handed over, so a refusal there costs nothing: the bundle unpacks and
 * carries a `targets.json`, the phrase is non-empty. Everything that needs the
 * receiver's own answer is decided AFTER the hand-over and BEFORE the first
 * byte is written: it must answer DEVICE_PING, identify as ExpressLRS, and its
 * name must resolve to EXACTLY ONE receiver entry in the bundle's own
 * `targets.json` (never the first match — see `elrsReceiverTargetsNamed`).
 * Those refusals write nothing but DO cost the replug, and they say so.
 *
 * ## What cannot be checked, and why it is acceptable here
 *
 * The ESP8285 ROM loader cannot read flash, so there is no backup and no
 * read-back. That breaks heliup's backup-first rule on its face, and it is
 * acceptable for exactly the reason the source-of-truth model gives:
 * the FIRMWARE is upstream SOT (the bundle is pinned by hash and can be fetched
 * again), and the BINDING is operator SOT when the operator supplies the phrase
 * (heliup re-derives the UID from it). What the operator is told is that a
 * WRONG phrase replaces a working binding — the confirmation says it in words.
 * The proof the flash took is the next `heliup scan rx` after a power cycle:
 * the RUNNING firmware reports its own version, which no stage of the write
 * can fake.
 */

import {
  firmwareImageFingerprint,
  readZip,
  sleep,
  type ArtifactRef,
  type CliSessionOptions,
  type Registry,
  type SerialTransport,
} from '@heliup/core';
import {
  ELRS_BOOTLOADER_BAUD,
  ElrsWriteError,
  SERIAL_PASSTHROUGH_SETTLE_MS,
  elrsReceiverImageFromRelease,
  elrsReceiverTargetsNamed,
  elrsReleaseTargets,
  enterElrsPassthroughViaCli,
  flashElrsOverRawLink,
  readElrsOverRawLink,
  type ElrsRegulatoryDomain,
  type ElrsScanResult,
} from '@heliup/upstream';
import { sha256Hex } from '../flash/artifacts.js';

/** Everything the operator agrees to, gathered before anything is written. */
export interface ReceiverFlashFacts {
  /** What the receiver called itself over CRSF. */
  readonly name: string;
  readonly currentVersion: string | undefined;
  readonly targetVersion: string;
  /** `vendor.category.id` in the bundle's `targets.json`. */
  readonly targetKey: string;
  readonly productName: string;
  readonly domain: ElrsRegulatoryDomain;
  readonly firmwarePath: string;
  readonly layoutPath: string;
  readonly imageBytes: number;
  /** `phrase` re-binds from the phrase; `keep` writes no UID. */
  readonly binding: 'phrase' | 'keep';
  readonly uidHex?: string;
  readonly wifiOnIntervalSeconds: number;
  readonly bundleSha256: string;
}

/**
 * A refusal: NOTHING was written to the receiver. `linkConsumed` says whether
 * the FC is now stuck in passthrough (it is, for every refusal that needed the
 * receiver's answer) — the caller owes the operator the replug instruction.
 */
export class ReceiverFlashRefusal extends Error {
  constructor(
    message: string,
    readonly linkConsumed: boolean,
  ) {
    super(message);
    this.name = 'ReceiverFlashRefusal';
  }
}

/** The write started and did not finish: the receiver may hold a partial image. */
export class ReceiverFlashIncomplete extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReceiverFlashIncomplete';
  }
}

export interface ReceiverFlashOptions {
  readonly transport: SerialTransport;
  readonly registry: Registry;
  readonly aircraftId: string;
  /** The verified release bundle (`firmware.zip`) and the version it is pinned as. */
  readonly bundle: {
    readonly bytes: Uint8Array;
    readonly artifact: ArtifactRef;
    readonly version: string;
  };
  readonly domain: ElrsRegulatoryDomain;
  /** The binding phrase, or undefined to keep the receiver's stored binding. */
  readonly phrase: string | undefined;
  /** Fresh per flash. Supplied so flows stays free of host randomness. */
  readonly flashDiscriminator: number;
  /** The operator's yes, given the facts. Absent or false writes nothing. */
  readonly confirm: (facts: ReceiverFlashFacts) => Promise<boolean>;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (written: number, total: number) => void;
  readonly cli?: CliSessionOptions;
  /** Settle after the hand-over, before the receiver is spoken to. */
  readonly settleMs?: number;
  /** Bootloader handshake budget; tests shorten it. */
  readonly sync?: { readonly attempts: number; readonly timeoutMs: number };
  /** How long the new firmware is given to answer after the write; tests shorten it. */
  readonly readBackPing?: { readonly retries: number; readonly timeoutMs: number };
}

export interface ReceiverFlashOutcome {
  readonly facts: ReceiverFlashFacts;
  /**
   * True when the ROM loader handed over to the new firmware. False is a
   * WRITTEN image that needs a power cycle to start — not a failure.
   */
  readonly running: boolean;
  /**
   * What the NEW firmware said for itself, asked over the same passthrough link
   * before it is given up. Absent when it did not answer — which is not a
   * failure: the image is written, and a later scan can still confirm it.
   */
  readonly readBack?: ElrsScanResult;
}

const WIFI_ON_INTERVAL_SECONDS = 60;

/** Boot time of a freshly started receiver, as ping attempts on a link that is already open. */
const READ_BACK_PING = { retries: 4, timeoutMs: 750 } as const;

/** Ask the just-started firmware who it is. Never throws: the write already succeeded. */
async function readBackReceiver(
  options: ReceiverFlashOptions,
  log: (message: string) => void,
): Promise<ElrsScanResult | undefined> {
  try {
    const result = await readElrsOverRawLink(options.transport, {
      listenMs: 0,
      crsf: options.readBackPing ?? READ_BACK_PING,
      onLog: log,
    });
    return result.info !== undefined && result.isElrs === true ? result : undefined;
  } catch (error) {
    log(`read-back failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function flashAircraftReceiver(
  options: ReceiverFlashOptions,
): Promise<ReceiverFlashOutcome> {
  const log = options.onLog ?? ((): void => undefined);

  // ── Free refusals: nothing has been handed over yet. ─────────────────────
  if (options.phrase !== undefined && options.phrase === '') {
    throw new ReceiverFlashRefusal('the binding phrase is empty', false);
  }
  const entries = await readZip(options.bundle.bytes);
  const targets = elrsReleaseTargets(entries);

  // ── The hand-over. From here every refusal costs a replug. ───────────────
  await enterElrsPassthroughViaCli(
    options.transport,
    { ...(options.cli !== undefined ? { cli: options.cli } : {}), baud: ELRS_BOOTLOADER_BAUD },
    log,
  );
  await sleep(options.settleMs ?? SERIAL_PASSTHROUGH_SETTLE_MS);

  const read = await readElrsOverRawLink(options.transport, { onLog: log });
  if (read.info === undefined) {
    throw new ReceiverFlashRefusal(
      'the receiver did not answer, so heliup cannot tell what it would be writing to. No ' +
        'transmitter is needed. Unplug USB (and the battery, if connected), run this again, and ' +
        'plug in when heliup asks',
      true,
    );
  }
  if (read.isElrs !== true) {
    throw new ReceiverFlashRefusal(
      `"${read.info.displayName}" did not identify as ExpressLRS; heliup will not write ` +
        'ExpressLRS firmware to it',
      true,
    );
  }
  const name = read.info.displayName;
  const matches = elrsReceiverTargetsNamed(targets, name);
  if (matches.length !== 1) {
    throw new ReceiverFlashRefusal(
      matches.length === 0
        ? `no receiver in ExpressLRS ${options.bundle.version} is called "${name}", so heliup ` +
            'cannot tell which hardware layout it needs'
        : `${matches.length} receivers in ExpressLRS ${options.bundle.version} are called ` +
            `"${name}" (${matches.map((match) => match.key).join(', ')}), and they differ — heliup ` +
            'will not pick one',
      true,
    );
  }
  const target = matches[0]!;

  let built;
  try {
    built = elrsReceiverImageFromRelease({
      entries,
      target,
      domain: options.domain,
      ...(options.phrase !== undefined ? { phrase: options.phrase } : {}),
      flashDiscriminator: options.flashDiscriminator,
      wifiOnIntervalSeconds: WIFI_ON_INTERVAL_SECONDS,
    });
  } catch (error) {
    throw new ReceiverFlashRefusal(error instanceof Error ? error.message : String(error), true);
  }

  const uid = built.options.uid;
  const facts: ReceiverFlashFacts = {
    name,
    currentVersion: read.version,
    targetVersion: options.bundle.version,
    targetKey: target.key,
    productName: target.entry.product_name,
    domain: options.domain,
    firmwarePath: built.firmwarePath,
    layoutPath: built.layoutPath,
    imageBytes: built.image.length,
    binding: uid !== undefined ? 'phrase' : 'keep',
    ...(uid !== undefined
      ? { uidHex: uid.map((byte) => byte.toString(16).padStart(2, '0')).join(' ') }
      : {}),
    wifiOnIntervalSeconds: WIFI_ON_INTERVAL_SECONDS,
    bundleSha256: options.bundle.artifact.sha256,
  };
  if (!(await options.confirm(facts))) {
    throw new ReceiverFlashRefusal('the flash was declined', true);
  }

  // ── The write. ─────────────────────────────────────────────────────────
  let running: boolean;
  try {
    ({ ran: running } = await flashElrsOverRawLink(options.transport, built.image, {
      onLog: log,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      ...(options.sync !== undefined
        ? { syncAttempts: options.sync.attempts, syncTimeoutMs: options.sync.timeoutMs }
        : {}),
    }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Before FLASH_BEGIN (the bootloader request, the sync) nothing was erased:
    // a refusal to retry, not a partial image. Overclaiming here is the exit-4
    // lie in reverse — it sends somebody looking for damage that is not there.
    if (error instanceof ElrsWriteError && !error.erased) {
      throw new ReceiverFlashRefusal(
        `the receiver did not enter its bootloader (${detail}); nothing was erased`,
        true,
      );
    }
    if (!(error instanceof ElrsWriteError)) {
      throw new ReceiverFlashRefusal(
        `the receiver did not enter its bootloader (${detail}); nothing was erased`,
        true,
      );
    }
    throw new ReceiverFlashIncomplete(`the receiver write stopped: ${detail}`);
  }

  // THE WRITE RECORDS ITSELF. Written, NOT read back — the ROM cannot read —
  // so the entry says so, and the version it names is what the next scan of
  // the running firmware has to agree with. Content is a ref to the pinned
  // bundle: the image is that bundle's entry plus a block heliup can rebuild.
  await options.registry.appendJournal(options.aircraftId, {
    device: 'rx',
    facet: 'firmware',
    cause: 'write',
    provenance:
      `heliup wrote ExpressLRS ${options.bundle.version} (${options.domain}, ${target.key}) ` +
      'through the flight controller; the ESP8285 ROM cannot read flash, so it was NOT read back',
    fingerprint: firmwareImageFingerprint({
      sha256: await sha256Hex(built.image),
      bytes: built.image.length,
    }),
    content: {
      kind: 'artifact',
      sha256: options.bundle.artifact.sha256,
      ...(options.bundle.artifact.url !== undefined ? { url: options.bundle.artifact.url } : {}),
    },
    version: options.bundle.version,
  });
  await options.registry.recordAircraftDetection(options.aircraftId, [
    { device: 'rx', version: options.bundle.version, source: 'msp' },
  ]);
  const readBack = running ? await readBackReceiver(options, log) : undefined;
  return { facts, running, ...(readBack !== undefined ? { readBack } : {}) };
}
