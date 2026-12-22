// SPDX-License-Identifier: GPL-3.0-only

import {
  AIRCRAFT_DEVICE_IDS,
  RADIO_DEVICE_IDS,
  deviceComponentOf,
  escIndexOf,
  isDeviceId,
} from '../devices.js';
import type { ComponentId, DeviceId, RadioDeviceId } from '../devices.js';
import {
  fingerprintIntent,
  fingerprintSettingsDump,
  fingerprintVersionReading,
  fingerprintVersionsRecord,
  sha256HexOfText,
} from '../fingerprint/index.js';
import {
  emptyJournalDoc,
  journalEntriesFor,
  journalStatesFor,
  journalTextOf,
  newestJournalEntry,
  type JournalAppend,
  type JournalContent,
  type JournalDoc,
  type JournalEntry,
  type JournalFilter,
  type JournalSnapshotMeta,
  type JournalState,
  type MachineJournalEntry,
} from '../journal/index.js';
import type { JournalFacet } from '../journal/index.js';
import {
  emptyLibraryDoc,
  libraryEntriesOf,
  libraryEntryByHash,
  type LibraryClass,
  type LibraryDoc,
  type LibraryEntry,
  type LibraryFilter,
  type LibraryProvenance,
} from '../library/index.js';
import type { ResolvedBaseline, ResolvedManifest } from '../manifest/resolve.js';
import type { RegistryStore } from './store.js';
import {
  emptyRegistryDoc,
  type Aircraft,
  type DesiredIntent,
  type DetectedDevice,
  type DetectedDevices,
  type DetectionSource,
  type DeviceIntent,
  type DeviceIntents,
  type DevicePin,
  type ElrsDomain,
  type ElrsFleetDefaults,
  type LibraryIntent,
  type LocalBuildRecord,
  type Radio,
  type RegistryDoc,
  type SettingsSnapshot,
  type SnapshotOrigin,
} from './types.js';

export class UnknownEntityError extends Error {
  constructor(kind: string, id: string) {
    super(`unknown ${kind}: "${id}"`);
    this.name = 'UnknownEntityError';
  }
}

export interface RegistryOptions {
  readonly now?: () => Date;
  readonly newId?: (kind: string) => string;
  /**
   * The shipped manifest, used by ONE thing: the one-time adopt shim that
   * materialises a stored `pinnedBaselineId` into per-device `desired` intents
   * ({@link adoptLegacyIntents}). Absent, documents carrying a machine pin are
   * left un-adopted (nothing is dropped) and adopt on a later open that has one.
   */
  readonly manifest?: ResolvedManifest;
}

export interface DetectionInput {
  /** The DEVICE the reading came off — the one id vocabulary. */
  readonly device: DeviceId;
  readonly version: string;
  readonly source: DetectionSource;
  /** See {@link DetectedDevice.firmwareName}. */
  readonly firmwareName?: string;
}

/**
 * A recorded change of a device's detected version. A changed version on a
 * weak-identity child (ESC, receiver) that was not planned by heliup is the
 * signal for a physical component swap. `component` is carried alongside the
 * device because that is the axis a change is REPORTED on (the CLI prints
 * "am32: now 2.20").
 */
export interface DetectionChange {
  readonly device: DeviceId;
  readonly component: ComponentId;
  readonly previousVersion?: string;
  readonly version: string;
}

export interface UpsertAircraftInput {
  readonly stm32Uid?: string;
  /**
   * Rename. SET ON EVERY UPSERT IT IS PRESENT ON, so a caller that passes a
   * derived name on each detect would overwrite whatever the operator typed —
   * pass {@link defaultName} for that instead.
   */
  readonly name?: string;
  /**
   * The name to give an aircraft heliup has never seen. Used ONLY on create, so
   * detection can offer something better than a database key without ever
   * clobbering a name a human chose.
   */
  readonly defaultName?: string;
  readonly hardwareTarget?: string;
  /** Board identity, remembered for DFU recovery — see `Aircraft.boardName`. */
  readonly boardName?: string;
  readonly manufacturerId?: string;
}

export interface UpsertRadioInput {
  readonly edgetxSerial?: string;
  readonly sdId?: string;
  readonly boardFlavour?: string;
  readonly name?: string;
}

export interface AddSnapshotInput {
  readonly baselineId?: string;
  readonly versions: Readonly<Partial<Record<ComponentId, string>>>;
  readonly settingsDump?: string;
  readonly note?: string;
  /** Defaults to 'capture' — heliup read the dump off the aircraft itself. */
  readonly origin?: SnapshotOrigin;
  /** Imports only: did the file's `mcu_id` match this aircraft? */
  readonly identityVerified?: boolean;
}

/**
 * What an import hands the index. The bytes are ALREADY in the host's
 * `ByteStore` — the caller stored them and passes the hash, exactly as a
 * journal `bytes` append does — because the registry owns the document and
 * deliberately not the byte store.
 */
export interface LibraryAddInput {
  readonly deviceClass: LibraryClass;
  readonly sha256: string;
  readonly bytes: number;
  readonly startAddress?: number;
  readonly label: string;
  readonly version?: string;
  readonly note?: string;
  /** `operator-file` or `promoted-backup` — a manifest entry is a VIEW and is refused here. */
  readonly provenance: LibraryProvenance;
}

/**
 * `existed: true` means the hash was already indexed — the same entry observed
 * twice, returned rather than duplicated, which is what content-addressing is
 * for. Nothing about the existing entry is edited: the first observation named
 * it, and a second import is not a rename.
 */
export interface LibraryAddResult {
  readonly entry: LibraryEntry;
  readonly existed: boolean;
}

/** The pre-rename spelling of the fields {@link adoptLegacyBaselineIds} carries over. */
interface LegacyBaselineFields {
  pinnedSetId?: string;
  setId?: string;
}

/**
 * READ-COMPATIBILITY SHIM for the "set" → "baseline" rename.
 *
 * `Aircraft.pinnedSetId` and `SettingsSnapshot.setId` are PERSISTED — they are
 * sitting in users' IndexedDB right now — so renaming the fields without this
 * is not a rename, it is silent data loss on load:
 *
 *   - an aircraft whose pin is dropped is no longer managed against anything,
 *     so heliup stops knowing which versions it is supposed to be on;
 *   - a snapshot whose baseline is dropped can never be rolled back to.
 *     `planRollback` resolves the firmware artifact from that id and nothing
 *     else, so every backup taken before the rename becomes a dump with no
 *     image behind it — the one thing a backup exists to prevent.
 *
 * Neither failure announces itself: nothing throws, nothing warns, the
 * aircraft just quietly forgets. So the old name is READ once at load and
 * written back under the new one; only the new name is ever saved, and the
 * next mutation persists the whole document, which is what retires the old
 * spelling. The new name always wins if both are somehow present.
 */
