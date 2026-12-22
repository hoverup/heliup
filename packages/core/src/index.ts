// SPDX-License-Identifier: GPL-3.0-only

// Devices and components
export {
  AIRCRAFT_DEVICES,
  COMPONENT_IDS,
  DEVICE_COMPONENT,
  DEVICE_KINDS,
  AIRCRAFT_COMPONENTS,
  RADIO_COMPONENTS,
  RADIO_DEVICES,
  AIRCRAFT_DEVICE_IDS,
  RADIO_DEVICE_IDS,
  deviceComponentOf,
  deviceKindOf,
  escIndexOf,
  isComponentId,
  isDeviceId,
  type AircraftDeviceId,
  type ComponentId,
  type DeviceId,
  type DeviceKind,
  type RadioDeviceId,
} from './devices.js';

// Version parsing and ranges
export {
  VersionParseError,
  compareVersions,
  formatVersion,
  isExactVersion,
  parseVersion,
  tryParseVersion,
  type Version,
} from './version/version.js';
export {
  RangeParseError,
  parseRange,
  satisfies,
  tryParseRange,
  type Comparator,
  type ComparatorOp,
  type VersionRange,
} from './version/range.js';

// Compatibility manifest
export type {
  ArtifactRef,
  Channel,
  ComponentArtifacts,
  ComponentReleases,
  Baseline,
  EscSettingsBundle,
  Manifest,
  ManifestReleases,
  Preset,
  VersionSpec,
} from './manifest/types.js';
export { isBrowserFetchable } from './manifest/browserFetch.js';
export { escSettingsFor } from './manifest/escSettings.js';
export { ManifestError, parseManifest, type ManifestIssue } from './manifest/parse.js';
export {
  ResolvedManifest,
  ResolvedBaseline,
  UnknownBaselineError,
  evaluateBaseline,
  evaluateSharedComponent,
  findManifestVersionBySha256,
  loadManifest,
  type EvaluateBaselineOptions,
  type ComponentEvaluation,
  type ComponentStatus,
  type BaselineEvaluation,
  type SharedComponentConflict,
  type SharedComponentEvaluation,
} from './manifest/resolve.js';
export { pinnedAm32For, type PinnedArtifact } from './manifest/pinned.js';
export { pemToSpkiBytes, verifyManifestSignatureAsync } from './manifest/verify.js';

// Device registry
export {
  appliedIntentOf,
  componentVersionsOf,
  emptyRegistryDoc,
  intentFor,
  type Aircraft,
  type DesiredIntent,
  type DetectedDevice,
  type DetectedDevices,
  type DetectionSource,
  type DeviceIntent,
  type DeviceIntents,
  type DevicePin,
  type DevicePins,
  type ElrsDomain,
  type ElrsFleetDefaults,
  type LibraryIntent,
  type LocalBuildRecord,
  type PinnedIntent,
  type Radio,
  type RadioAircraftLink,
  type RegistryDoc,
  type SettingsSnapshot,
  type SnapshotOrigin,
  type TemplateApplication,
} from './registry/types.js';
export { MemoryRegistryStore, type RegistryStore } from './registry/store.js';

// The journal: one append-only history per device per facet, content-addressed.
// Nothing in it is ever edited or dropped; snapshots, ESC backups and install
// records are entries in it, and the old stores read through. See
// `journal/types.ts` for the argument.
export {
  JOURNAL_FACETS,
  MemoryByteStore,
  emptyJournalDoc,
  journalEntriesFor,
  journalStatesFor,
  journalTextOf,
  newestJournalEntry,
  type ByteStore,
  type JournalAppend,
  type JournalCause,
  type JournalContent,
  type JournalContentInput,
  type JournalDoc,
  type JournalEntry,
  type JournalEscBackupMeta,
  type JournalFacet,
  type JournalFilter,
  type JournalSnapshotMeta,
  type JournalState,
  type MachineJournalEntry,
} from './journal/index.js';
export {
  Registry,
  UnknownEntityError,
  type AddSnapshotInput,
  type DetectionChange,
  type DetectionInput,
  type LibraryAddInput,
  type LibraryAddResult,
  type RegistryOptions,
  type UpsertAircraftInput,
  type UpsertRadioInput,
} from './registry/registry.js';

