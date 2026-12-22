// SPDX-License-Identifier: GPL-3.0-only

/**
 * The read-only half of ESC support: find out what is on them.
 *
 * Nothing here writes to an ESC. The scan enters the FC's 4-way interface,
 * reads each AM32 EEPROM page, and leaves — so it is safe with props off and
 * motors disconnected, and it is the cheapest way to find out whether the
 * spec-derived AM32 layout in `@heliup/core` survives contact with real
 * hardware (see `docs/m5-hardware-validation.md`).
 */

import {
  FourWayClient,
  decodeFirmwareImage,
  enterEsc4Way,
  fingerprintEscSettings,
  firmwareImageFingerprint,
  sleep,
  type Aircraft,
  type BatteryState,
  type DetectionInput,
  type DeviceDetail,
  type EscReading,
  type MspClient,
  type MspClientOptions,
  type PlanAction,
  type Registry,
  type ResolvedManifest,
  type SerialTransport,
} from '@heliup/core';
import {
  am32ArtifactFor,
  am32HighlightFields,
  am32TimingAdvanceDegrees,
  am32VersionFromSettings,
  formatAm32Setting,
  readAm32Firmware,
  scanEscs,
  summariseEscVersions,
  MCU_FLASH_BASE,
  probeEscWrite,
  updateEscFirmware,
  parseAm32DeviceInfo,
  checkAm32SettingsPage,
  readAm32SettingsPage,
  restoreAm32Settings,
  type Am32EepromSchema,
  type Am32SettingsEdit,
  type Am32SettingsEditOutcome,
  type EscScanResult,
} from '@heliup/upstream';
import { MspClient as MspClientImpl } from '@heliup/core';
import { PASSTHROUGH_SETTLE_MS } from '@heliup/upstream';
import { probeBatteryState } from './battery.js';
import {
  fetchVerifiedArtifact,
  sha256Hex,
  type ArtifactFetch,
  type ArtifactLocator,
} from './flash/artifacts.js';
import type { EscJobImage } from './flows/job.js';

import type { EscBackupStore, StoredEscBackup } from './registry/escBackups.js';

/**
 * Open MSP, optionally run `beforeEnter` at the last instant MSP still
 * answers, hand the FC over to 4-way passthrough, detach MSP, and wait for
 * `PASSTHROUGH_SETTLE_MS`. Returns the motor-output count reported by the FC.
 */
async function enterEsc4WaySettled(
  transport: SerialTransport,
  beforeEnter?: (msp: MspClient) => Promise<void>,
  options?: { readonly msp?: MspClientOptions; readonly settleMs?: number },
): Promise<number> {
  const msp: MspClient = new MspClientImpl(transport, options?.msp ?? { timeoutMs: 2000 });
  await msp.open();
  let escCount: number;
  try {
    if (beforeEnter !== undefined) await beforeEnter(msp);
    escCount = await enterEsc4Way(msp);
  } finally {
    msp.detach();
  }
  const settleMs = options?.settleMs ?? PASSTHROUGH_SETTLE_MS;
  if (settleMs > 0) {
    await sleep(settleMs);
  }
  return escCount;
}

/**
 * Where a write to an ESC records itself: a `firmware`-facet journal entry on
 * the device it wrote, cause `write` (or `restore` when the bytes came out of
 * a backup). Optional because the journal lives in the registry and not every
 * caller holds one — a missing journal changes NOTHING about the write's
 * safety envelope, only whether the history knows about it.
 */
export interface EscWriteJournal {
  readonly registry: Registry;
  readonly cause?: 'write' | 'restore';
  readonly note?: string;
  /**
   * Verified artifact SHA-256 (e.g. from a manifest or library `.hex` entry).
   * Recorded as the firmware-image fingerprint when supplied so library pins
   * match the flashed build even when the wire image is decoded binary bytes.
   */
  readonly artifactSha256?: string;
}

/** Append the record of a completed ESC write. Never touches the hardware. */
async function journalEscWrite(
  journal: EscWriteJournal | undefined,
  input: {
    readonly aircraftId: string;
    readonly escIndex: number;
    readonly image: Uint8Array;
    readonly version?: string;
  },
): Promise<void> {
  if (journal === undefined) return;
  await journal.registry.appendJournal(input.aircraftId, {
    device: `esc-${input.escIndex}`,
    facet: 'firmware',
    cause: journal.cause ?? 'write',
    provenance:
      'heliup wrote this image over the 4-way interface and read it back byte for byte',
    fingerprint: firmwareImageFingerprint({
      sha256: journal.artifactSha256 ?? (await sha256Hex(input.image)),
      bytes: input.image.length,
    }),
    content:
      journal.artifactSha256 !== undefined
        ? { kind: 'artifact', sha256: journal.artifactSha256 }
        : { kind: 'none' },
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(journal.note !== undefined ? { note: journal.note } : {}),
  });
}

