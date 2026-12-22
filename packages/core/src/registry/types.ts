// SPDX-License-Identifier: GPL-3.0-only

import { deviceComponentOf, escIndexOf, isDeviceId } from '../devices.js';
import type { ComponentId, DeviceId } from '../devices.js';
import type { Fingerprint } from '../fingerprint/index.js';
import type { JournalDoc } from '../journal/types.js';
import type { LibraryDoc } from '../library/types.js';

/**
 * How heliup came by a reading. `remembered` exists for exactly one case: the
 * wire-format shim seeding a per-device record from the old component-keyed
 * shape, where the single stored `am32` number stood for however many ESCs were
 * fitted — the copy is a memory about the aircraft, not a read of the device it
 * now sits on.
 */
export type DetectionSource = 'msp' | 'sd' | 'dfu' | 'manual' | 'mock' | 'remembered';

/** One device's detected reading — THE REGISTRY STORES DEVICES, not components. */
export interface DetectedDevice {
  readonly version: string;
  readonly source: DetectionSource;
  readonly detectedAt: string;
  /**
   * The name the device's FIRMWARE calls itself, where it reports one — an AM32
   * ESC's name block (`GOOSKY_3S_F421`, or a factory build's `GSK_3S_F421`).
   * It is the key an AM32 artifact is published under, so it is what tells a
   * build upstream publishes from a vendor's own build that nobody does.
   */
  readonly firmwareName?: string;
}

/** Per-device records, keyed by the one device-id vocabulary. */
export type DetectedDevices = Partial<Record<DeviceId, DetectedDevice>>;

/**
 * The component-keyed view of a device map — what `evaluateBaseline`, a
 * snapshot's `versions` and `baselineDescribing` consume. The COMPONENT AXIS
 * SURVIVES (a device HAS a component; that mapping is real); what died is the
 * component being the storage key.
 *
 * Deterministic when two devices share a component: entries are read in a
 * canonical order (collective `esc` first, then `esc-0`, `esc-1`, …) and the
 * first reading wins — which reproduces the old one-slot behaviour for every
 * document the shim adopts, since those can only ever hold one ESC record.
 */
export function componentVersionsOf(
  devices: DetectedDevices,
): Partial<Record<ComponentId, string>> {
  const ids = (Object.keys(devices) as DeviceId[]).filter(isDeviceId).sort((a, b) => {
    const ai = escIndexOf(a);
    const bi = escIndexOf(b);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (a === 'esc' && bi !== undefined) return -1;
    if (b === 'esc' && ai !== undefined) return 1;
    return 0;
  });
  const versions: Partial<Record<ComponentId, string>> = {};
  for (const id of ids) {
    const component = deviceComponentOf(id);
    const reading = devices[id];
    if (reading !== undefined && versions[component] === undefined) {
      versions[component] = reading.version;
    }
  }
  return versions;
}

/**
 * Where a snapshot's dump came from. Absent means 'capture': every snapshot
 * heliup took before imports existed was read off the aircraft itself.
 */
export type SnapshotOrigin =
  /** heliup read it off this flight controller over the CLI. */
  | 'capture'
  /** The operator supplied the file (Configurator backup, another tool, …). */
  | 'import';