// The library: every image heliup can write, in one classed index. Manifest
// artifacts are a live VIEW of the manifest (never stored); operator files and
// promoted backups live in the index with their bytes in the host's ByteStore.
// See `library/types.ts` for the argument.
export {
  emptyLibraryDoc,
  libraryClassKey,
  libraryEntriesForClass,
  libraryEntriesOf,
  libraryEntryByHash,
  libraryView,
  manifestLibraryEntries,
  sameLibraryClass,
  type LibraryClass,
  type LibraryDoc,
  type LibraryEntry,
  type LibraryFilter,
  type LibraryProvenance,
} from './library/index.js';

// Plan / apply
export {
  planHasChanges,
  type ActionKind,
  type Plan,
  type PlanAction,
  type PlanWarning,
  type PlanWarningCode,
} from './plan/types.js';
export {
  planRollback,
  planUpgrade,
  baselineInstalling,
  type PlanAircraftInput,
  type PlanDeviceReading,
  type PlanRadioInput,
  type PlanRollbackOptions,
  type PlanUpgradeOptions,
} from './plan/planner.js';
export {
  actionDirection,
  planGoesBackwards,
  versionDirection,
  type WriteDirection,
} from './plan/direction.js';
export {
  escRestoreAction,
  escRestoreId,
  withRestores,
  type EscRestoreIntent,
  type EscRestoreWhat,
} from './plan/restore.js';
export {
  applyPlan,
  type ActionResult,
  type ActionStatus,
  type ApplyHooks,
  type ApplyOptions,
  type ApplyReport,
} from './plan/executor.js';

// Adapters
export { adapterFor } from './adapters/types.js';
export type {
  AdapterFor,
  AdapterSet,
  ApplyContext,
  BackupArtifact,
  DetectedVersion,
  DeviceAdapter,
} from './adapters/types.js';
export { MockDeviceAdapter, type MockAdapterOptions } from './adapters/mock.js';
/*
 * `Am32PassthroughAdapter` / `ElrsRxPassthroughAdapter` were exported here and
 * are deleted. They were a `DeviceAdapter` pair for the ESC and the receiver,
 * written before the app had adapters of its own, and they had ZERO callers —
 * the app drives `EscDeviceAdapter` (`app/src/adapters/esc.ts`) instead.
 *
 * Deleted rather than left as a spare, because they were not a smaller version
 * of the app's adapter — they were a version WITHOUT its safety properties.
 * `EscDeviceAdapter` samples the flight pack at the moment it enters
 * passthrough and refuses a write below the cell floor, fixes one `escIndex`
 * per instance so a two-ESC plan cannot back up and flash the same motor twice,
 * and reconnects the link between steps. The pair here did none of that. Dead
 * code that merely does nothing is a maintenance cost; dead code that looks
 * like the live path and silently omits its gate is a trap.
 */

// Passthrough: reaching the ESC and receiver through the FC
export {
  MSP_SET_PASSTHROUGH,
  PASSTHROUGH,
  PassthroughError,
  SERIAL_FUNCTION,
  enterEsc4Way,
  enterSerialPassthrough,
} from './passthrough/msp.js';
export {
  FOURWAY_ACK,
  FOURWAY_CMD,
  FOURWAY_MODE,
  FOURWAY_RETRY_DELAYS_MS,
  FourWayClient,
  FourWayError,
  FourWayHostParser,
  FourWayParser,
  FourWayTimeoutError,
  crc16Xmodem,
  encodeFourWayFrame,
  type FourWayClientOptions,
  type FourWayFrame,
  type FourWayHostFrame,
} from './passthrough/fourway.js';

// Radio: the EdgeTX handset's SD card and its Lua suite
export { baselineDescribing, baselineDescribingAircraft } from './manifest/describes.js';
export { describeSubset, subsetPlan, type PlanSubset } from './plan/subset.js';
// Servo centres: hold a servo at its centre and move that centre, Rotorflight 4.6.
export {
  MSP_SERVO,
  SERVO_CENTER_MAX,
  SERVO_CENTER_MIN,
  SERVO_OVERRIDE_OFF,
  ServoConfigError,
  encodeServoCenter,
  encodeServoOverride,
  parseServoConfigurations,
  type ServoConfig,
} from './msp/servo.js';
// Rotorflight 4.6 ties the accelerometer "calibrated" mark to the board's uid.
export {
  accCalibrationKey,
  rekeyAccCalibration,
  uidMemoryBytes,
  usesAccCalibrationKey,
  type AccRekeyResult,
} from './cli/accCalibration.js';
export * from './radio/index.js';