function adoptLegacyBaselineIds(doc: RegistryDoc): RegistryDoc {
  for (const aircraft of doc.aircraft) {
    const legacy = aircraft as Aircraft & LegacyBaselineFields & LegacyIntentFields;
    if (legacy.pinnedBaselineId === undefined && legacy.pinnedSetId !== undefined) {
      legacy.pinnedBaselineId = legacy.pinnedSetId;
    }
    delete legacy.pinnedSetId;
    for (const snapshot of aircraft.snapshots) {
      const legacySnapshot = snapshot as SettingsSnapshot & LegacyBaselineFields;
      if (legacySnapshot.baselineId === undefined && legacySnapshot.setId !== undefined) {
        // `baselineId` is declared readonly; this is the one place that writes
        // it, and it writes a value the snapshot already had under its old name.
        (legacySnapshot as { baselineId?: string }).baselineId = legacySnapshot.setId;
      }
      delete legacySnapshot.setId;
    }
  }
  return doc;
}

/** The pre-device-vocabulary spelling {@link adoptLegacyDetected} carries over. */
interface LegacyDetectedFields {
  detected?: Partial<Record<ComponentId, DetectedDevice>>;
}

/**
 * READ-COMPATIBILITY SHIM for the components → devices re-keying.
 *
 * `Aircraft.detected` and `Radio.detected` were keyed by COMPONENT — one `am32`
 * version however many ESCs are fitted — and they are PERSISTED, sitting in
 * users' IndexedDB and `JsonFileRegistryStore` files right now. The registry
 * stores DEVICES now, so the old shape is read once at load and re-keyed onto
 * the one device-id vocabulary; only the new shape is ever saved.
 *
 * The seeding, per entity:
 *
 *  - the FC gets the `rotorflight` reading, `rx` gets `elrs`, and each keeps
 *    its original source — those readings really were those devices' own;
 *  - the ESC record is seeded under the COLLECTIVE `esc` id and re-marked
 *    `source: 'remembered'`: the old document has one number for however many
 *    ESCs are fitted and cannot say which ESC it was read off, so the copy is
 *    the aircraft's memory rather than a device's reading. Seeding `esc-0` /
 *    `esc-1` instead would invent 4-way addresses the document never held —
 *    the same guess `PlanAction.escIndex` forbids;
 *  - a radio's `edgetx` / `lua-suite` / `elrs` become `fw` / `sd` /
 *    `rf`, sources kept (`sd` and `manual` provenance still renders).
 *
 * The new shape wins if both are somehow present, matching
 * {@link adoptLegacyBaselineIds}. Nothing else in the document — snapshots,
 * pins, `localBuild`, links — is touched; a migration test round-trips a full
 * old-shape document and asserts nothing was dropped.
 */
function adoptLegacyDetected(doc: RegistryDoc): RegistryDoc {
  const adopt = (
    entity: { devices?: DetectedDevices } & LegacyDetectedFields,
    keyFor: Partial<Record<ComponentId, DeviceId>>,
    rememberedOn?: DeviceId,
  ): void => {
    const legacy = entity.detected;
    if (entity.devices === undefined) {
      const devices: DetectedDevices = {};
      for (const [component, reading] of Object.entries(legacy ?? {}) as [
        ComponentId,
        DetectedDevice,
      ][]) {
        const id = keyFor[component];
        if (id === undefined || reading === undefined) continue;
        devices[id] = id === rememberedOn ? { ...reading, source: 'remembered' } : reading;
      }
      entity.devices = devices;
    }
    delete entity.detected;
  };
  for (const aircraft of doc.aircraft) {
    adopt(aircraft, { rotorflight: 'fc', am32: 'esc', elrs: 'rx' }, 'esc');
  }
  for (const radio of doc.radios) {
    adopt(radio, { edgetx: 'fw', 'lua-suite': 'sd', elrs: 'rf' });
  }
  return doc;
}

const LEGACY_RADIO_DEVICE_IDS: Readonly<Record<string, RadioDeviceId>> = {
  'radio-fw': 'fw',
  'radio-sd': 'sd',
  'radio-tx': 'rf',
};

/**
 * READ-COMPATIBILITY SHIM for the `radio-fw`/`radio-sd`/`radio-tx` →
 * `fw`/`sd`/`rf` device-id rename.
 *
 * Re-keys legacy transmitter device ids in `radio.devices`, `radio.intents`,
 * and `journal.entries` (`entry.device`) once at load. The new key always wins
 * if both are somehow present, matching {@link adoptLegacyBaselineIds} and
 * {@link adoptLegacyDetected}. Only the new keys are ever saved back.
 */
function adoptLegacyRadioDeviceIds(doc: RegistryDoc): RegistryDoc {
  const rekeyMap = <T>(record: Record<string, T | undefined> | undefined): void => {
    if (record === undefined) return;
    for (const [legacyId, nextId] of Object.entries(LEGACY_RADIO_DEVICE_IDS)) {
      if (!(legacyId in record)) continue;
      if (record[nextId] === undefined && record[legacyId] !== undefined) {
        record[nextId] = record[legacyId];
      }
      delete record[legacyId];
    }
  };
  for (const radio of doc.radios) {
    rekeyMap(radio.devices as Record<string, DetectedDevice | undefined>);
    rekeyMap(radio.intents as Record<string, DeviceIntent | undefined> | undefined);
  }
  if (doc.journal !== undefined) {
    for (const entry of doc.journal.entries) {
      const nextId = LEGACY_RADIO_DEVICE_IDS[entry.device];
      if (nextId !== undefined) {
        (entry as { device: DeviceId }).device = nextId;
      }
    }
  }
  return doc;
}

/** The pre-intent spellings {@link adoptLegacyIntents} carries over. */
interface LegacyIntentFields {
  pinnedBaselineId?: string;
  devicePins?: Record<string, DevicePin>;
}

/**
 * The device CLASS slots a template materialises onto — one per class, never
 * per physical ESC. A template speaks about classes ("AM32 ESCs → 2.20"), and
 * a scan may discover `esc-0`/`esc-1` after the template was applied; those
 * ids inherit the `esc` slot through `intentFor`. Materialising per-ESC ids
 * would freeze the template onto whichever ESCs happened to be known, which is
 * the same mistake as inventing an `escIndex` for a remembered detection.
 */
const AIRCRAFT_CLASS_SLOTS: readonly DeviceId[] = AIRCRAFT_DEVICE_IDS;
const RADIO_CLASS_SLOTS: readonly DeviceId[] = RADIO_DEVICE_IDS;

/**
 * Write a template's intents onto a machine's class slots — THE materialise,
 * shared by the live "Apply template" act and the one-time adopt shim so the
 * two cannot produce different copies of one template.
 *
 * Per slot: the template's `installTarget` for that slot's component becomes a
 * `desired` intent (a COPY — see {@link DesiredIntent}); a component the
 * template only ranges over (EdgeTX's `>=2.10`) materialises NOTHING, because
 * heliup has nothing concrete to write and an intended column showing a range
 * would claim otherwise. A `pinned` intent on a slot is NEVER overwritten —
 * the pin is the operator's and outranks any template — but its `displaced`
 * desire is refreshed, so releasing the pin lands on THIS template's version
 * rather than a stale one. Per-ESC pins (`esc-0`, `esc-1`) are not class slots
 * and are left exactly as they are.
 *
 * Passing no template CLEARS: desired intents leave the class slots, pins stay
 * (with no displaced desire), and the machine is back to "nobody has said
 * anything".
 */
