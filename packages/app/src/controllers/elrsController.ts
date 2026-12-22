// SPDX-License-Identifier: GPL-3.0-only

/**
 * Browser controller for ExpressLRS receiver flashing and EdgeTX internal RF
 * module scanning/flashing over USB serial passthrough.
 *
 * Keeps all ELRS orchestration, bundle download progress tracking, and modal
 * confirmation/phrase prompts out of the app shell while delegating all protocol
 * and integrity guarantees to `@heliup/flows`.
 */

import {
  formatBytes as coreFormatBytes,
  type ArtifactRef,
  type CliSessionOptions,
  type DetectionSource,
  type Registry,
  type ResolvedBaseline,
  type SerialTransport,
} from '@heliup/core';
import {
  EDGETX_PASSTHROUGH_BAUD,
  RadioTxFlashIncomplete,
  RadioTxFlashRefusal,
  ReceiverFlashIncomplete,
  ReceiverFlashRefusal,
  fetchVerifiedArtifact,
  flashAircraftReceiver,
  flashRadioTxOverPassthrough,
  readEdgeTxRadioMarker,
  scanRadioTxOverPassthrough,
  type ArtifactFetch,
  type ArtifactLocator,
  type RadioTxFlashFacts,
  type RadioTxFlashOutcome,
  type ReceiverFlashFacts,
  type ReceiverFlashOutcome,
  type ScanRadioTxOutcome,
} from '@heliup/flows';
import { deriveElrsUid, type ElrsRegulatoryDomain } from '@heliup/upstream';
import { vendoredArtifactPath } from '../flash/artifacts.js';
import { WebSerialTransport, getAuthorizedPort } from '../transport/webserial.js';
import type { ElrsFlashChoice } from '../app/dialog.js';

export type ElrsBindingMode = 'keep' | 'phrase';

/** Translate a typed `elrsFlashDialog` result into controller binding parameters and persisted UID. */
export function resolveElrsFlashBinding(chosen: ElrsFlashChoice): {
  readonly bindingMode: ElrsBindingMode;
  readonly phrase: string | undefined;
  readonly uid: readonly number[] | undefined;
} {
  switch (chosen.binding) {
    case 'phrase':
      return {
        bindingMode: 'phrase',
        phrase: chosen.bindingPhrase,
        uid: Array.from(deriveElrsUid(chosen.bindingPhrase)),
      };
    case 'saved-uid':
      return { bindingMode: 'phrase', phrase: chosen.savedUid.join(','), uid: chosen.savedUid };
    case 'keep':
      return { bindingMode: 'keep', phrase: undefined, uid: undefined };
  }
}

export interface ElrsBundleRef {
  readonly artifact: ArtifactRef;
  readonly version: string;
}

export interface ElrsDialogs {
  readonly chooseDomain: (targetLabel: string) => Promise<ElrsRegulatoryDomain | undefined>;
  readonly chooseBindingMode: (targetLabel: string) => Promise<ElrsBindingMode | undefined>;
  readonly promptBindingPhrase: (targetLabel: string) => Promise<string | undefined>;
  readonly confirmScanTx: () => Promise<boolean>;
  readonly confirmFlashRx: (facts: ReceiverFlashFacts) => Promise<boolean>;
  readonly confirmFlashTx: (facts: RadioTxFlashFacts) => Promise<boolean>;
}

export interface ElrsFlashSharedOptions {
  readonly bundle: ElrsBundleRef;
  readonly registry?: Registry;
  readonly domain?: ElrsRegulatoryDomain;
  readonly phrase?: string;
  readonly locate?: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  readonly flashDiscriminator?: () => number;
  readonly onLog?: (message: string) => void;
  readonly onDownloadProgress?: (loaded: number, total: number | undefined) => void;
  readonly onProgress?: (written: number, total: number) => void;
  readonly settleMs?: number;
  readonly sync?: { readonly attempts: number; readonly timeoutMs: number };
}

export interface FlashElrsRxOptions extends ElrsFlashSharedOptions {
  readonly transport: SerialTransport;
  readonly registry: Registry;
  readonly aircraftId: string;
  readonly dialogs: ElrsDialogs;
  readonly cli?: CliSessionOptions;
  readonly readBackPing?: { readonly retries: number; readonly timeoutMs: number };
}