export interface EscScanOutcome {
  readonly result: EscScanResult;
  /** The AM32 version recorded against the aircraft, if any ESC answered. */
  readonly recordedVersion?: string;
  /** True when the ESCs do not all run the same firmware. */
  readonly mixed: boolean;
  /**
   * The scan as the view models want it, settings pages already fingerprinted.
   *
   * Here rather than left to each host because the hash is asynchronous and the
   * surfaces that consume readings are not — so a host doing it itself would
   * have to find an await between the scan and the repaint, and the one that
   * forgot would silently show an ESC with no fingerprint while its neighbour
   * had one. Same reason `escReadingsFrom` exists at all: one mapping, not one
   * per call site.
   */
  readonly readings: readonly EscReading[];
}

/**
 * Scan the ESCs behind a connected FC and record what was found against the
 * aircraft. Returns the raw result too — the unreadable entries are as
 * interesting as the readable ones while the AM32 layout is unconfirmed.
 */
export async function scanAircraftEscs(options: {
  transport: SerialTransport;
  registry: Registry;
  aircraftId: string;
  includeSettingsPage?: boolean;
  onLog?: (message: string) => void;
}): Promise<EscScanOutcome> {
  const { transport, registry, aircraftId } = options;
  const result = await scanEscs(transport, {
    msp: { timeoutMs: 2000 },
    // A real ESC bootloader is slower to answer than a mock one.
    fourWay: { timeoutMs: 5000 },
    ...(options.includeSettingsPage !== undefined
      ? { includeSettingsPage: options.includeSettingsPage }
      : {}),
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  });
  const summary = summariseEscVersions(result);
  // Always record every readable ESC individually as `esc-N` so mixed versions
  // never vanish silently; `Registry.recordAircraftDetection` reconciles the
  // collective `esc` slot (setting it only when all known ESCs agree, and
  // clearing any stale collective entry when they disagree).
  const perEsc: DetectionInput[] = result.escs.flatMap((esc) =>
    esc.info !== undefined
      ? [
          {
            device: `esc-${esc.index}` as const,
            version: esc.info.version,
            source: 'msp' as const,
            ...(esc.info.name !== undefined && esc.info.name.trim() !== ''
              ? { firmwareName: esc.info.name.trim() }
              : {}),
          },
        ]
      : [],
  );
  if (perEsc.length > 0) {
    await registry.recordAircraftDetection(aircraftId, perEsc);
  }
  return {
    result,
    ...(!summary.mixed && summary.version !== undefined ? { recordedVersion: summary.version } : {}),
    mixed: summary.mixed,
    readings: await escReadingsWithFingerprints(result, options.onLog),
  };
}

/** The firmware name every readable ESC reports, or undefined if they differ or none does. */
export function sharedEscName(result: EscScanResult): string | undefined {
  const names = new Set(
    result.escs.flatMap((esc) => (esc.info !== undefined ? [esc.info.name?.trim() ?? ''] : [])),
  );
  const [only] = [...names];
  return names.size === 1 && only !== undefined && only !== '' ? only : undefined;
}

/** One line per ESC for the activity log and the on-screen list. */
export function describeEsc(entry: EscScanResult['escs'][number]): string {
  if (entry.info === undefined) {
    return `ESC ${entry.index}: not readable — ${entry.error ?? 'no answer'}`;
  }
  const { info } = entry;
  const marker = info.bootloaderMarker ? '' : ' — no AM32 boot byte, so this may not be AM32';
  const name = info.name ?? `unnamed (signature 0x${info.signature.toString(16)})`;
  const mcu = info.mcu !== undefined ? ` on ${info.mcu}` : '';
  return (
    `ESC ${entry.index}: ${name} ${info.version}${mcu} ` +
    `(settings layout ${info.eepromLayout}, bootloader ${info.bootloaderRevision})${marker}`
  );
}

/**
 * Turning raw setting bytes into what they actually mean.
 *
 * Every conversion below is taken from the AM32 FIRMWARE — `Inc/eeprom.h`
 * for the offsets and `Src/main.c` for the arithmetic — not from the
 * configurator's UI, which is one layer removed. Each is cited at its field.
 * They were then checked against a real pair of ESCs whose values the
 * configurator was displaying at the same time.
 *
 * That double check is the point: heliup's first attempt showed raw bytes
 * under invented unit labels ("motor KV (x40)", "cutoff threshold
 * (0.1V/cell)") and every one of those guesses was wrong. A field with no
 * entry here is shown as a bare number, which is honest; inventing a unit is
 * not.
 */

export { am32TimingAdvanceDegrees, formatAm32Setting };

/** The highlighted settings of one ESC, as label/value pairs for display. */
export function escSettingLines(
  entry: EscScanResult['escs'][number],
  schema?: Am32EepromSchema,
): string[] {
  const settings = entry.info?.settings;
  if (settings === undefined) return [];
  return am32HighlightFields(schema)
    .filter((field) => settings[field.name] !== undefined)
    .map((field) => {
      const { label, value } = formatAm32Setting(field.name, settings[field.name] as number, schema);
      return `${label}: ${value}`;
    });
}

/**
 * The AM32 release asset this ESC's own name resolves to.
 *
 * Unlike the FC's artifact — looked up from a board table — this one is derived
 * from the device that would be flashed, so it is worth showing.
 */