// Transports
export {
  TransportClosedError,
  type SerialTransport,
  type Unsubscribe,
} from './transport/serial.js';
export type {
  DfuDeviceInfo,
  DfuDownloadOptions,
  DfuProgress,
  DfuTransport,
} from './transport/dfu.js';
export type { SdEntry, SdVolume } from './transport/storage.js';
export {
  MemorySdVolume,
  MockDfuTransport,
  MockSerialTransport,
  type MockSerialOptions,
} from './transport/mock.js';

// MSP
export {
  MspStreamParser,
  asciiFromBytes,
  bytesFromAscii,
  crc8DvbS2,
  encodeMspFrame,
  readU32LE,
  writeU32LE,
  type EncodeMspOptions,
  type MspDirection,
  type MspFrame,
} from './msp/frame.js';
export {
  MSP,
  MspClient,
  MspCommandError,
  MspTimeoutError,
  LOW_CELL_VOLTAGE,
  cellVoltage,
  parseAnalog,
  parseBatteryState,
  parseBoardInfo,
  parseBuildInfo,
  readFcIdentity,
  type AnalogState,
  type BatteryState,
  type FcBoardInfo,
  type FcBuildInfo,
  type FcIdentity,
  type MspClientOptions,
} from './msp/client.js';
export {
  MockFcDevice,
  type MockFcConfig,
  type MockPassthroughDevice,
} from './msp/mockDevice.js';
export {
  CURRENT_METER_SOURCE,
  VOLTAGE_METER_SOURCE,
  currentMeterName,
  explainPackSensing,
  parseBatteryConfig,
  parseCurrentMeters,
  parseMotorTelemetry,
  parseVoltageMeters,
  readFcDiagnostics,
  voltageMeterName,
  type BatteryConfig,
  type CurrentMeterReading,
  type FcDiagnostics,
  type MotorTelemetry,
  type VoltageMeterReading,
} from './msp/diagnostics.js';

// Rotorflight CLI
export {
  CliSession,
  CliTimeoutError,
  isArmingLine,
  isBatchLine,
  type CliCommandOutcome,
  type CliSessionOptions,
  type RestoreLineError,
  type RestoreReport,
} from './cli/session.js';

// What a typed CLI line will do, decided BEFORE it is sent — default-deny, so
// a command heliup does not recognise is treated as a write.
export {
  classifyCliCommand,
  cliCommandNeedsConfirmation,
  parseCliHelp,
  type CliCommandContext,
  type CliEffect,
  type CliEnding,
  type CliVerdict,
} from './cli/command.js';

export {
  DumpParseError,
  matchDumpToAircraft,
  parseDumpMetadata,
  type DumpIdentityMatch,
  type DumpKind,
  type DumpMetadata,
} from './cli/dump.js';
export {
  copySettingsDump,
  type CopySettingsRefusal,
  type CopySettingsResult,
} from './cli/copySettings.js';
export {
  headerMcuTarget,
  parseResourceAssignments,
  scoreBoardConfig,
  type BoardConfigScore,
  type ResourceAssignment,
} from './cli/boardMatch.js';