export type ElrsRxFlashResult =
  | { readonly status: 'flashed'; readonly outcome: ReceiverFlashOutcome; readonly linkConsumed: true }
  | { readonly status: 'cancelled'; readonly linkConsumed: false }
  | { readonly status: 'refused'; readonly message: string; readonly linkConsumed: boolean }
  | { readonly status: 'incomplete'; readonly message: string; readonly linkConsumed: true };

export interface ScanElrsTxOptions {
  readonly transport?: SerialTransport;
  readonly acquireTransport?: () => Promise<SerialTransport>;
  readonly registry?: Registry;
  readonly radioId?: string;
  readonly source?: DetectionSource;
  readonly dialogs: Pick<ElrsDialogs, 'confirmScanTx'>;
  readonly onLog?: (message: string) => void;
  readonly baud?: number;
  readonly lineDelayMs?: number;
  readonly settleMs?: number;
  readonly pingTimeoutMs?: number;
  readonly pingAttempts?: number;
}

export type ElrsTxScanResult =
  | {
      readonly status: 'scanned';
      readonly outcome: ScanRadioTxOutcome;
      readonly matchedRadioId?: string;
    }
  | { readonly status: 'cancelled' }
  | { readonly status: 'error'; readonly message: string };

export interface FlashElrsTxOptions extends ElrsFlashSharedOptions {
  readonly transport?: SerialTransport;
  readonly acquireTransport?: () => Promise<SerialTransport>;
  readonly radioId?: string;
  readonly dialogs: ElrsDialogs;
  readonly baud?: number;
  readonly lineDelayMs?: number;
  readonly bootloaderSettleMs?: number;
  readonly pingTimeoutMs?: number;
  readonly pingAttempts?: number;
}

export type ElrsTxFlashResult =
  | { readonly status: 'flashed'; readonly outcome: RadioTxFlashOutcome; readonly linkConsumed: true }
  | { readonly status: 'cancelled'; readonly linkConsumed: false }
  | { readonly status: 'refused'; readonly message: string; readonly linkConsumed: boolean }
  | { readonly status: 'incomplete'; readonly message: string; readonly linkConsumed: true };

/** Extract the pinned ExpressLRS release bundle (`firmware.zip`) from a baseline. */
export function resolveElrsBundle(baseline: ResolvedBaseline | undefined): ElrsBundleRef | undefined {
  if (baseline === undefined) return undefined;
  const version = baseline.installTarget('elrs');
  const artifact = baseline.artifactFor('elrs', 'elrs-rx');
  if (version === undefined || artifact === undefined) return undefined;
  return { artifact, version };
}

/** Generate a fresh 32-bit flash discriminator using Web Crypto when available. */
export function nextFlashDiscriminator(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] ?? 1;
  }
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

/**
 * Reuse an already-authorized WebSerial port (or prompt if none) and wrap as
 * `WebSerialTransport`. Defaults to `EDGETX_PASSTHROUGH_BAUD` (`400000`) because
 * EdgeTX's `cliSerialPassthrough` loop dynamically overrides the internal RF
 * module UART baudrate with the host USB CDC `cliGetBaudRate()`.
 */
export async function requestElrsTxTransport(options?: { readonly baudRate?: number }): Promise<WebSerialTransport> {
  if (!('serial' in navigator)) {
    throw new Error('This browser does not expose Web Serial.');
  }
  const port = (await getAuthorizedPort()) ?? (await navigator.serial.requestPort());
  const transport = new WebSerialTransport(port, {
    baudRate: options?.baudRate ?? EDGETX_PASSTHROUGH_BAUD,
  });
  await transport.open();
  return transport;
}

/** Format byte counts concisely for confirmation dialogs and progress strings. */
function formatBytes(bytes: number): string {
  return coreFormatBytes(bytes, 'iec');
}