export function am32ArtifactDetail(
  name: string,
  version: string,
  onLog?: (message: string) => void,
): DeviceDetail | undefined {
  try {
    return {
      label: 'Firmware file',
      value: am32ArtifactFor({ name, version }).fileName,
      mono: true,
    };
  } catch (error) {
    // An unrecognised name is not worth a scary message here; the scan
    // already reported what it read.
    onLog?.(
      `no AM32 artifact mapping for ${name} ${version}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * A scan turned into the readings every surface reads — ONE FACT, ONE PLACE.
 *
 * The device card and the all-fields page are two views of these, so the
 * mapping cannot live at one call site: the moment it does, a field decoded for
 * the card is a field the everything-page has never heard of, which is exactly
 * the failure that page exists to catch.
 */
export function escReadingsFrom(
  result: EscScanResult,
  onLog?: (message: string) => void,
): EscReading[] {
  return escReadingRows(result, onLog);
}

/**
 * The same readings, with each ESC's settings page fingerprinted.
 *
 * A SEPARATE, ASYNCHRONOUS function rather than a change to
 * {@link escReadingsFrom}, because hashing is async and that one is called from
 * synchronous host code. Nothing extra is read: `Am32Info.raw` already carries
 * the settings page verbatim — it is what a backup keeps and what `flashAm32`
 * compares before and after a write to report `settingsIntact`.
 *
 * What the hash buys is that the comparison stops being confined to one
 * operation. "Motor direction did not change during that flash" was a fact the
 * flash checked about its own work and then discarded; a fingerprint is a value
 * an operator can hold against a reading taken next week, by something that is
 * not the flash.
 *
 * The page's ADDRESS is not passed: it comes from the ESC's device signature
 * (`AM32_MCU_VARIANTS`) and `Am32Info` does not carry it, so the fingerprint's
 * `covers` names the size and not the offset. Narrower, and true.
 */
export async function escReadingsWithFingerprints(
  result: EscScanResult,
  onLog?: (message: string) => void,
): Promise<EscReading[]> {
  const rows = escReadingRows(result, onLog);
  return Promise.all(
    rows.map(async (reading, index) => {
      const page = result.escs[index]?.info?.raw;
      if (page === undefined) return reading;
      return { ...reading, settingsFingerprint: await fingerprintEscSettings(page) };
    }),
  );
}

function escReadingRows(
  result: EscScanResult,
  onLog?: (message: string) => void,
): EscReading[] {
  return result.escs.map((esc) => ({
    index: esc.index,
    ...(esc.info !== undefined ? { info: esc.info } : {}),
    ...(esc.error !== undefined ? { error: esc.error } : {}),
    details: [
      ...(esc.info?.name !== undefined
        ? [am32ArtifactDetail(esc.info.name, esc.info.version, onLog)]
        : []),
      // Every AM32 setting, marked `diagnostic` so it lands on the all-fields
      // page and not on the ESC card. Twenty rows of timing, PWM and beeper
      // volume inline made the card 700px of dump nobody skims — and a static
      // "motor direction: normal" tells an operator nothing anyway. What
      // matters about a setting is that it CHANGED, which is what a flash's
      // `settingsIntact` check reports.
      ...escSettingLines(esc).map((line) => {
        const [label, ...rest] = line.split(': ');
        return { label: label ?? line, value: rest.join(': '), diagnostic: true };
      }),
    ].filter((detail): detail is DeviceDetail => detail !== undefined),
  }));
}

export interface EscFirmwareRead {
  readonly index: number;
  readonly bytes: Uint8Array;
  readonly startAddress: number;
  readonly sha256: string;
}

/**
 * Read each ESC's application region back out and fingerprint it.
 *
 * Writes nothing, and exercises exactly the addressing a post-flash
 * `verifyAm32` depends on — so the read half of verification can be proven on
 * real hardware without ever erasing anything. The hash is also a stable
 * identity for what an ESC is actually running: diff it against an official
 * AM32 build to find out whether a vendor shipped a modified one.
 */
export async function readEscFirmware(options: {
  transport: SerialTransport;
  escCount?: number;
  /**
   * Read only this ESC. Omit to read every one.
   *
   * Not a convenience. A whole-image read is 27 KB over a link the FC
   * bit-bangs, and sweeping both ESCs when the operator asked about one
   * doubles the time and the exposure to an intermittent D_GENERAL_ERROR —
   * observed on the bench, where the two-ESC sweep failed twice and the
   * single-ESC work either side of it did not.
   */
  escIndex?: number;
  onLog?: (message: string) => void;
}): Promise<EscFirmwareRead[]> {
  const log = options.onLog ?? ((): void => undefined);
  const detected = await enterEsc4WaySettled(options.transport);
  const escCount = options.escCount ?? detected;

  const client = new FourWayClient(options.transport, { timeoutMs: 5000 });
  client.attach();
  const reads: EscFirmwareRead[] = [];
  try {
    const wanted =
      options.escIndex !== undefined
        ? [options.escIndex].filter((index) => index < escCount)
        : Array.from({ length: escCount }, (_, index) => index);
    for (const index of wanted) {
      try {
        let logged = 0;
        const { bytes, startAddress } = await readAm32Firmware(client, index, {
          onProgress: ({ bytesRead, totalBytes }: { bytesRead: number; totalBytes: number }) => {
            if (bytesRead - logged >= 8192 || bytesRead === totalBytes) {
              logged = bytesRead;
              log(`ESC ${index}: read ${bytesRead}/${totalBytes} bytes`);
            }
          },
        });
        const digest = await sha256Hex(bytes);
        reads.push({ index, bytes, startAddress, sha256: digest });
        log(
          `ESC ${index}: ${bytes.length} bytes from 0x${startAddress.toString(16)} — sha256 ${digest}`,
        );
      } catch (error) {
        log(`ESC ${index}: firmware read failed — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await client.exit().catch(() => undefined);
    client.detach();
  }
  return reads;
}

export interface EscUpdateOutcome {
  readonly escIndex: number;
  readonly backupId: string;
  readonly verified: boolean;
  readonly settingsIntact: boolean;
  /** False means the image is written but the ESC needs a power cycle to run it. */
  readonly reset: boolean;
  /** Present when settings went with the image; see `updateEscFirmware`. */
  readonly settingsEdits?: Am32SettingsEditOutcome;
}

/**
 * An already-open 4-way passthrough session whose lifecycle (entering,
 * exiting, detaching, and retaking MSP) is owned by the caller.
 */
export interface EscPassthroughSession {
  readonly client: FourWayClient;
  readonly battery?: BatteryState;
}

/** How hard to try for the pack reading before an ESC write is refused. */
const PACK_SAMPLE_ATTEMPTS = 3;
const PACK_SAMPLE_RETRY_MS = 600;

/**
 * Enter 4-way passthrough, reading the pack on the way through.
 *
 * THE READING IS TAKEN HERE, on the MSP client this function already holds,
 * microseconds before `MSP_SET_PASSTHROUGH` makes the FC stop answering. That
 * is the last moment MSP works, which is the exact property that made every
 * previous design cache one — and caching it is what kept going wrong.
 *
 * Twice now. First a re-detect cleared the cache seconds after a scan filled
 * it, so a real S2 Ultra refused every write with "no battery reading was
 * taken" ten seconds after one was. Then only the ESC scan ever wrote to the
 * cache, so an aircraft showing "12.17 V · 3S · 4.06 V/cell" on screen was
 * refused for having no reading at all. Both are cache-invalidation bugs, and
 * both existed because the gate depended on somebody having taken a reading
 * EARLIER rather than on the fact it actually needs: is there a charged pack
 * on this helicopter, now.
 *
 * So the reading and the hand-over are ONE operation, and no caller can supply
 * the first or skip the second. Callers that need to perform a pre-flash read
 * and the flash itself in one 4-way session (such as `EscDeviceAdapter`) call
 * this once during `backup()` and hand the resulting {@link EscPassthroughSession}
 * to `updateAircraftEsc` / `restoreAircraftEsc` so the FC never exits and
 * re-enters passthrough.
 */
export async function enterPassthroughSamplingPack(
  transport: SerialTransport,
  log: (message: string) => void,
  options?: { readonly msp?: MspClientOptions; readonly settleMs?: number },
): Promise<BatteryState | undefined> {
  let battery: BatteryState | undefined;
  await enterEsc4WaySettled(
    transport,
    async (msp) => {
      // Straight after another ESC's 4-way session the FC can still be settling
      // and miss a request. Nothing has been handed over or written yet, so ask
      // again before refusing: a second ESC left behind is a mixed pair.
      for (let attempt = 0; attempt < PACK_SAMPLE_ATTEMPTS && battery === undefined; attempt++) {
        if (attempt > 0) await sleep(PACK_SAMPLE_RETRY_MS);
        battery = await probeBatteryState(msp, { onLog: log });
      }
      if (battery !== undefined) {
        // Cell count only. The VOLTAGE and the verdict are one line, in
        // `updateEscFirmware`, where the gate that acts on them lives — stated
        // here too, every flash printed the pack twice a line apart. That the
        // reading is taken at the last moment MSP answers is a property of
        // WHERE this call sits, not news each time it runs.
        log(`pack sampled: ${battery.cellCount}S`);
      } else {
        log('the FC did not answer with a pack reading before passthrough');
      }
    },
    options,
  );
  return battery;
}

/**
 * Update ONE ESC, with the whole safety envelope in front of it.
 *
 * The sequencing lives in core (`updateEscFirmware`); this supplies the three
 * things it refuses to proceed without — somewhere to put the backup, a human
 * to agree to the plan, and a live pack reading — and holds the passthrough
 * hand-over. When `passthrough` is supplied, the caller already entered 4-way
 * via {@link enterPassthroughSamplingPack} and owns exiting, detaching, and
 * retaking MSP.
 */
export async function updateAircraftEsc(options: {
  transport: SerialTransport;
  /** Pre-opened 4-way session owned by the caller (skips enter/exit here). */
  passthrough?: EscPassthroughSession;
  aircraftId: string;
  escIndex: number;
  image: Uint8Array;
  /** Where the source file says the image belongs; checked against the ESC. */
  imageStartAddress?: number;
  backups: EscBackupStore;
  escName?: string;
  version?: string;
  confirm: (lines: readonly string[]) => Promise<boolean>;
  /** Asked only when the FC cannot measure the pack at all. */
  confirmUnmeasuredPack?: (reason: string) => Promise<boolean>;
  /** Record the completed write in the device's journal. */
  journal?: EscWriteJournal;
  /** Settings that go with this image, applied once it verifies. */
  settingsEdits?: readonly Am32SettingsEdit[];
  settingsEditsReason?: string;
  onLog?: (message: string) => void;
  onProgress?: (written: number, total: number) => void;
}): Promise<EscUpdateOutcome> {
  const log = options.onLog ?? ((): void => undefined);
  const ownsPassthrough = options.passthrough === undefined;
  // Read now, on the live link, rather than trusting one taken earlier — and
  // in the same breath as the hand-over, so neither can happen without the
  // other.
  const battery =
    options.passthrough !== undefined
      ? options.passthrough.battery
      : await enterPassthroughSamplingPack(options.transport, log);

  const client =
    options.passthrough !== undefined
      ? options.passthrough.client
      : new FourWayClient(options.transport, { timeoutMs: 5000 });
  if (ownsPassthrough) client.attach();
  let backupId = '';
  try {
    const result = await updateEscFirmware({
      client,
      escIndex: options.escIndex,
      image: options.image,
      ...(options.imageStartAddress !== undefined
        ? { imageStartAddress: options.imageStartAddress }
        : {}),
      ...(battery !== undefined ? { battery } : {}),
      saveBackup: async (backup) => {
        const takenAt = new Date().toISOString();
        backupId = `esc${backup.escIndex}-${takenAt.replace(/[:.]/g, '-')}`;
        await options.backups.put({
          id: backupId,
          aircraftId: options.aircraftId,
          escIndex: backup.escIndex,
          takenAt,
          startAddress: backup.startAddress,
          signature: backup.signature,
          ...(backup.mcu !== undefined ? { mcu: backup.mcu } : {}),
          ...(options.escName !== undefined ? { escName: options.escName } : {}),
          // THE VERSION OF THE BYTES IN THIS BACKUP, read out of the settings
          // page THIS BACKUP CAPTURED — never `options.version`, which is the
          // version of the image about to REPLACE them.
          //
          // That is what it was, and on the bench (2026-08-07) it labelled a
          // byte-exact copy of 2.20 as "2.19" because 2.19 was being written
          // over it. A backup is chosen BY VERSION when something has gone
          // wrong, so the label naming the firmware that displaced the bytes
          // is the worst direction for it to be wrong in — and back-to-back
          // flashes make every label name its successor.
          //
          // Only a RUNNING application stamps the settings page, so the
          // version there is the version of the application that was in flash
          // when heliup read it — which is exactly the application these bytes
          // are. The label and the bytes now come from the same read.
          ...(am32VersionFromSettings(backup.settings) !== undefined
            ? { version: am32VersionFromSettings(backup.settings)! }
            : {}),
          sha256: await sha256Hex(backup.application),
          application: backup.application,
          settings: backup.settings,
          nameBlock: backup.nameBlock,
        });
        // The id, the size and where it came from, ONCE — `updateEscFirmware`
        // logged the size and address separately, so a flash reported its
        // backup on two consecutive lines.
        log(
          `backup ${backupId} · ${backup.application.length} bytes from ` +
            `0x${backup.startAddress.toString(16)}`,
        );
      },
      confirm: options.confirm,
      ...(options.confirmUnmeasuredPack !== undefined
        ? { confirmUnmeasuredPack: options.confirmUnmeasuredPack }
        : {}),
      ...(options.settingsEdits !== undefined && options.settingsEdits.length > 0
        ? {
            settingsEdits: options.settingsEdits,
            ...(options.settingsEditsReason !== undefined
              ? { settingsEditsReason: options.settingsEditsReason }
              : {}),
          }
        : {}),
      onLog: log,
      ...(options.onProgress !== undefined
        ? {
            onProgress: ({ bytesWritten, totalBytes }: { bytesWritten: number; totalBytes: number }) =>
              options.onProgress?.(bytesWritten, totalBytes),
          }
        : {}),
    });
    // A settings edit that was WRITTEN and VERIFIED changed the page heliup
    // backed up — the device-SOT facet moved, by heliup, on purpose, so it is
    // journalled like any other write to it. The fingerprint is of the page as
    // it now is: the backup's page with only the changed bytes applied.
    const edits = result.settingsEdits;
    if (edits !== undefined && edits.verified && edits.changes.length > 0 && options.journal !== undefined) {
      const page = Uint8Array.from(result.backup.settings);
      for (const change of edits.changes) page[change.offset] = change.to;
      await options.journal.registry.appendJournal(options.aircraftId, {
        device: `esc-${options.escIndex}`,
        facet: 'settings',
        cause: 'write',
        provenance:
          'heliup set ' +
          edits.changes.map((c) => `${c.field} ${c.from} -> ${c.to}`).join(', ') +
          ' with the image it flashed, and verified the page by an independent read',
        fingerprint: await fingerprintEscSettings(page),
        content: { kind: 'none' },
      });
    }
    // The journal is written only once the image is written AND verified — an
    // unverified write is the failure path's story (exit 4, "re-detect before
    // flying"), and an entry claiming a read-back that did not match would be
    // the journal's first lie.
    if (result.verified) {
      await journalEscWrite(options.journal, {
        aircraftId: options.aircraftId,
        escIndex: options.escIndex,
        image: options.image,
        ...(options.version !== undefined ? { version: options.version } : {}),
      });
      if (options.journal !== undefined && options.version !== undefined) {
        const deviceId = `esc-${options.escIndex}` as const;
        const existingName =
          options.journal.registry.getAircraft(options.aircraftId).devices[deviceId]?.firmwareName ??
          options.journal.registry.getAircraft(options.aircraftId).devices.esc?.firmwareName;
        const escName =
          (options.escName?.trim() || undefined) ??
          (existingName?.trim() || undefined);
        await options.journal.registry.recordAircraftDetection(options.aircraftId, [
          {
            device: deviceId,
            version: options.version,
            source: 'msp',
            ...(escName !== undefined ? { firmwareName: escName } : {}),
          },
        ]);
      }
    }
    return {
      escIndex: options.escIndex,
      backupId,
      verified: result.verified,
      settingsIntact: result.settingsIntact,
      reset: result.reset,
      ...(result.settingsEdits !== undefined ? { settingsEdits: result.settingsEdits } : {}),
    };
  } finally {
    if (ownsPassthrough) {
      await client.exit().catch(() => undefined);
      client.detach();
    }
  }
}

export class EscBackupMismatchError extends Error {
  constructor(detail: string) {
    super(`refusing to restore this backup: ${detail}`);
    this.name = 'EscBackupMismatchError';
  }
}

/**
 * Write a stored backup back to the ESC it came from.
 *
 * heliup has taken a byte-exact copy of the application region before every
 * flash since the guarded update landed, and until now there was no way to use
 * one. A backup nothing can restore is a comfort, not a safety net.
 *
 * It runs the ORDINARY update path, deliberately. The backup is just an image:
 * it gets the same battery gate, the same plan shown to a human, the same
 * refusal to start on a flat pack, the same read-back and verify — and a fresh
 * backup of whatever is on the ESC right now is taken first, because an
 * operator restoring the wrong thing must still be able to get back.
 *
 * Two checks belong to restore alone, and both come before anything is erased.
 */
export async function restoreAircraftEsc(options: {
  transport: SerialTransport;
  /** Pre-opened 4-way session owned by the caller (skips enter/exit here). */
  passthrough?: EscPassthroughSession;
  aircraftId: string;
  escIndex: number;
  backup: StoredEscBackup;
  backups: EscBackupStore;
  confirm: (lines: readonly string[]) => Promise<boolean>;
  confirmUnmeasuredPack?: (reason: string) => Promise<boolean>;
  /** Record the completed restore in the device's journal. */
  journal?: EscWriteJournal;
  onLog?: (message: string) => void;
  onProgress?: (written: number, total: number) => void;
}): Promise<EscUpdateOutcome> {
  const log = options.onLog ?? ((): void => undefined);
  const { backup } = options;

  // 1. The bytes must still be the bytes. A backup that has rotted in the
  //    browser's storage and is written anyway is worse than no backup at all
  //    — it turns a recovery into a second, deliberate corruption.
  const digest = await sha256Hex(backup.application);
  if (digest !== backup.sha256) {
    throw new EscBackupMismatchError(
      `it no longer hashes to what was recorded (stored ${backup.sha256.slice(0, 12)}…, ` +
        `now ${digest.slice(0, 12)}…) — the copy in this browser is damaged`,
    );
  }

  // 2. It must be for this ESC. Restoring one taken from a different index is
  //    a decision, not an accident: the two ESCs on a heli are a main and a
  //    tail, and the 32-byte name block inside the image says which.
  if (backup.escIndex !== options.escIndex) {
    throw new EscBackupMismatchError(
      `it was taken from ESC ${backup.escIndex}, and this is ESC ${options.escIndex}`,
    );
  }
  log(
    `restoring ${backup.application.length} bytes taken ${backup.takenAt} ` +
      `(sha256 ${digest.slice(0, 12)}…${backup.version !== undefined ? `, was ${backup.version}` : ''})`,
  );

  return updateAircraftEsc({
    transport: options.transport,
    ...(options.passthrough !== undefined ? { passthrough: options.passthrough } : {}),
    aircraftId: options.aircraftId,
    escIndex: options.escIndex,
    image: backup.application,
    // The backup records where it was read FROM, and updateEscFirmware checks
    // that against where this ESC's application actually starts — so a backup
    // from a different MCU variant is refused rather than written at the wrong
    // offset.
    imageStartAddress: MCU_FLASH_BASE + backup.startAddress,
    backups: options.backups,
    ...(backup.escName !== undefined ? { escName: backup.escName } : {}),
    ...(backup.version !== undefined ? { version: backup.version } : {}),
    // A restore is the same write with a different source of bytes, and its
    // journal entry says so: cause `restore`, naming the backup it came from.
    ...(options.journal !== undefined
      ? {
          journal: {
            registry: options.journal.registry,
            cause: 'restore' as const,
            note: `restored backup ${backup.id}`,
          },
        }
      : {}),
    confirm: options.confirm,
    ...(options.confirmUnmeasuredPack !== undefined
      ? { confirmUnmeasuredPack: options.confirmUnmeasuredPack }
      : {}),
    onLog: log,
    ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
  });
}

export interface EscProbeOutcome {
  readonly escIndex: number;
  readonly pageAddress: number;
  readonly blankPagesFound: number;
  readonly wroteAndVerified: boolean;
  readonly restoredBlank: boolean;
}

/**
 * The smallest possible real-hardware test of the ESC write path.
 *
 * Erases and writes ONE page that currently holds nothing — the official AM32
 * image leaves a gap between its code and the name block — then puts it back.
 * It exercises the link, the bootloader handshake, the implicit page erase,
 * the write and the read-back, and leaves the ESC byte-identical whether it
 * succeeds or fails.
 *
 * No battery gate and no backup, deliberately: there is nothing to lose. It
 * refuses outright if it cannot find a page that holds nothing.
 */
export async function probeAircraftEsc(options: {
  transport: SerialTransport;
  escIndex: number;
  onLog?: (message: string) => void;
}): Promise<EscProbeOutcome> {
  const log = options.onLog ?? ((): void => undefined);
  await enterEsc4WaySettled(options.transport);

  const client = new FourWayClient(options.transport, { timeoutMs: 5000 });
  client.attach();
  try {
    const result = await probeEscWrite({ client, escIndex: options.escIndex, onLog: log });
    return {
      escIndex: options.escIndex,
      pageAddress: result.pageAddress,
      blankPagesFound: result.blankPagesFound,
      wroteAndVerified: result.wroteAndVerified,
      restoredBlank: result.restoredBlank,
    };
  } finally {
    await client.exit().catch(() => undefined);
    client.detach();
  }
}

/**
 * Write a stored SETTINGS PAGE back to the ESC it came from.
 *
 * Deliberately separate from {@link restoreAircraftEsc}, which restores
 * FIRMWARE. These look similar and are not: a firmware restore changes what
 * code runs and is verified byte-for-byte against the image; a settings restore
 * changes **how a motor behaves** — direction, timing, the startup tune, the
 * CAN identity — and a silently wrong motor direction on a heli's tail is a
 * crash, not a cosmetic bug.
 *
 * It is also the smaller, safer operation, and worth having on its own for
 * exactly that reason. A flash never writes the settings page (`flashAm32`
 * reads it before and after and reports `settingsIntact`), so an ESC whose
 * settings were disturbed by something else does not need a reflash to fix —
 * it needs these 1024 bytes put back.
 *
 * ## The whole page, always
 *
 * `restoreAm32Settings` refuses anything that is not exactly one page, and that
 * refusal is the point rather than a nicety. AM32's `save_flash_nolib` erases
 * when a write lands on a page-aligned address, and `eepromOffset` IS page
 * aligned — so writing back only the settings BLOCK erases 1024 bytes and
 * rewrites 192 of them, leaving the rest 0xFF. Every byte anything parses would
 * still read correct afterwards; the damage is entirely in the part nobody
 * checks. Upstream Rotorflight has that bug today with a 48-byte write
 * (`docs/upstream-proposals.md`), which is how thoroughly invisible it is.
 *
 * No battery gate here, and that is a judgement rather than an oversight: this
 * writes ONE page and takes well under a second, where a firmware flash writes
 * 27 pages over about fifty. A pack that dies mid-write would have to do it
 * inside that window, and the recovery — write the page again — is the same
 * operation. The firmware path's gate stays because a half-written APPLICATION
 * is what needs a soldering station.
 */
export async function restoreAircraftEscSettings(options: {
  transport: SerialTransport;
  /** Pre-opened 4-way session owned by the caller (skips enter/exit here). */
  passthrough?: EscPassthroughSession;
  escIndex: number;
  /** The page as stored by the backup that is being restored. */
  page: Uint8Array;
  confirm: (lines: readonly string[]) => Promise<boolean>;
  /** Record the completed restore in the device's settings-facet journal. */
  journal?: { readonly registry: Registry; readonly aircraftId: string; readonly note?: string };
  onLog?: (message: string) => void;
}): Promise<{ escIndex: number; bytesWritten: number; verified: boolean }> {
  const log = options.onLog ?? ((): void => undefined);
  const ownsPassthrough = options.passthrough === undefined;
  if (ownsPassthrough) {
    await enterEsc4WaySettled(options.transport);
  }

  const client =
    options.passthrough !== undefined
      ? options.passthrough.client
      : new FourWayClient(options.transport, { timeoutMs: 5000 });
  if (ownsPassthrough) client.attach();
  try {
    const device = parseAm32DeviceInfo(await client.initFlash(options.escIndex, 4));
    const variant = device?.variant;
    if (device === undefined || variant === undefined) {
      throw new Error(
        `unknown AM32 device signature 0x${(device?.signature ?? 0).toString(16)} — ` +
          'refusing to write settings without a known flash map',
      );
    }
    // Every refusal lands BEFORE the first write, because the first write is
    // the erase. `checkAm32SettingsPage` is the same check `restoreAm32Settings`
    // makes, asked early so the operator sees it in the confirmation rather
    // than as a thrown error half a second later.
    const problem = checkAm32SettingsPage(options.page, variant);
    if (problem !== undefined) {
      throw new Error(`refusing to restore these settings: ${problem}`);
    }

    const before = await readAm32SettingsPage(client, variant, 4);
    const identical = before.every((byte, i) => byte === options.page[i]);
    if (identical) {
      log('the ESC already holds exactly these settings — nothing to write');
      return { escIndex: options.escIndex, bytesWritten: 0, verified: true };
    }

    const ok = await options.confirm([
      `ESC ${options.escIndex} · ${variant.name}`,
      `Write ${options.page.length} bytes at 0x${variant.eepromOffset.toString(16)} — the whole settings page.`,
      'This changes how the MOTOR BEHAVES: direction, timing, startup tune, CAN identity.',
      'The firmware is not touched.',
      `${before.filter((b, i) => b !== options.page[i]).length} byte(s) differ from what is on the ESC now.`,
    ]);
    if (!ok) throw new Error('cancelled — nothing was written');

    const result = await restoreAm32Settings({
      client,
      device,
      variant,
      page: options.page,
      onLog: log,
    });
    log(
      `settings restored: ${result.bytesWritten} bytes, ` +
        `${result.verified ? 'read back and verified' : 'VERIFY FAILED'}`,
    );
    if (result.verified && options.journal !== undefined) {
      await options.journal.registry.appendJournal(options.journal.aircraftId, {
        device: `esc-${options.escIndex}`,
        facet: 'settings',
        cause: 'restore',
        provenance: 'heliup wrote this settings page back over the 4-way interface and verified it',
        fingerprint: await fingerprintEscSettings(options.page),
        content: { kind: 'none' },
        ...(options.journal.note !== undefined ? { note: options.journal.note } : {}),
      });
    }
    return {
      escIndex: options.escIndex,
      bytesWritten: result.bytesWritten,
      verified: result.verified,
    };
  } finally {
    if (ownsPassthrough) {
      await client.exit().catch(() => undefined);
      client.detach();
    }
  }
}

export interface ResolvePinnedEscImageInput {
  readonly action: PlanAction;
  readonly aircraft: Aircraft;
  readonly manifest?: ResolvedManifest;
  readonly locateArtifact: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
  readonly onLog?: (message: string) => void;
}

export type ResolvePinnedEscImageResult =
  | { readonly ok: true; readonly image: EscJobImage }
  | { readonly ok: false; readonly reason: string; readonly escName?: string };

/**
 * Resolve, fetch, SHA-256 verify, and Intel-HEX flatten the pinned AM32
 * firmware image for a planned ESC action. Shared across hosts so UI shells
 * do not duplicate baseline lookup, artifact verification, and HEX parsing.
 */
export async function resolvePinnedEscImage(
  input: ResolvePinnedEscImageInput,
): Promise<ResolvePinnedEscImageResult> {
  const { action, aircraft, manifest, locateArtifact } = input;
  const log = input.onLog ?? ((): void => undefined);
  const escIndex = action.escIndex ?? 0;
  const perEscKey = `esc-${escIndex}` as const;
  const escName =
    aircraft.devices[perEscKey]?.firmwareName ?? aircraft.devices.esc?.firmwareName;
  const templateId = aircraft.appliedTemplate?.templateId;
  const baseline =
    (templateId !== undefined ? manifest?.tryBaseline(templateId) : undefined) ??
    manifest?.latest('latest') ??
    manifest?.latest('stable') ??
    manifest?.baselines[0];
  const resolvedArtifact =
    action.artifact ??
    (escName !== undefined ? baseline?.artifactFor('am32', escName) : undefined);
  if (resolvedArtifact === undefined) {
    return {
      ok: false,
      reason:
        escName === undefined
          ? 'Scan your ESCs with a flight battery connected before updating them.'
          : `No AM32 firmware is pinned in this release for ${escName}.`,
      ...(escName !== undefined ? { escName } : {}),
    };
  }
  log(`fetching ESC firmware ${action.target ?? ''}…`);
  const bytes = await fetchVerifiedArtifact(
    resolvedArtifact,
    locateArtifact,
    input.fetchImpl ?? fetch,
  );
  const flat = decodeFirmwareImage(bytes);
  return {
    ok: true,
    image: {
      escIndex,
      image: flat.image,
      startAddress: flat.startAddress,
      ...(action.target !== undefined ? { version: action.target } : {}),
    },
  };
}