export interface SettingsSnapshot {
  readonly id: string;
  readonly takenAt: string;
  /** Baseline that describes the versions this snapshot recorded. */
  readonly baselineId?: string;
  /** Component versions running at snapshot time; rollback targets these. */
  readonly versions: Readonly<Partial<Record<ComponentId, string>>>;
  /** Raw `diff all` CLI dump. */
  readonly settingsDump?: string;
  /**
   * The dump's fingerprint — THE IDENTITY THIS SNAPSHOT ACTUALLY HAS.
   *
   * `versions` names what was RUNNING, which is a fact about firmware; a
   * configuration has no version at all, and two boards on identical firmware
   * can be set up entirely differently. Without this, the only way to ask
   * "is the aircraft still configured the way this snapshot recorded" is to
   * diff nine kilobytes of text by eye.
   *
   * Written by `Registry.addSnapshot` for every snapshot carrying a dump, so no
   * capture path can forget it — there are three (capture, pre-flash, import)
   * and asking each to remember is the discipline-not-enforcement pattern this
   * codebase keeps paying for. Absent on snapshots taken before fingerprints
   * existed, and on any snapshot with no dump; `fingerprintSettingsDump` will
   * compute one from `settingsDump` on demand.
   */
  readonly configFingerprint?: Fingerprint;
  readonly note?: string;
  /** How the dump reached heliup; treat a missing value as 'capture'. */
  readonly origin?: SnapshotOrigin;
  /**
   * Imports only: true when the file's `mcu_id` matched this aircraft. False
   * means the operator overrode a mismatch or the file carried no identity —
   * restoring it can put another helicopter's geometry on this one.
   */
  readonly identityVerified?: boolean;
}

/**
 * Firmware heliup wrote that did NOT come from the manifest — an operator's
 * own build of Rotorflight, flashed from a local `.hex`.
 *
 * This exists because a locally built firmware LIES about its version, without
 * meaning to: it reports whatever its source tree says, so a fork of 4.6.0
 * announces itself over MSP as "4.6.0" and is indistinguishable, by version
 * alone, from the official release of that number. Left unrecorded, three
 * things then go quietly wrong:
 *
 *   - the device tree calls the aircraft up to date, when heliup has no idea
 *     what is on it;
 *   - `baselineDescribing` maps 4.6.0 to the baseline that installs it, so the next
 *     snapshot claims to be a stock 4.6.0 — and a ROLLBACK to that snapshot
 *     resolves the OFFICIAL image and silently overwrites the build the
 *     operator was testing;
 *   - nothing in the log ever says which of their builds is on the aircraft.
 *
 * The git revision is the honest discriminator: `MSP_BUILD_INFO` reports the
 * revision the firmware was built from, so a local build and the official
 * release of the same version number differ there even when they agree on
 * everything else.
 *
 * Cleared by flashing a manifest artifact — see `Registry.recordLocalBuild`.
 */
export interface LocalBuildRecord {
  readonly flashedAt: string;
  /** The file the operator picked, for a log line they can recognise. */
  readonly fileName: string;
  /** SHA-256 of the parsed image, so two builds can be told apart. */
  readonly sha256: string;
  readonly sizeBytes: number;
  /** What the FC reported for itself once it came back up. */
  readonly reportedVersion?: string;
  /** `MSP_BUILD_INFO`'s revision — the one field a version cannot fake. */
  readonly gitRevision?: string;
}

/**
 * ONE DEVICE THE OPERATOR HAS DECIDED FOR THEMSELVES — a per-DEVICE pin.
 *
 * ## The lifecycle it exists for
 *
 * *"load, upgrade all to latest stable; fly; and we'd pin when we had issues
 * (e.g. pin tail if the new firmware has issue)"*. A baseline is the fleet-wide
 * intention; this is the exception discovered in the air. The tail ESC misbehaves
 * on 2.20, so it stays on 2.19 — and heliup stops proposing to move it, on every
 * surface, until the operator says otherwise.
 *
 * ## It is a SOURCE-OF-TRUTH move, and the codebase already has the precedent
 *
 * `LocalBuildRecord` moves firmware from UPSTREAM source of truth to DEVICE
 * source of truth by accident of what was flashed; a pin is the same move made
 * DELIBERATELY. Once pinned, the version on that device is not something heliup
 * resolves from a manifest — it is the operator's data, exactly like a `diff
 * all` or an ESC settings page. The corollary from `CLAUDE.md` follows and is
 * why a pinned device reads `ok`: something whose source of truth is the device
 * can never be "out of date", because there is nothing upstream to be behind.
 *
 * ## Per DEVICE, never per component
 *
 * A helicopter has two ESCs and ONE `am32` component, so a component-keyed pin
 * would hold BOTH motors — the opposite of "pin the tail". The key is the
 * device id (`fc`, `esc-0`, `esc-1`, `rx`) — the ONE vocabulary the tree, the
 * rail row and the plan step already share, so no translation exists any more;
 * a test pins the id set against `buildDeviceTree`'s own ids.
 *
 * ## It records the version it was taken AT, because an ESC has weak identity
 *
 * There is no serial number on an AM32 ESC, so a device that comes back reading
 * something else may be the same one flashed by another tool or a REPLACEMENT —
 * and heliup cannot tell which. So a pin applies only while the device still
 * reads {@link version}: the moment it does not, the pin STOPS APPLYING, the row
 * says so with both numbers, and the operator releases it or pins the new
 * reading. Silently keeping a decision over hardware that may be new is the same
 * class of error as a snapshot that disagrees with itself.
 */