export function rxConfirmDetails(facts: ReceiverFlashFacts): string[] {
  return [
    `Version: ${facts.currentVersion ?? 'unknown'} → ${facts.targetVersion}`,
    `Target: ${facts.targetKey}`,
    `Regulatory domain: ${facts.domain}`,
    `Firmware image: ${formatBytes(facts.imageBytes)} (${facts.firmwarePath})`,
    facts.binding === 'phrase'
      ? `Binding: new phrase (UID ${facts.uidHex ?? 'derived'})`
      : 'Binding: keep stored binding on the receiver',
    `Bundle SHA-256: ${facts.bundleSha256.slice(0, 12)}…`,
  ];
}

export function txConfirmDetails(facts: RadioTxFlashFacts): string[] {
  const partList = facts.parts
    .map((part) => `${part.name} @ 0x${part.offset.toString(16)} (${formatBytes(part.bytes)})`)
    .join(', ');
  return [
    `Version: ${facts.currentVersion ?? 'unknown'} → ${facts.targetVersion}`,
    `Target: ${facts.targetKey}`,
    `Regulatory domain: ${facts.domain}`,
    `Segments: ${partList}`,
    `Total write size: ${formatBytes(facts.totalBytes)}`,
    facts.binding === 'phrase'
      ? `Binding: new phrase (UID ${facts.uidHex ?? 'derived'})`
      : 'Binding: keep stored binding on the transmitter',
    `Bundle SHA-256: ${facts.bundleSha256.slice(0, 12)}…`,
  ];
}

/**
 * Wrap `fetch` so streaming responses report download progress while preserving
 * `fetchVerifiedArtifact` as the single integrity and HTML-fallback check.
 */
function withDownloadProgress(
  fetchImpl: ArtifactFetch,
  onDownloadProgress: ((loaded: number, total: number | undefined) => void) | undefined,
): ArtifactFetch {
  if (onDownloadProgress === undefined) return fetchImpl;
  return async (path: string) => {
    const response = await fetchImpl(path);
    const body = (response as { readonly body?: ReadableStream<Uint8Array> | null }).body;
    if (!response.ok || body === undefined || body === null) return response;

    const lengthHeader = response.headers.get('content-length');
    const parsedLength = lengthHeader !== null ? Number.parseInt(lengthHeader, 10) : NaN;
    const total = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;

    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      async arrayBuffer(): Promise<ArrayBuffer> {
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined && value.byteLength > 0) {
            chunks.push(value);
            loaded += value.byteLength;
            onDownloadProgress(loaded, total);
          }
        }
        const merged = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return merged.buffer;
      },
    };
  };
}

/** Download and SHA-256-verify the vendored ExpressLRS release archive. */
export async function fetchElrsBundleWithProgress(
  bundle: ElrsBundleRef,
  options?: {
    readonly locate?: ArtifactLocator;
    readonly fetchImpl?: ArtifactFetch;
    readonly onDownloadProgress?: (loaded: number, total: number | undefined) => void;
    readonly onLog?: (message: string) => void;
  },
): Promise<Uint8Array> {
  const locate = options?.locate ?? vendoredArtifactPath;
  const rawFetch = options?.fetchImpl ?? fetch;
  const wrappedFetch = withDownloadProgress(rawFetch, options?.onDownloadProgress);
  options?.onLog?.(`fetching ExpressLRS ${bundle.version} release bundle…`);
  const bytes = await fetchVerifiedArtifact(bundle.artifact, locate, wrappedFetch);
  options?.onLog?.(`verified ExpressLRS ${bundle.version} (${formatBytes(bytes.byteLength)})`);
  return bytes;
}

async function resolveInteractiveOptions(
  targetLabel: string,
  options: Pick<ElrsFlashSharedOptions, 'domain' | 'phrase'>,
  dialogs: ElrsDialogs,
): Promise<{ readonly domain: ElrsRegulatoryDomain; readonly phrase: string | undefined } | undefined> {
  const domain = options.domain ?? (await dialogs.chooseDomain(targetLabel));
  if (domain === undefined) return undefined;

  let phrase = options.phrase;
  if (phrase === undefined) {
    const bindingMode = await dialogs.chooseBindingMode(targetLabel);
    if (bindingMode === undefined) return undefined;
    if (bindingMode === 'phrase') {
      const entered = await dialogs.promptBindingPhrase(targetLabel);
      if (entered === undefined) return undefined;
      phrase = entered;
    }
  }
  return { domain, phrase };
}