// Fingerprints: a real identity for every managed thing.
//
// Version strings are what a device SAYS; these are what it IS. The argument is
// the source-of-truth table — anything whose SOT is the device cannot be
// re-fetched, so there is no reference copy a version could be checked against,
// and most device-SOT state (a configuration, a settings page, an edited
// script) has no version in the first place. See `fingerprint/types.ts`.
export {
  FC_BUILD_COVERS,
  FC_CONFIG_COVERS,
  FINGERPRINT_EVIDENCE_TEXT,
  FINGERPRINT_SUBJECT_LABEL,
  FIRMWARE_IMAGE_COVERS,
  INTENT_COVERS,
  LUA_SUITE_COVERS,
  RADIO_USER_DATA_COVERS,
  VERSIONS_RECORD_COVERS,
  VERSION_READING_COVERS,
  compareFingerprints,
  describeFingerprint,
  escApplicationFingerprint,
  fingerprintEscSettings,
  fingerprintFcBuild,
  fingerprintIntent,
  fingerprintLuaFile,
  fingerprintLuaSuite,
  fingerprintRadioUserData,
  fingerprintSettingsDump,
  fingerprintVersionReading,
  fingerprintVersionsRecord,
  firmwareImageFingerprint,
  normaliseSettingsDump,
  sha256Hex,
  sha256HexOfText,
  shortFingerprint,
  type FcBuildIdentity,
  type Fingerprint,
  type FingerprintComparison,
  type FingerprintEvidence,
  type FingerprintSubject,
} from './fingerprint/index.js';

// Firmware images
export { errorMessage, formatBytes, sleep, slugify } from './util.js';
export { md5, md5Hex } from './crypto/md5.js';
export {
  HexParseError,
  decodeFirmwareImage,
  flattenSegments,
  isIntelHexBytes,
  parseIntelHex,
  totalSize,
  type DecodeFirmwareImageOptions,
  type DecodedFirmwareImage,
  type FlatImage,
  type HexSegment,
} from './flash/intelHex.js';


// View models: the fleet, an aircraft and a radio as things a screen can draw.
//
// Pure functions over manifest and registry data — no DOM, no transport — so
// they belong beside the resolver rather than inside a browser shell. `judge`
// answers the same question `evaluateBaseline` does one level down; a CLI needs
// it as much as the web app does.
export type { Am32Info, Am32Settings, CrsfDeviceInfo } from './view/readings.js';
// WHAT A FAILURE MAY SAY ON A DEVICE: short on the row, in full in the log.
export {
  DEVICE_SUMMARY_MAX,
  faultDetail,
  faultSummary,
} from './view/fault.js';
export {
  STATUS_SEVERITY,
  STATUS_TEXT,
  appliedPin,
  buildDeviceTree,
  intendedText,
  fingerprintDetail,
  isFingerprintDetail,
  judge,
  worstStatus,
  // Aliased: `DeviceKind` is already the name of the HARDWARE kinds in
  // `devices.ts`, and this is the kind of NODE a device tree draws (it has
  // `aircraft` and `radio-root`, which are not devices at all). The two were
  // told apart by their module inside the app; from one index they need
  // different names.
  type DeviceKind as DeviceNodeKind,
  type DeviceDetail,
  type DeviceNode,
  type DeviceStatus,
  type DeviceTreeInput,
  type DeviceVerdict,
  type DotSeverity,
  type EscReading,
  type ReadingProvenance,
  type RxReading,
} from './view/devices.js';
export {
  buildFleet,
  buildRadioTree,
  describeSource,
  type BuildFleetInput,
  type Fleet,
  type FleetEntry,
  type FleetEntryKind,
} from './view/fleet.js';
export {
  IDENTITY_EVIDENCE_TEXT,
  IDENTITY_EVIDENCE_WORD,
  artifactMark,
  describeIdentity,
  fingerprintMark,
  identityMarks,
  revisionMark,
  type IdentityEvidence,
  type IdentityMark,
} from './view/identity.js';
export {
  PACK_DOT_SEVERITY,
  describePack,
  packGauge,
  type PackGauge,
  type PackInput,
  type PackKind,
  type PackRegion,
  type PackSample,
  type PackSeverity,
} from './view/pack.js';
export {
  allFields,
  allFieldsAsText,
  fingerprintRow,
  hexDump,
  type AllFieldsInput,
  type FieldGroup,
  type FieldRow,
} from './view/allFields.js';
export { COMPONENT_LABEL, defaultAircraftName, humaniseBoardName } from './view/naming.js';
export {
  deviceLabel,
  facetLabel,
  firmwareFamilyLabel,
  formatVersionWithHash,
  journalEventDescription,
  normalizeDisplayVersion,
  type JournalEventDescriptionOptions,
} from './view/vocabulary.js';