export interface DevicePin {
  /** The version the operator decided this device stays on. */
  readonly version: string;
  readonly pinnedAt: string;
  /** Why, in the operator's own words. Never invented by heliup. */
  readonly note?: string;
}

/** Per-device pins, keyed by the device tree's id for the device. */
export type DevicePins = Readonly<Record<string, DevicePin>>;

/**
 * WHAT SHOULD BE ON A DEVICE — one field, exactly one of three states, and the
 * merge of the two pinning systems that used to overlap
 * (`pinnedBaselineId` per machine AND `DevicePin` per device).
 *
 * - **`pinned`** ({@link PinnedIntent}) — the operator set a durable
 *   per-device version target override. It stays active regardless of what
 *   version is currently detected (even across template updates or device
 *   swaps) until explicitly released, at which point any `displaced` desire is
 *   restored.
 * - **`desired`** ({@link DesiredIntent}) — a concrete version, MATERIALISED at
 *   the moment a template is applied. A desire is a COPY, never a live
 *   reference to the template: no later manifest change can silently retarget
 *   a device, which is the `artifactFor`-has-no-version-dimension lesson and
 *   the pinned-to-an-old-baseline downgrade trap closed at the model level.
 * - **none** — the entry is ABSENT. Nobody has said anything; heliup judges
 *   nothing and plans nothing for this device.
 */
export interface DesiredIntent {
  readonly kind: 'desired';
  /** The concrete version, copied out of the template when it was applied. */
  readonly version: string;
  /**
   * HISTORY: which template stamped this desire, and when. Display only —
   * nothing may resolve a version through this id, because the desire is the
   * copy and the template may have moved on. Artifact resolution at plan time
   * may use it as a HINT, guarded by the installs-the-named-version check.
   */
  readonly templateId: string;
  readonly appliedAt: string;
}

/**
 * A {@link DevicePin}, as the one intent state it always was.
 *
 * `displaced` is what makes releasing a pin symmetric: pinning a device whose
 * slot held a desired intent remembers that desire, and releasing the pin puts
 * it back — so "release" returns the device to its template's intention, which
 * is exactly what deleting a `DevicePin` did when the baseline was a standing
 * per-machine state.
 */
export interface PinnedIntent extends DevicePin {
  readonly kind: 'pinned';
  /** The desired intent this pin displaced; restored when the pin is released. */
  readonly displaced?: DesiredIntent;
}

/**
 * A pin to an EXACT ARTIFACT by its sha256 — a local or patched build the
 * operator imported into the library. The version is DISPLAY CONTEXT, not the
 * identity: two builds reporting "4.6.0" are different artifacts if their
 * hashes differ, and the hash is what this intent resolves.
 *
 * The planner ALWAYS emits a flash for a library intent, because heliup can
 * read a version off the FC but can never read the installed sha256 — so it
 * can never confirm the right bytes are in place.
 */