/**
 * Flash an aircraft's ExpressLRS receiver over the live flight controller link.
 * All operator prompts and the bundle fetch happen BEFORE handing the link to
 * serial passthrough, so cancelling or a missing bundle costs no replug.
 */
export async function flashElrsReceiverController(
  options: FlashElrsRxOptions,
): Promise<ElrsRxFlashResult> {
  const { dialogs } = options;
  const log = options.onLog ?? ((): void => undefined);

  const chosen = await resolveInteractiveOptions('ExpressLRS receiver', options, dialogs);
  if (chosen === undefined) return { status: 'cancelled', linkConsumed: false };

  let bytes: Uint8Array;
  try {
    bytes = await fetchElrsBundleWithProgress(options.bundle, {
      ...(options.locate !== undefined ? { locate: options.locate } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.onDownloadProgress !== undefined
        ? { onDownloadProgress: options.onDownloadProgress }
        : {}),
      onLog: log,
    });
  } catch (error) {
    return {
      status: 'refused',
      message: error instanceof Error ? error.message : String(error),
      linkConsumed: false,
    };
  }

  try {
    const outcome = await flashAircraftReceiver({
      transport: options.transport,
      registry: options.registry,
      aircraftId: options.aircraftId,
      bundle: {
        bytes,
        artifact: options.bundle.artifact,
        version: options.bundle.version,
      },
      domain: chosen.domain,
      phrase: chosen.phrase,
      flashDiscriminator: (options.flashDiscriminator ?? nextFlashDiscriminator)(),
      confirm: dialogs.confirmFlashRx,
      onLog: log,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      ...(options.cli !== undefined ? { cli: options.cli } : {}),
      ...(options.readBackPing !== undefined ? { readBackPing: options.readBackPing } : {}),
      ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
    });
    return { status: 'flashed', outcome, linkConsumed: true };
  } catch (error) {
    if (error instanceof ReceiverFlashRefusal) {
      return { status: 'refused', message: error.message, linkConsumed: error.linkConsumed };
    }
    if (error instanceof ReceiverFlashIncomplete) {
      return { status: 'incomplete', message: error.message, linkConsumed: true };
    }
    return {
      status: 'refused',
      message: error instanceof Error ? error.message : String(error),
      linkConsumed: true,
    };
  }
}

/**
 * Scan an internal ExpressLRS TX module over EdgeTX USB VCP serial passthrough.
 * Acquires the transport only after confirmation and always closes it afterwards.
 */