function materialiseIntents(
  existing: DeviceIntents | undefined,
  slots: readonly DeviceId[],
  template: ResolvedBaseline | undefined,
  appliedAt: string,
): DeviceIntents {
  const intents: DeviceIntents = { ...(existing ?? {}) };
  for (const slot of slots) {
    const target = template?.installTarget(deviceComponentOf(slot));
    const desired: DesiredIntent | undefined =
      target !== undefined && template !== undefined
        ? { kind: 'desired', version: target, templateId: template.id, appliedAt }
        : undefined;
    const current = intents[slot];
    if (current?.kind === 'pinned' || current?.kind === 'library') {
      const { displaced: _displaced, ...pin } = current;
      intents[slot] = desired !== undefined ? { ...pin, displaced: desired } : pin;
    } else if (desired !== undefined) {
      intents[slot] = desired;
    } else if (current?.kind === 'desired') {
      delete intents[slot];
    }
  }
  return intents;
}

/**
 * READ-COMPATIBILITY SHIM: the two pinning systems become ONE INTENT PER
 * DEVICE.
 *
 * `pinnedBaselineId` (per machine) and `devicePins` (per device) are PERSISTED
 * and semantically overlapping — the model fault `docs/data-model.md` §1.3
 * names. On read, once:
 *
 *  - every `DevicePin` becomes a `pinned` intent, verbatim, under the same
 *    device id — nothing about pin behaviour changes;
 *  - a machine pin is MATERIALISED through {@link materialiseIntents}: each
 *    class slot gets a `desired` intent copied from that baseline's
 *    `installTarget`, which reproduces exactly the intended column the old
 *    per-machine pin produced, and `appliedTemplate` records the id + time as
 *    history.
 *
 * THE SHIM REFUSES TO GUESS: a `pinnedBaselineId` naming a baseline this
 * build's manifest does not ship (or read with no manifest at all) is LEFT IN
 * PLACE, un-materialised — the pin is the operator's data, and inventing
 * versions for it would be worse than keeping the old spelling until a build
 * that knows it. Only a materialised pin is deleted; only the new shape is
 * written for everything else. The new shape wins when both are somehow
 * present, matching the other shims.
 */
function adoptLegacyIntents(doc: RegistryDoc, manifest: ResolvedManifest | undefined): RegistryDoc {
  const adopt = (
    entity: {
      intents?: DeviceIntents;
      appliedTemplate?: { templateId: string; appliedAt: string };
      updatedAt: string;
    } & LegacyIntentFields,
    slots: readonly DeviceId[],
  ): void => {
    // The new shape wins when both are somehow present: a document already
    // carrying `intents` has been adopted, so the legacy fields are stale and
    // are simply dropped rather than merged over it.
    if (entity.intents !== undefined) {
      delete entity.devicePins;
      delete entity.pinnedBaselineId;
      return;
    }
    const intents: DeviceIntents = {};
    for (const [id, pin] of Object.entries(entity.devicePins ?? {})) {
      const normalized = LEGACY_RADIO_DEVICE_IDS[id] ?? id;
      if (!isDeviceId(normalized)) continue;
      intents[normalized] = { kind: 'pinned', ...pin };
    }
    entity.intents = intents;
    delete entity.devicePins;
    const pinnedId = entity.pinnedBaselineId;
    if (pinnedId !== undefined) {
      const template = manifest?.tryBaseline(pinnedId);
      if (template !== undefined) {
        entity.intents = materialiseIntents(entity.intents, slots, template, entity.updatedAt);
        entity.appliedTemplate = { templateId: template.id, appliedAt: entity.updatedAt };
        delete entity.pinnedBaselineId;
      }
      // else: REFUSED — a pin naming a baseline this build does not ship (or a
      // read with no manifest) is the operator's data; the legacy field stays,
      // un-materialised, for a build that knows it.
    }
  };
  for (const aircraft of doc.aircraft) adopt(aircraft, AIRCRAFT_CLASS_SLOTS);
  for (const radio of doc.radios) adopt(radio, RADIO_CLASS_SLOTS);
  return doc;
}

/** A snapshot's own record, minus the two fields the entry itself carries. */
function snapshotMetaOf(snapshot: SettingsSnapshot): JournalSnapshotMeta {
  return {
    id: snapshot.id,
    ...(snapshot.baselineId !== undefined ? { baselineId: snapshot.baselineId } : {}),
    versions: { ...snapshot.versions },
    ...(snapshot.configFingerprint !== undefined
      ? { configFingerprint: snapshot.configFingerprint }
      : {}),
    ...(snapshot.note !== undefined ? { note: snapshot.note } : {}),
    ...(snapshot.origin !== undefined ? { origin: snapshot.origin } : {}),
    ...(snapshot.identityVerified !== undefined
      ? { identityVerified: snapshot.identityVerified }
      : {}),
  };
}

function defaultNewId(kind: string): string {
  const random = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `${kind}-${random}`;
}

/**
 * Set or release ONE device's pin, over the intents map.
 *
 * One implementation for both roots, because a helicopter and a handset answer
 * this the same way. Pinning a slot that held a `desired` intent DISPLACES it
 * onto the pin rather than deleting it; releasing restores the displaced
 * desire (the device returns to its template's intention) or deletes the entry
 * when there was none — an absent intent and a released pin over nothing are
 * the same state, and two spellings of one state is how a surface comes to
 * draw a pin nobody holds. Releasing never touches a `desired` entry: only a
 * pin can be released.
 */
function setDevicePin(
  existing: DeviceIntents | undefined,
  deviceId: DeviceId,
  version: string | undefined,
  at: string,
  note?: string,
): DeviceIntents {
  const intents: DeviceIntents = { ...(existing ?? {}) };
  const current = intents[deviceId];
  if (version === undefined) {
    if (current?.kind === 'pinned' || current?.kind === 'library') {
      if (current.displaced !== undefined) intents[deviceId] = current.displaced;
      else delete intents[deviceId];
    }
    return intents;
  }
  const displaced =
    current?.kind === 'desired' ? current : current?.kind === 'pinned' ? current.displaced : current?.kind === 'library' ? current.displaced : undefined;
  intents[deviceId] = {
    kind: 'pinned',
    version,
    pinnedAt: at,
    ...(note !== undefined ? { note } : {}),
    ...(displaced !== undefined ? { displaced } : {}),
  };
  return intents;
}

function setDeviceLibraryPin(
  existing: DeviceIntents | undefined,
  deviceId: DeviceId,
  entry: { sha256: string; version?: string; label: string },
  at: string,
  note?: string,
): DeviceIntents {
  const intents: DeviceIntents = { ...(existing ?? {}) };
  const current = intents[deviceId];
  const displaced =
    current?.kind === 'desired' ? current : current?.kind === 'pinned' ? current.displaced : current?.kind === 'library' ? current.displaced : undefined;
  intents[deviceId] = {
    kind: 'library',
    sha256: entry.sha256,
    version: entry.version ?? entry.sha256.slice(0, 8),
    label: entry.label,
    pinnedAt: at,
    ...(note !== undefined ? { note } : {}),
    ...(displaced !== undefined ? { displaced } : {}),
  };
  return intents;
}