export interface LibraryIntent {
  readonly kind: 'library';
  /** sha256 of the library entry — THE artifact identity. */
  readonly sha256: string;
  /** Version from the library entry (filename-derived, stated not measured). Display only. */
  readonly version: string;
  /** Human label from the library entry. Display only. */
  readonly label: string;
  readonly pinnedAt: string;
  /** Why, in the operator's own words. Never invented by heliup. */
  readonly note?: string;
  /** The desired intent this pin displaced; restored when released. */
  readonly displaced?: DesiredIntent;
}

export type DeviceIntent = PinnedIntent | DesiredIntent | LibraryIntent;

/** Per-device intents, keyed by the one device-id vocabulary. */
export type DeviceIntents = Partial<Record<DeviceId, DeviceIntent>>;

/**
 * The record of the last template application — HISTORY, for display only.
 *
 * The per-device intents are what every row, verdict and plan reads; this is
 * what the "Apply template…" control shows so an operator can see what was
 * applied and when. Nothing may derive a version from it: deriving from the
 * template id is the two-baselines-in-one-row bug's whole mechanism, and with
 * every reader on the per-device copies that class of bug has no encoding.
 */
export interface TemplateApplication {
  readonly templateId: string;
  readonly appliedAt: string;
}

/**
 * The intent that GOVERNS a device id — exact entry first, and an `esc-N` id
 * falls back to the collective `esc` slot.
 *
 * Templates materialise onto device CLASS slots (`fc`, `esc`, `rx`, …) because
 * a template speaks about classes, and a scan may discover `esc-0`/`esc-1`
 * after the template was applied. A per-device PIN is always stored under the
 * exact id, so the fallback can only ever supply a desired intent — a pin on
 * the tail never reaches the main through it.
 */
export function intentFor(
  intents: DeviceIntents | undefined,
  id: DeviceId,
): DeviceIntent | undefined {
  const exact = intents?.[id];
  if (exact !== undefined) return exact;
  return escIndexOf(id) !== undefined ? intents?.['esc'] : undefined;
}

/**
 * The intent to JUDGE and PLAN with.
 *
 * A `pinned` intent is a durable per-device version target override: it stays
 * active regardless of what version is currently detected until the operator
 * explicitly releases it (which restores any `displaced` desire).
 *
 * The optional `_detected` parameter is retained for backwards compatibility
 * with existing callers.
 */
export function appliedIntentOf(
  intent: DeviceIntent | undefined,
  _detected?: string,
): DeviceIntent | undefined {
  return intent;
}

export interface Aircraft {
  readonly id: string;
  name: string;
  /**
   * STM32 96-bit unique id (24 hex chars) read over MSP. It survives
   * reflashes, so it is the durable anchor for aircraft identity.
   */
  stm32Uid?: string;
  /** Manifest hardware target used to pick flash artifacts, e.g. "GOOSKY_S2". */
  hardwareTarget?: string;
  /**
   * `MSP_BOARD_INFO`'s two identity halves, remembered from the last detect.
   *
   * They exist for the one moment the live board cannot supply them: a DFU
   * recovery. A board sitting in its bootloader with no firmware answers no
   * MSP, and `<manufacturerId>-<boardName>` is the key that names its
   * custom-defaults config — without it a unified image cannot be made safe
   * for the board, and the recovery door would have to ask the operator to
   * pick their board from a list.
   */
  boardName?: string;
  manufacturerId?: string;
  /**
   * Set while this FC is running firmware heliup did not resolve from the
   * manifest. Everything that maps a detected version onto a manifest baseline must
   * check this first — see {@link LocalBuildRecord}. A local build OUTRANKS any
   * intent for provenance display, exactly as it outranked the baseline.
   */
  localBuild?: LocalBuildRecord;
  /**
   * ONE INTENT PER DEVICE — see {@link DeviceIntent}. Absent entries mean
   * "nobody has said anything"; an empty object means the same thing.
   *
   * This is where `pinnedBaselineId` and `devicePins` both went: the machine
   * pin is materialised onto the devices as `desired` intents (a one-time
   * adopt shim in the registry), and every `DevicePin` became a `pinned`
   * intent unchanged.
   */
  intents?: DeviceIntents;
  /** The last template applied to this machine — history, display only. */
  appliedTemplate?: TemplateApplication;
  /**
   * Per-DEVICE detected readings (`fc`, `esc` / `esc-N`, `rx`) — the same id
   * set the tree, the planner and the pins use. The collective `esc` record
   * holds the one number a remembered detection has; see `DeviceId`.
   */
  devices: DetectedDevices;
  snapshots: SettingsSnapshot[];
  readonly createdAt: string;
  updatedAt: string;
}