export async function scanElrsTxController(options: ScanElrsTxOptions): Promise<ElrsTxScanResult> {
  const { dialogs } = options;
  const log = options.onLog ?? ((): void => undefined);

  if (!(await dialogs.confirmScanTx())) {
    return { status: 'cancelled' };
  }

  let transport = options.transport;
  let ownsTransport = false;
  try {
    if (transport === undefined) {
      transport =
        options.acquireTransport !== undefined
          ? await options.acquireTransport()
          : await requestElrsTxTransport({ baudRate: options.baud ?? EDGETX_PASSTHROUGH_BAUD });
      ownsTransport = true;
    }
    let effectiveRadioId = options.radioId;
    let matchedRadioId: string | undefined;
    if (effectiveRadioId === undefined && options.registry !== undefined) {
      const markerId = await readEdgeTxRadioMarker(transport, {
        timeoutMs: 500,
        onLog: log,
      });
      if (markerId !== undefined) {
        const matched = options.registry.listRadios().find((r) => r.id === markerId);
        if (matched !== undefined) {
          effectiveRadioId = matched.id;
          matchedRadioId = matched.id;
        }
      }
    }
    const outcome = await scanRadioTxOverPassthrough({
      transport,
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
      ...(effectiveRadioId !== undefined ? { radioId: effectiveRadioId } : {}),
      ...(options.source !== undefined ? { source: options.source } : {}),
      ...(options.baud !== undefined ? { baud: options.baud } : {}),
      ...(options.lineDelayMs !== undefined ? { lineDelayMs: options.lineDelayMs } : {}),
      ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
      ...(options.pingTimeoutMs !== undefined ? { pingTimeoutMs: options.pingTimeoutMs } : {}),
      ...(options.pingAttempts !== undefined ? { pingAttempts: options.pingAttempts } : {}),
      onLog: log,
    });
    return {
      status: 'scanned',
      outcome,
      ...(matchedRadioId !== undefined ? { matchedRadioId } : {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      return { status: 'cancelled' };
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (ownsTransport && transport !== undefined) {
      if (transport instanceof WebSerialTransport) {
        await transport.sendBreak().catch(() => undefined);
      }
      await transport.close().catch(() => undefined);
    }
  }
}

/**
 * Flash an internal ExpressLRS TX module over EdgeTX USB VCP serial passthrough.
 * Resolves options and verifies the release bundle BEFORE acquiring the serial
 * port, so cancelling or a missing bundle never puts the handset in passthrough.
 */
export async function flashElrsTxController(options: FlashElrsTxOptions): Promise<ElrsTxFlashResult> {
  const { dialogs } = options;
  const log = options.onLog ?? ((): void => undefined);

  const chosen = await resolveInteractiveOptions('internal RF module', options, dialogs);
  if (chosen === undefined) return { status: 'cancelled', linkConsumed: false };

  let bytes: Uint8Array;
  try {
    bytes = await fetchElrsBundleWithProgress(options.bundle, {
      ...(options.locate !== undefined ? { locate: options.locate } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.onDownloadProgress !== undefined
        ? { onDownloadProgress: options.onDownloadProgress }
        : {}),
      onLog: log,
    });
  } catch (error) {
    return {
      status: 'refused',
      message: error instanceof Error ? error.message : String(error),
      linkConsumed: false,
    };
  }

  let transport = options.transport;
  let ownsTransport = false;
  try {
    if (transport === undefined) {
      transport =
        options.acquireTransport !== undefined
          ? await options.acquireTransport()
          : await requestElrsTxTransport({ baudRate: options.baud ?? EDGETX_PASSTHROUGH_BAUD });
      ownsTransport = true;
    }
    const outcome = await flashRadioTxOverPassthrough({
      transport,
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
      ...(options.radioId !== undefined ? { radioId: options.radioId } : {}),
      bundle: {
        bytes,
        artifact: options.bundle.artifact,
        version: options.bundle.version,
      },
      domain: chosen.domain,
      phrase: chosen.phrase,
      flashDiscriminator: (options.flashDiscriminator ?? nextFlashDiscriminator)(),
      confirm: dialogs.confirmFlashTx,
      onLog: log,
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      ...(options.baud !== undefined ? { baud: options.baud } : {}),
      ...(options.lineDelayMs !== undefined ? { lineDelayMs: options.lineDelayMs } : {}),
      ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
      ...(options.bootloaderSettleMs !== undefined
        ? { bootloaderSettleMs: options.bootloaderSettleMs }
        : {}),
      ...(options.pingTimeoutMs !== undefined ? { pingTimeoutMs: options.pingTimeoutMs } : {}),
      ...(options.pingAttempts !== undefined ? { pingAttempts: options.pingAttempts } : {}),
      ...(options.sync !== undefined ? { sync: options.sync } : {}),
    });
    return { status: 'flashed', outcome, linkConsumed: true };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      return { status: 'cancelled', linkConsumed: false };
    }
    if (error instanceof RadioTxFlashRefusal) {
      return { status: 'refused', message: error.message, linkConsumed: error.linkConsumed };
    }
    if (error instanceof RadioTxFlashIncomplete) {
      return { status: 'incomplete', message: error.message, linkConsumed: true };
    }
    return {
      status: 'refused',
      message: error instanceof Error ? error.message : String(error),
      linkConsumed: true,
    };
  } finally {
    if (ownsTransport && transport !== undefined) {
      if (transport instanceof WebSerialTransport) {
        await transport.sendBreak().catch(() => undefined);
      }
      await transport.close().catch(() => undefined);
    }
  }
}