/**
 * Local-first fleet registry: aircraft (anchored to the STM32 uid), radios,
 * their many-to-many links, and settings snapshots. Every mutation persists
 * the whole document through the injected store.
 */
export class Registry {
  private readonly now: () => Date;
  private readonly newId: (kind: string) => string;

  private constructor(
    private readonly store: RegistryStore,
    private readonly doc: RegistryDoc,
    options: RegistryOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? defaultNewId;
  }

  static async open(store: RegistryStore, options: RegistryOptions = {}): Promise<Registry> {
    const doc = adoptLegacyRadioDeviceIds(
      adoptLegacyIntents(
        adoptLegacyDetected(adoptLegacyBaselineIds((await store.load()) ?? emptyRegistryDoc())),
        options.manifest,
      ),
    );
    const registry = new Registry(store, doc, options);
    await registry.adoptJournal();
    return registry;
  }

  private async persist(): Promise<void> {
    await this.store.save(this.doc);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  // ---- the journal ----

  private journalDoc(): JournalDoc {
    this.doc.journal ??= emptyJournalDoc();
    return this.doc.journal;
  }

  private requireMachine(machineId: string): void {
    const known =
      this.doc.aircraft.some((a) => a.id === machineId) ||
      this.doc.radios.some((r) => r.id === machineId);
    if (!known) throw new UnknownEntityError('machine', machineId);
  }

  /**
   * Intern a content payload: text goes into the document's pool ONCE per
   * distinct hash — ten captures of an unchanged configuration cost one copy —
   * and everything else is already addressed by the caller.
   */
  private async internContent(content: JournalAppend['content']): Promise<JournalContent> {
    if (content.kind === 'text') {
      const sha256 = await sha256HexOfText(content.text);
      const journal = this.journalDoc();
      if (journal.texts[sha256] === undefined) journal.texts[sha256] = content.text;
      return { kind: 'text', sha256, bytes: new TextEncoder().encode(content.text).length };
    }
    if (content.kind === 'bytes') {
      return { kind: 'bytes', sha256: content.sha256.toLowerCase(), bytes: content.bytes };
    }
    if (content.kind === 'artifact') {
      return {
        kind: 'artifact',
        sha256: content.sha256.toLowerCase(),
        ...(content.url !== undefined ? { url: content.url } : {}),
      };
    }
    return { kind: 'none' };
  }

  /** Append without persisting — for use inside a mutation that persists once. */
  private async pushJournalEntry(machineId: string, input: JournalAppend): Promise<JournalEntry> {
    this.requireMachine(machineId);
    const content = await this.internContent(input.content);
    const entry: MachineJournalEntry = {
      machineId,
      id: this.newId('journal'),
      when: input.when ?? this.timestamp(),
      device: input.device,
      facet: input.facet,
      cause: input.cause,
      provenance: input.provenance,
      fingerprint: input.fingerprint,
      content,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
      ...(input.escBackup !== undefined ? { escBackup: input.escBackup } : {}),
    };
    this.journalDoc().entries.push(entry);
    const { machineId: _machineId, ...visible } = entry;
    return visible;
  }

  /**
   * APPEND an entry to one device's facet journal. The only way anything gets
   * into the journal, and there is no edit and no delete — an entry, once
   * appended, outlives every later opinion about it.
   */
  async appendJournal(machineId: string, input: JournalAppend): Promise<JournalEntry> {
    const entry = await this.pushJournalEntry(machineId, input);
    await this.persist();
    return entry;
  }

  /** One machine's entries, newest first, optionally narrowed to a device/facet. */
  journalEntries(machineId: string, filter: JournalFilter = {}): readonly JournalEntry[] {
    return journalEntriesFor(this.doc.journal, machineId, filter);
  }

  /**
   * One device's facet history as STATES, newest first — entries sharing a
   * fingerprint are one state observed several times, and this is the API
   * saying "same state" rather than presenting duplicates.
   */
  journalStates(machineId: string, device: DeviceId, facet: JournalFacet): readonly JournalState[] {
    return journalStatesFor(this.doc.journal, machineId, device, facet);
  }

  /** A pooled text payload (a dump, an install record) by its content hash. */
  journalText(sha256: string): string | undefined {
    return journalTextOf(this.doc.journal, sha256);
  }

  /**
   * Set or clear the human-facing note on a journal entry (like naming a
   * version checkpoint in history). Blank strings clear the note. If the entry
   * backs a settings snapshot, `snapshot.note` and the `Aircraft.snapshots`
   * read-through shim are updated in lockstep.
   */
  async setJournalNote(
    machineId: string,
    entryId: string,
    note: string | undefined,
  ): Promise<JournalEntry> {
    this.requireMachine(machineId);
    const journal = this.doc.journal;
    const entryIndex =
      journal?.entries.findIndex(
        (candidate) => candidate.machineId === machineId && candidate.id === entryId,
      ) ?? -1;
    if (journal === undefined || entryIndex === -1) {
      throw new UnknownEntityError('journal entry', entryId);
    }
    const existing = journal.entries[entryIndex]!;
    const trimmed = note?.trim();
    const nextNote = trimmed === undefined || trimmed === '' ? undefined : trimmed;
    const { note: _oldNote, snapshot: existingSnapshot, ...entryRest } = existing;
    const nextSnapshot =
      existingSnapshot === undefined
        ? undefined
        : (() => {
            const { note: _oldSnapNote, ...snapRest } = existingSnapshot;
            return nextNote !== undefined ? { ...snapRest, note: nextNote } : snapRest;
          })();
    const updated: MachineJournalEntry = {
      ...entryRest,
      ...(nextNote !== undefined ? { note: nextNote } : {}),
      ...(nextSnapshot !== undefined ? { snapshot: nextSnapshot } : {}),
    };
    journal.entries[entryIndex] = updated;
    if (nextSnapshot !== undefined) {
      const aircraft = this.doc.aircraft.find((a) => a.id === machineId);
      if (aircraft !== undefined) {
        aircraft.snapshots = this.snapshotsFromJournal(machineId);
      }
    }
    await this.persist();
    const { machineId: _machineId, ...visible } = updated;
    return visible;
  }

  /**
   * ADOPT-ON-OPEN: every settings snapshot the document holds becomes a
   * journal entry, once, and `Aircraft.snapshots` becomes the read-through
   * view rebuilt FROM those entries.
   *
   * Same stance as the other adopt shims: idempotent (an already-journalled
   * snapshot is matched by its id and skipped), nothing is dropped, nothing is
   * re-derived — the snapshot's own fields travel VERBATIM on
   * {@link JournalSnapshotMeta}, `baselineId` included, because pre-fix
   * snapshots carry pairings the `artifact-mismatch` guard exists to catch and
   * a migration that "corrected" them would hide exactly what it guards.
   * Nothing is persisted here; the next mutation writes the whole document,
   * which is what makes the adoption durable.
   */
  private async adoptJournal(): Promise<void> {
    const journal = this.journalDoc();
    const journalled = new Set(
      journal.entries
        .map((entry) => entry.snapshot?.id)
        .filter((id): id is string => id !== undefined),
    );
    for (const aircraft of this.doc.aircraft) {
      for (const snapshot of aircraft.snapshots) {
        if (journalled.has(snapshot.id)) continue;
        const fingerprint =
          snapshot.configFingerprint ??
          (snapshot.settingsDump !== undefined
            ? await fingerprintSettingsDump(snapshot.settingsDump)
            : await fingerprintVersionsRecord(snapshot.versions));
        await this.pushJournalEntry(aircraft.id, {
          device: 'fc',
          facet: 'settings',
          cause: snapshot.origin === 'import' ? 'import' : 'capture',
          provenance:
            snapshot.origin === 'import'
              ? 'a configuration file the operator supplied'
              : 'read off the flight controller over the CLI (diff all)',
          fingerprint,
          content:
            snapshot.settingsDump !== undefined
              ? { kind: 'text', text: snapshot.settingsDump }
              : { kind: 'none' },
          snapshot: snapshotMetaOf(snapshot),
          note: 'adopted from the snapshot store',
          when: snapshot.takenAt,
        });
        journalled.add(snapshot.id);
      }
      aircraft.snapshots = this.snapshotsFromJournal(aircraft.id);
    }
  }

  /** The read-through view: `fc` settings entries, oldest first, as snapshots. */
  private snapshotsFromJournal(aircraftId: string): SettingsSnapshot[] {
    const entries = journalEntriesFor(this.doc.journal, aircraftId, {
      device: 'fc',
      facet: 'settings',
    });
    return entries
      .filter((entry) => entry.snapshot !== undefined)
      .reverse()
      .map((entry) => this.snapshotFromEntry(entry));
  }

  private snapshotFromEntry(entry: JournalEntry): SettingsSnapshot {
    const meta = entry.snapshot;
    if (meta === undefined) {
      throw new Error(`journal entry ${entry.id} carries no snapshot record`);
    }
    const dump =
      entry.content.kind === 'text' ? this.journalText(entry.content.sha256) : undefined;
    return {
      id: meta.id,
      takenAt: entry.when,
      ...(meta.baselineId !== undefined ? { baselineId: meta.baselineId } : {}),
      versions: { ...meta.versions },
      ...(dump !== undefined ? { settingsDump: dump } : {}),
      ...(meta.configFingerprint !== undefined
        ? { configFingerprint: meta.configFingerprint }
        : {}),
      ...(meta.note !== undefined ? { note: meta.note } : {}),
      ...(meta.origin !== undefined ? { origin: meta.origin } : {}),
      ...(meta.identityVerified !== undefined
        ? { identityVerified: meta.identityVerified }
        : {}),
    };
  }

  // ---- the library ----

  private libraryDoc(): LibraryDoc {
    this.doc.library ??= emptyLibraryDoc();
    return this.doc.library;
  }

  /**
   * INDEX one image. Content-addressed: an input whose hash is already indexed
   * returns the existing entry with `existed: true` and stores nothing — the
   * same entry observed twice.
   *
   * Refuses `manifest` provenance: a manifest artifact in the library is a
   * VIEW of the manifest (`manifestLibraryEntries`), and persisting a copy of
   * the knowledge base is how the copy comes to disagree with it.
   */
  async addLibraryEntry(input: LibraryAddInput): Promise<LibraryAddResult> {
    if (input.provenance.kind === 'manifest') {
      throw new Error(
        'a manifest artifact is never stored in the library index — it is a view of the ' +
          'manifest, which is the copy',
      );
    }
    const library = this.libraryDoc();
    const existing = libraryEntryByHash(library, input.sha256);
    if (existing !== undefined) return { entry: existing, existed: true };
    const entry: LibraryEntry = {
      id: this.newId('library'),
      deviceClass: input.deviceClass,
      sha256: input.sha256.toLowerCase(),
      bytes: input.bytes,
      ...(input.startAddress !== undefined ? { startAddress: input.startAddress } : {}),
      addedAt: this.timestamp(),
      label: input.label,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      provenance: input.provenance,
    };
    library.entries.push(entry);
    await this.persist();
    return { entry, existed: false };
  }

  /** Stored entries, newest first — the manifest VIEW is `manifestLibraryEntries` and is not here. */
  libraryEntries(filter: LibraryFilter = {}): readonly LibraryEntry[] {
    return libraryEntriesOf(this.doc.library, filter);
  }

  libraryEntry(sha256: string): LibraryEntry | undefined {
    return libraryEntryByHash(this.doc.library, sha256);
  }

  /**
   * PROMOTE a journal firmware entry into the library — an index entry, not a
   * copy: the bytes are already in the host's byte store under the journal
   * entry's own content hash, and the promotion points at them.
   *
   * The class is derived where the entry can name it — an ESC backup's name
   * block names its target (`am32/<escName>`) — and must be SUPPLIED for
   * anything else; refused rather than guessed, because a class here is what a
   * later flash matches devices against.
   */
  async promoteJournalEntryToLibrary(
    machineId: string,
    journalEntryId: string,
    options: { readonly deviceClass?: LibraryClass; readonly label?: string } = {},
  ): Promise<LibraryAddResult> {
    this.requireMachine(machineId);
    const entry = this.doc.journal?.entries.find(
      (candidate) => candidate.machineId === machineId && candidate.id === journalEntryId,
    );
    if (entry === undefined) throw new UnknownEntityError('journal entry', journalEntryId);
    if (entry.facet !== 'firmware') {
      throw new Error(
        `journal entry ${journalEntryId} is a ${entry.facet} entry — only firmware is promoted ` +
          'into the library',
      );
    }
    if (entry.content.kind !== 'bytes') {
      throw new Error(
        `journal entry ${journalEntryId} holds no stored bytes (content is ` +
          `${entry.content.kind}) — there is nothing to promote. A manifest artifact is ` +
          'already in the library as the manifest view.',
      );
    }
    const meta = entry.escBackup;
    const derived: LibraryClass | undefined =
      meta?.escName !== undefined ? { component: 'am32', targetKey: meta.escName } : undefined;
    const deviceClass = options.deviceClass ?? derived;
    if (deviceClass === undefined) {
      throw new Error(
        `journal entry ${journalEntryId} does not name its own target, so promoting it needs ` +
          'an explicit device class — refusing to guess one',
      );
    }
    return this.addLibraryEntry({
      deviceClass,
      sha256: entry.content.sha256,
      bytes: entry.content.bytes,
      // No startAddress, deliberately: an ESC backup records the DEVICE-relative
      // application start (0x1000), where the library speaks in the absolute
      // addresses an Intel HEX carries (0x08001000). Copying the number across
      // bases would put a real flash offset on a unit confusion; the flow that
      // writes an ESC image derives the start from the device's own variant.
      label:
        options.label ??
        (meta !== undefined
          ? `${meta.escName ?? 'ESC'} read off esc-${meta.escIndex}` +
            (meta.version !== undefined ? ` (${meta.version})` : '')
          : (entry.note ?? `journal entry ${journalEntryId}`)),
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      note: `promoted from the journal (${entry.provenance})`,
      provenance: {
        kind: 'promoted-backup',
        machineId,
        device: entry.device,
        journalEntryId: entry.id,
      },
    });
  }

  // ---- aircraft ----

  listAircraft(): readonly Aircraft[] {
    return this.doc.aircraft;
  }

  getAircraft(id: string): Aircraft {
    const aircraft = this.doc.aircraft.find((a) => a.id === id);
    if (!aircraft) throw new UnknownEntityError('aircraft', id);
    return aircraft;
  }

  findAircraftByUid(stm32Uid: string): Aircraft | undefined {
    const uid = stm32Uid.toLowerCase();
    return this.doc.aircraft.find((a) => a.stm32Uid === uid);
  }

  /** Create an aircraft, or update the one already anchored to the same STM32 uid. */
  async upsertAircraft(input: UpsertAircraftInput): Promise<Aircraft> {
    const uid = input.stm32Uid?.toLowerCase();
    const existing = uid === undefined ? undefined : this.findAircraftByUid(uid);
    if (existing) {
      if (input.name !== undefined) existing.name = input.name;
      if (input.hardwareTarget !== undefined) existing.hardwareTarget = input.hardwareTarget;
      if (input.boardName !== undefined) existing.boardName = input.boardName;
      if (input.manufacturerId !== undefined) existing.manufacturerId = input.manufacturerId;
      existing.updatedAt = this.timestamp();
      await this.persist();
      return existing;
    }
    const createdAt = this.timestamp();
    const aircraft: Aircraft = {
      id: this.newId('aircraft'),
      name: input.name ?? input.defaultName ?? (uid ? `Aircraft ${uid.slice(-6)}` : 'Aircraft'),
      ...(uid !== undefined ? { stm32Uid: uid } : {}),
      ...(input.hardwareTarget !== undefined ? { hardwareTarget: input.hardwareTarget } : {}),
      ...(input.boardName !== undefined ? { boardName: input.boardName } : {}),
      ...(input.manufacturerId !== undefined ? { manufacturerId: input.manufacturerId } : {}),
      devices: {},
      snapshots: [],
      createdAt,
      updatedAt: createdAt,
    };
    this.doc.aircraft.push(aircraft);
    await this.persist();
    return aircraft;
  }

  /** Rename an aircraft. Rejects blank names. */
  async renameAircraft(aircraftId: string, name: string): Promise<Aircraft> {
    const trimmed = name.trim();
    if (trimmed === '') throw new Error('aircraft name cannot be empty');
    const aircraft = this.getAircraft(aircraftId);
    aircraft.name = trimmed;
    aircraft.updatedAt = this.timestamp();
    await this.persist();
    return aircraft;
  }

  /**
   * APPLY A TEMPLATE to this aircraft — materialise its per-device `desired`
   * intents and be finished.
   *
   * This is an ACT, not a standing state: the intents are copies
   * ({@link DesiredIntent}), the template id + time are recorded as HISTORY
   * (`appliedTemplate`), and nothing later reads the template through the
   * machine. Pinned devices are untouched (the pin outranks any template);
   * their displaced desire is refreshed so releasing lands on this template.
   *
   * `template: undefined` CLEARS — every desired intent leaves, pins stay, and
   * the machine is back to "nobody has said anything".
   */
  async applyAircraftTemplate(
    aircraftId: string,
    template: ResolvedBaseline | undefined,
  ): Promise<Aircraft> {
    const aircraft = this.getAircraft(aircraftId);
    const at = this.timestamp();
    aircraft.intents = materialiseIntents(aircraft.intents, AIRCRAFT_CLASS_SLOTS, template, at);
    if (template === undefined) delete aircraft.appliedTemplate;
    else aircraft.appliedTemplate = { templateId: template.id, appliedAt: at };
    aircraft.updatedAt = at;
    await this.journalTemplate(aircraftId, AIRCRAFT_CLASS_SLOTS, template, at);
    await this.persist();
    return aircraft;
  }

  /**
   * Hold ONE DEVICE back — or release it.
   *
   * A per-DEVICE key, never a component: a helicopter has two ESCs and one
   * `am32`, so a component-keyed pin would hold both motors and "pin the tail"
   * could not be said at all. See {@link DevicePin} for why this is a
   * source-of-truth move rather than a preference, and why the pin records the
   * version it was taken at.
   *
   * `version: undefined` releases, restoring the desired intent the pin
   * displaced — so a released device returns to its template's intention, or
   * to "nobody has said anything" when no template named it.
   */
  async pinAircraftDevice(
    aircraftId: string,
    deviceId: DeviceId,
    version: string | undefined,
    note?: string,
  ): Promise<Aircraft> {
    const aircraft = this.getAircraft(aircraftId);
    aircraft.intents = setDevicePin(aircraft.intents, deviceId, version, this.timestamp(), note);
    aircraft.updatedAt = this.timestamp();
    await this.journalPin(aircraftId, deviceId, version, note);
    await this.persist();
    return aircraft;
  }

  /**
   * Pin a device to an EXACT ARTIFACT by its library entry's sha256, displacing
   * any existing desired intent. The sha256 is the identity; the version is
   * display context. See {@link LibraryIntent}.
   */
  async pinAircraftDeviceToLibrary(
    aircraftId: string,
    deviceId: DeviceId,
    entry: { sha256: string; version?: string; label: string },
    note?: string,
  ): Promise<Aircraft> {
    const aircraft = this.getAircraft(aircraftId);
    aircraft.intents = setDeviceLibraryPin(aircraft.intents, deviceId, entry, this.timestamp(), note);
    aircraft.updatedAt = this.timestamp();
    await this.journalPin(aircraftId, deviceId, entry.version, note);
    await this.persist();
    return aircraft;
  }

  /**
   * Record — or clear — the fact that this FC is running an operator's own
   * build rather than a manifest artifact.
   *
   * Pass `undefined` to clear, which is what flashing a manifest artifact must
   * do: the aircraft is back on firmware heliup can name, and leaving the
   * marker set would make every later snapshot refuse a baselineId it is
   * entitled to. Clearing is deliberately explicit rather than inferred from a version
   * changing, because a local build can report ANY version — including exactly
   * the one the manifest installs.
   */
  async recordLocalBuild(
    aircraftId: string,
    build: LocalBuildRecord | undefined,
  ): Promise<Aircraft> {
    const aircraft = this.getAircraft(aircraftId);
    if (build === undefined) delete aircraft.localBuild;
    else aircraft.localBuild = build;
    aircraft.updatedAt = this.timestamp();
    await this.persist();
    return aircraft;
  }

  async recordAircraftDetection(
    aircraftId: string,
    detections: readonly DetectionInput[],
  ): Promise<DetectionChange[]> {
    const aircraft = this.getAircraft(aircraftId);
    return this.recordDetection(aircraft, detections);
  }

  /**
   * Record a settings capture — AS A JOURNAL ENTRY, first and foremost. The
   * `SettingsSnapshot` every existing surface reads is materialised from the
   * entry and pushed onto the aircraft's read-through view, so the two cannot
   * say different things: the journal is the record, the array is the shim.
   */
  async addSnapshot(aircraftId: string, input: AddSnapshotInput): Promise<SettingsSnapshot> {
    const aircraft = this.getAircraft(aircraftId);
    const takenAt = this.timestamp();
    // ONE PLACE, so no capture path can forget it. There are three ways a
    // snapshot is created — a plain capture, the pre-flash capture inside
    // `snapshotAndEnterBootloader`, and an operator's import — and a
    // fingerprint each of them had to remember to compute is a fingerprint
    // two of them would eventually stop carrying.
    const configFingerprint =
      input.settingsDump !== undefined
        ? await fingerprintSettingsDump(input.settingsDump)
        : undefined;
    const meta: JournalSnapshotMeta = {
      id: this.newId('snapshot'),
      ...(input.baselineId !== undefined ? { baselineId: input.baselineId } : {}),
      versions: { ...input.versions },
      ...(configFingerprint !== undefined ? { configFingerprint } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.identityVerified !== undefined
        ? { identityVerified: input.identityVerified }
        : {}),
    };
    const entry = await this.pushJournalEntry(aircraftId, {
      device: 'fc',
      facet: 'settings',
      cause: input.origin === 'import' ? 'import' : 'capture',
      provenance:
        input.origin === 'import'
          ? 'a configuration file the operator supplied'
          : 'read off the flight controller over the CLI (diff all)',
      fingerprint: configFingerprint ?? (await fingerprintVersionsRecord(input.versions)),
      content:
        input.settingsDump !== undefined
          ? { kind: 'text', text: input.settingsDump }
          : { kind: 'none' },
      snapshot: meta,
      when: takenAt,
    });
    const snapshot = this.snapshotFromEntry(entry);
    aircraft.snapshots.push(snapshot);
    aircraft.updatedAt = takenAt;
    await this.persist();
    return snapshot;
  }

  /** Snapshots newest-first. */
  listSnapshots(aircraftId: string): readonly SettingsSnapshot[] {
    return [...this.getAircraft(aircraftId).snapshots].reverse();
  }

  getSnapshot(aircraftId: string, snapshotId: string): SettingsSnapshot {
    const snapshot = this.getAircraft(aircraftId).snapshots.find((s) => s.id === snapshotId);
    if (!snapshot) throw new UnknownEntityError('snapshot', snapshotId);
    return snapshot;
  }

  // ---- radios ----

  listRadios(): readonly Radio[] {
    return this.doc.radios;
  }

  getRadio(id: string): Radio {
    const radio = this.doc.radios.find((r) => r.id === id);
    if (!radio) throw new UnknownEntityError('radio', id);
    return radio;
  }

  /** Match by EdgeTX serial first, then by the SD-card id file. */
  async upsertRadio(input: UpsertRadioInput): Promise<Radio> {
    const existing =
      (input.edgetxSerial !== undefined
        ? this.doc.radios.find((r) => r.edgetxSerial === input.edgetxSerial)
        : undefined) ??
      (input.sdId !== undefined ? this.doc.radios.find((r) => r.sdId === input.sdId) : undefined);
    if (existing) {
      if (input.name !== undefined) existing.name = input.name;
      if (input.edgetxSerial !== undefined) existing.edgetxSerial = input.edgetxSerial;
      if (input.sdId !== undefined) existing.sdId = input.sdId;
      if (input.boardFlavour !== undefined) existing.boardFlavour = input.boardFlavour;
      existing.updatedAt = this.timestamp();
      await this.persist();
      return existing;
    }
    const createdAt = this.timestamp();
    const radio: Radio = {
      id: this.newId('radio'),
      name: input.name ?? 'Radio',
      ...(input.edgetxSerial !== undefined ? { edgetxSerial: input.edgetxSerial } : {}),
      ...(input.sdId !== undefined ? { sdId: input.sdId } : {}),
      ...(input.boardFlavour !== undefined ? { boardFlavour: input.boardFlavour } : {}),
      devices: {},
      createdAt,
      updatedAt: createdAt,
    };
    this.doc.radios.push(radio);
    await this.persist();
    return radio;
  }

  /** Rename a radio. Rejects blank names. */
  async renameRadio(radioId: string, name: string): Promise<Radio> {
    const trimmed = name.trim();
    if (trimmed === '') throw new Error('radio name cannot be empty');
    const radio = this.getRadio(radioId);
    radio.name = trimmed;
    radio.updatedAt = this.timestamp();
    await this.persist();
    return radio;
  }

  /**
   * {@link applyAircraftTemplate} for a handset, because a radio and an
   * aircraft answer the same question the same way. Kept as a separate method
   * rather than one that takes a kind, so it matches the shape the rest of this
   * class already has (`recordAircraftDetection` / `recordRadioDetection`) and
   * so an unknown id fails with the right entity name.
   */
  async applyRadioTemplate(
    radioId: string,
    template: ResolvedBaseline | undefined,
  ): Promise<Radio> {
    const radio = this.getRadio(radioId);
    const at = this.timestamp();
    radio.intents = materialiseIntents(radio.intents, RADIO_CLASS_SLOTS, template, at);
    if (template === undefined) delete radio.appliedTemplate;
    else radio.appliedTemplate = { templateId: template.id, appliedAt: at };
    radio.updatedAt = at;
    await this.journalTemplate(radioId, RADIO_CLASS_SLOTS, template, at);
    await this.persist();
    return radio;
  }

  /** {@link pinAircraftDevice} for a handset's own devices. */
  async pinRadioDevice(
    radioId: string,
    deviceId: DeviceId,
    version: string | undefined,
    note?: string,
  ): Promise<Radio> {
    const radio = this.getRadio(radioId);
    radio.intents = setDevicePin(radio.intents, deviceId, version, this.timestamp(), note);
    radio.updatedAt = this.timestamp();
    await this.journalPin(radioId, deviceId, version, note);
    await this.persist();
    return radio;
  }

  async recordRadioDetection(
    radioId: string,
    detections: readonly DetectionInput[],
  ): Promise<DetectionChange[]> {
    const radio = this.getRadio(radioId);
    return this.recordDetection(radio, detections);
  }

  // ---- fleet ELRS defaults ----

  elrsDefaults(): ElrsFleetDefaults | undefined {
    return this.doc.elrs;
  }

  async setElrsDefaults(input: {
    readonly domain: ElrsDomain;
    readonly uid?: readonly number[];
  }): Promise<ElrsFleetDefaults> {
    if (input.uid !== undefined) {
      if (
        input.uid.length !== 6 ||
        !input.uid.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
      ) {
        throw new Error('ELRS binding UID must be 6 integers between 0 and 255');
      }
    }
    const next: ElrsFleetDefaults = {
      domain: input.domain,
      ...(input.uid !== undefined ? { uid: [...input.uid] } : {}),
      updatedAt: this.timestamp(),
    };
    this.doc.elrs = next;
    await this.persist();
    return next;
  }

  // ---- links ----

  async link(radioId: string, aircraftId: string): Promise<void> {
    this.getRadio(radioId);
    this.getAircraft(aircraftId);
    const exists = this.doc.links.some(
      (l) => l.radioId === radioId && l.aircraftId === aircraftId,
    );
    if (!exists) {
      this.doc.links.push({ radioId, aircraftId });
      await this.persist();
    }
  }

  async unlink(radioId: string, aircraftId: string): Promise<void> {
    const before = this.doc.links.length;
    this.doc.links = this.doc.links.filter(
      (l) => !(l.radioId === radioId && l.aircraftId === aircraftId),
    );
    if (this.doc.links.length !== before) await this.persist();
  }

  aircraftLinkedTo(radioId: string): Aircraft[] {
    return this.doc.links
      .filter((l) => l.radioId === radioId)
      .map((l) => this.getAircraft(l.aircraftId));
  }

  radiosLinkedTo(aircraftId: string): Radio[] {
    return this.doc.links
      .filter((l) => l.aircraftId === aircraftId)
      .map((l) => this.getRadio(l.radioId));
  }

  /*
   * `pinnedBaselineIdsLinkedTo` was here: the baseline every aircraft linked to
   * a radio agreed on, which is how a radio's Lua suite used to be resolved.
   * It is deleted rather than left unused, because it encoded a model heliup
   * has rejected — that a transmitter belongs to a known set of helicopters.
   * It does not. A TX is set up on its own and bound in the field, to a new
   * airframe or to somebody else's, so there is no such set to consult. A radio
   * carries `pinnedBaselineId` in its own right, like an aircraft.
   *
   * The links themselves stay: they are inert data with no logic hanging off
   * them, and the zero-touch bind work will have real uses for them. But
   * BASELINE RESOLUTION MUST NEVER READ THEM AGAIN — a shared suite that
   * silently follows whichever helicopter was plugged in last is exactly the
   * failure the old resolver was built to prevent and then became.
   */

  // ---- shared ----

  private async journalPin(
    machineId: string,
    deviceId: DeviceId,
    version: string | undefined,
    note?: string,
  ): Promise<void> {
    await this.pushJournalEntry(machineId, {
      device: deviceId,
      facet: 'firmware',
      cause: 'pin',
      provenance:
        version === undefined
          ? 'the operator released this device’s pin'
          : 'the operator pinned this device',
      fingerprint: await fingerprintIntent(
        deviceId,
        version === undefined ? 'release' : 'pin',
        version,
      ),
      content: { kind: 'none' },
      ...(version !== undefined ? { version } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /**
   * One entry per class slot the template names a concrete version for — a
   * template speaks per device, so its record is per device. A slot the
   * template only ranges over materialises no intent and journals nothing,
   * for the same reason. Clearing (no template) journals nothing: there is no
   * version to record, and the intents' absence is the record.
   */
  private async journalTemplate(
    machineId: string,
    slots: readonly DeviceId[],
    template: ResolvedBaseline | undefined,
    at: string,
  ): Promise<void> {
    if (template === undefined) return;
    for (const slot of slots) {
      const target = template.installTarget(deviceComponentOf(slot));
      if (target === undefined) continue;
      await this.pushJournalEntry(machineId, {
        device: slot,
        facet: 'firmware',
        cause: 'template',
        provenance: `template ${template.id} applied by the operator`,
        fingerprint: await fingerprintIntent(slot, `template ${template.id}`, target),
        content: { kind: 'none' },
        version: target,
        when: at,
      });
    }
  }

  private async recordDetection(
    entity: { id: string; devices: DetectedDevices; updatedAt: string },
    detections: readonly DetectionInput[],
  ): Promise<DetectionChange[]> {
    const changes: DetectionChange[] = [];
    const detectedAt = this.timestamp();
    let sawPerEsc = false;
    let sawCollectiveEsc = false;
    for (const { device, version, source, firmwareName } of detections) {
      if (device === 'esc') sawCollectiveEsc = true;
      else if (escIndexOf(device) !== undefined) sawPerEsc = true;
      const previous = entity.devices[device]?.version;
      if (previous !== version) {
        changes.push({
          device,
          component: deviceComponentOf(device),
          ...(previous !== undefined ? { previousVersion: previous } : {}),
          version,
        });
      }
      entity.devices[device] = {
        version,
        source,
        detectedAt,
        ...(firmwareName !== undefined ? { firmwareName } : {}),
      };
      // OBSERVED DRIFT. A reading that differs from the newest journal entry
      // for this device's firmware gets a `cause: 'observed'` entry — that is
      // how "somebody else's tool was here" becomes visible in the history.
      // The newest entry ALREADY SAYING this version is the skip that keeps
      // heliup's own writes from reading as drift: the write entry names the
      // version it put on, and the re-detect that confirms it appends nothing.
      // `remembered` is the wire shim's marker, not a reading, and is never
      // drift evidence.
      if (source === 'remembered') continue;
      const latestFirmware = newestJournalEntry(this.doc.journal, entity.id, device, 'firmware');
      // Lua suites (`sd`) are journalled under the `packages` facet rather than
      // `firmware`; consider the newer of the two so a completed sync does not
      // trigger a spurious observed-drift entry.
      const latestPackages =
        device === 'sd' ? newestJournalEntry(this.doc.journal, entity.id, device, 'packages') : undefined;
      const newest =
        latestPackages !== undefined &&
        (latestFirmware === undefined || latestPackages.when >= latestFirmware.when)
          ? latestPackages
          : latestFirmware;
      if (newest?.version === version) continue;
      const differsFromRecord = previous !== undefined && previous !== version;
      const differsFromJournal = newest?.version !== undefined && newest.version !== version;
      if (differsFromRecord || differsFromJournal) {
        await this.pushJournalEntry(entity.id, {
          device,
          facet: 'firmware',
          cause: 'observed',
          provenance:
            `a re-detect read ${version}` +
            (previous !== undefined
              ? ` where heliup’s record said ${previous}`
              : ' which the journal did not expect'),
          fingerprint: await fingerprintVersionReading(device, version),
          content: { kind: 'none' },
          version,
          when: detectedAt,
        });
      }
    }
    if (sawPerEsc && !sawCollectiveEsc) {
      reconcileCollectiveEsc(entity.devices, detectedAt);
    }
    entity.updatedAt = detectedAt;
    await this.persist();
    return changes;
  }
}

/**
 * Keep the collective `esc` record consistent with per-ESC readings (`esc-0`,
 * `esc-1`, …): present only when every known per-ESC reading agrees on the
 * version, and deleted whenever they disagree so no stale collective version
 * can contradict them.
 */
function reconcileCollectiveEsc(devices: DetectedDevices, detectedAt: string): void {
  const perEsc: DetectedDevice[] = [];
  for (const [id, reading] of Object.entries(devices)) {
    if (escIndexOf(id) !== undefined && reading !== undefined) perEsc.push(reading);
  }
  if (perEsc.length === 0) return;
  const versions = new Set(perEsc.map((r) => r.version));
  if (versions.size !== 1) {
    delete devices.esc;
    return;
  }
  const [onlyVersion] = [...versions];
  if (onlyVersion === undefined) return;
  const names = new Set(perEsc.map((r) => r.firmwareName?.trim() ?? ''));
  const [onlyName] = [...names];
  const sharedName = names.size === 1 && onlyName !== undefined && onlyName !== '' ? onlyName : undefined;
  const sources = new Set(perEsc.map((r) => r.source));
  const [onlySource] = [...sources];
  const source: DetectionSource = sources.size === 1 && onlySource !== undefined ? onlySource : 'msp';
  devices.esc = {
    version: onlyVersion,
    source,
    detectedAt,
    ...(sharedName !== undefined ? { firmwareName: sharedName } : {}),
  };
}