export interface Radio {
  readonly id: string;
  name: string;
  edgetxSerial?: string;
  /** Fallback identity: contents of a heliup-written id file on the SD card. */
  sdId?: string;
  /** EdgeTX target board flavour from `RADIO/radio.yml` (e.g. `'tx16s'`, `'tx15'`). */
  boardFlavour?: string;
  /** Per-device readings, keyed `fw` / `sd` / `rf`. */
  devices: DetectedDevices;
  /**
   * The same per-device intents a helicopter carries, meaning the same thing.
   *
   * A RADIO CARRIES ITS INTENTS IN ITS OWN RIGHT, not through the helicopters
   * it flies. heliup resolved a radio's Lua suite from
   * `pinnedBaselineIdsLinkedTo` until 2026-08-06 — the baseline every linked
   * aircraft agreed on — which modelled a coupling that does not exist: a
   * transmitter is set up independently and bound in the field, to a new
   * airframe or to somebody else's. Applying a template to a handset is a
   * field decision, exactly as it is for an aircraft.
   */
  intents?: DeviceIntents;
  /** The last template applied to this handset — history, display only. */
  appliedTemplate?: TemplateApplication;
  readonly createdAt: string;
  updatedAt: string;
}

export interface RadioAircraftLink {
  readonly radioId: string;
  readonly aircraftId: string;
}

export type ElrsDomain = 'fcc' | 'lbt';

export interface ElrsFleetDefaults {
  readonly domain: ElrsDomain;
  /** Derived 6-byte ExpressLRS binding UID (never plaintext binding phrase). */
  readonly uid?: readonly number[];
  readonly updatedAt: string;
}

export interface RegistryDoc {
  schemaVersion: 1;
  aircraft: Aircraft[];
  radios: Radio[];
  links: RadioAircraftLink[];
  /** Fleet-level ExpressLRS defaults (regulatory domain and derived binding UID). */
  elrs?: ElrsFleetDefaults;
  /**
   * THE JOURNAL — one append-only history per device per facet, for every
   * machine in the document ({@link JournalDoc}). Optional because older
   * documents lack it; `Registry.open` adopts what they hold into it and every
   * mutation thereafter maintains it. `Aircraft.snapshots` is a READ-THROUGH
   * VIEW of this journal's `fc`/settings entries, rebuilt on open — the array
   * stays persisted so an older build reading the document still finds its
   * snapshots, but the journal is the record.
   */
  journal?: JournalDoc;
  /**
   * THE LIBRARY — the classed index of every image heliup can write
   * ({@link LibraryDoc}). Same pattern as the journal: the index lives on the
   * document, binary payloads live in the host's content-addressed
   * `ByteStore`, and manifest artifacts are NEVER stored here — they are a
   * live view of the manifest (`manifestLibraryEntries`). Optional because
   * older documents lack it; `Registry` creates it on first use.
   */
  library?: LibraryDoc;
}

export function emptyRegistryDoc(): RegistryDoc {
  return { schemaVersion: 1, aircraft: [], radios: [], links: [] };
}
