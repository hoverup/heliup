// SPDX-License-Identifier: GPL-3.0-only

// heliup's ORCHESTRATION: the operations, in order, with the safety rules that
// make each one reversible.
//
// `@heliup/core` knows what a plan is and how to apply one; `@heliup/upstream`
// knows how to talk to an AM32 ESC and an ExpressLRS receiver. Neither knows
// that a flash is snapshot → mass erase → write → restore, that a job refuses
// to start what it cannot finish, or that an ESC write reads the pack at the
// moment it enters passthrough. That is what is here.
//
// Nothing in this package touches the DOM, `navigator`, IndexedDB or the File
// System Access API. Every question an operator has to answer arrives as a
// CALLBACK — `confirm`, `choose`, `pick` — because a browser's yes is a
// `<dialog>` and a CLI's yes is a TTY prompt, and the flow must not care which.
// GPL-3.0 because it depends on `@heliup/upstream`.

// Detection: what is on the cable, and the settings snapshot that precedes
// every write to a flight controller.
export {
  captureSettingsSnapshot,
  detectAircraft,
  detectedVersionsOf,
  firmwareProvenanceNote,
  hexDump,
  localBuildNote,
  type DetectResult,
  type RawMspRead,
} from './detect.js';
export { detectAircraftSession, type DetectFlowInput } from './flows/detect.js';

// Artifacts: the integrity claim, made once for every host. WHERE the bytes
// live is the host's business (`ArtifactLocator`); whether they are the pinned
// bytes is not.
export {
  ArtifactIntegrityError,
  ArtifactMissingError,
  fetchVerifiedArtifact,
  sha256Hex,
  type ArtifactFetch,
  type ArtifactLocator,
} from './flash/artifacts.js';

// Naming a board that would not name itself: rank the pinned configs against
// its own pin map, offer only full matches, and let the operator confirm.
export {
  confirmedBoardSource,
  rankBoardCandidates,
  stripBoardIdentityLines,
  type BoardCandidate,
  type BoardChoiceRequest,
} from './flash/boardChoice.js';

// Flashing a flight controller: snapshot and drop to DFU in ONE CLI session,
// write, then replay the dump. Plus the board-configuration gate every path to
// `flashImage` goes through.
export {
  applyBoardConfig,
  boardConfigSourceFor,
  completeRestore,
  flashImage,
  planRestoreMigrations,
  prepareArtifact,
  recoveryBoardConfigSource,
  restoreSettings,
  snapshotAndEnterBootloader,
  type BoardConfigSource,
  type UnnamedBoard,
  type PrepareArtifactOptions,
  type PrepareFirmwareOptions,
  type RestoreMigrationPlan,
} from './flash/flashFlow.js';

// The ESC and the receiver, reached through the FC.
export {
  hasFlightBattery,
  probeBatteryState,
  type ProbeBatteryStateOptions,
} from './battery.js';
export {
  EscBackupMismatchError,
  am32TimingAdvanceDegrees,
  describeEsc,
  am32ArtifactDetail,
  enterPassthroughSamplingPack,
  escReadingsFrom,
  escReadingsWithFingerprints,
  escSettingLines,
  formatAm32Setting,
  probeAircraftEsc,
  readEscFirmware,
  resolvePinnedEscImage,
  restoreAircraftEsc,
  restoreAircraftEscSettings,
  scanAircraftEscs,
  updateAircraftEsc,
  type EscFirmwareRead,
  type EscProbeOutcome,
  type EscScanOutcome,
  type EscUpdateOutcome,
  type EscWriteJournal,
  type ResolvePinnedEscImageInput,
  type ResolvePinnedEscImageResult,
} from './esc.js';
export {
  fcBuildFingerprint,
  isSelfReboot,
  resolveCrsfVersion,
  rxReadingFrom,
  rxScanLines,
  scanAircraftRx,
  supportsPassthroughDtrReboot,
  type RxScanOutcome,
  type UsbRebootTiming,
} from './rx.js';
export {
  autoScanEscsIfPowered,
  readArmedState,
  type AutoScanEscsInput,
  type AutoScanEscsOutcome,
  type EscDiscoveryStatus,
} from './flows/autoScanEscs.js';
export {
  autoScanRxIfCompatible,
  type AutoScanRxInput,
  type AutoScanRxOutcome,
  type RxDiscoveryStatus,
} from './flows/autoScanRx.js';

// Per-device adapters, which is how `applyPlan` reaches real hardware.
export {
  EscDeviceAdapter,
  FcDeviceAdapter,
  heliupAdapters,
  planRestoresFcSettings,
  type ActionAwareAdapter,
  type AppLink,
  type EscAdapterOptions,
  type FcAdapterOptions,
  type HeliupAdapterInput,
  type HeliupAdapters,
  type JobProgressEvent,
  type LogFn,
  type ProgressFn,
  type ProgressPhase,
} from './adapters/index.js';
export { MockOwnedLink, seedEscFlash } from './adapters/mockLink.js';

// A JOB: one helicopter moved to a known-good set of versions, or back to a
// snapshot, as a unit. The panel that paints it is the host's.
export {
  JobBlockedError,
  describeJobReport,
  jobBlockers,
  jobCosts,
  jobCostsFor,
  runJob,
  startAircraftJob,
  startRollbackJob,
  stepEvidence,
  withNotes,
  type AircraftJobInput,
  type EscJobImage,
  type JobBlocker,
  type JobBlockerCode,
  type JobConfirmRequest,
  type RollbackJobInput,
  type RunJobOptions,
  type StepEvidence,
} from './flows/job.js';
// RUNNING one: the platform-free half of what used to be the browser's job
// panel — narrow to the ticks, show the closure, build the adapters, carry the
// arming gate onto the report. Both hosts drive this; neither has a second copy.
// Servo centres: hold every servo at centre, move one, save — holds always released.
export {
  SERVO_CENTRE_WINDOW_US,
  ServoCentreSession,
  type ServoCentreState,
} from './flows/servoCentre.js';
// Flashing an ExpressLRS receiver through the FC, in one passthrough session.
export {
  ReceiverFlashIncomplete,
  ReceiverFlashRefusal,
  flashAircraftReceiver,
  type ReceiverFlashFacts,
  type ReceiverFlashOptions,
  type ReceiverFlashOutcome,
} from './flows/rxFlash.js';
// Scanning and flashing an ExpressLRS internal TX module over EdgeTX USB passthrough.
export {
  EDGETX_CLI_FPUT_MAX,
  EDGETX_PASSTHROUGH_BAUD,
  EdgeTxCliVolumeError,
  EdgeTxSerialSdVolume,
  HELIUP_RADIO_MARKER_DIR,
  HELIUP_RADIO_MARKER_PATTERN,
  parseHeliupRadioMarker,
  probeEdgeTxCli,
  probeEdgeTxFileAccess,
  readEdgeTxRadioMarker,
  rebootEdgeTxToDfu,
  type EdgeTxCliVolumeOptions,
  type EdgeTxProbeOptions,
} from '@heliup/upstream';
export {
  RadioTxFlashIncomplete,
  RadioTxFlashRefusal,
  flashRadioTxOverPassthrough,
  scanRadioTxOverPassthrough,
  type FlashRadioTxOptions,
  type RadioTxFlashFacts,
  type RadioTxFlashOutcome,
  type ScanRadioTxOptions,
  type ScanRadioTxOutcome,
} from './flows/txFlash.js';
export {
  NO_DFU_ON_THIS_HOST,
  createJobRunner,
  type JobRunner,
  type JobRunnerOptions,
  type RejectionDecision,
  type RejectionRequest,
} from './flows/jobRunner.js';
export {
  installedFirmwareSha256Map,
  jobIsRunning,
  jobOf,
  planAircraftJob,
  planOnTheTable,
  planRollbackJob,
  selectionOnTheTable,
  type JobNote,
  type JobPhase,
  type JobPlan,
  type PlanJobInput,
  // Aliased: `flows/job.ts` has a `RollbackJobInput` of its own — one takes an
  // `AircraftSession`, this one takes a `DetectResult` — and they were told
  // apart by their module until both arrived at one index.
  type RollbackJobInput as PlanRollbackJobInput,
} from './state/job.js';

// The link, which has exactly one owner, and the session state that outlives a
// single detection.
export {
  INITIAL_LINK,
  canOperate,
  linkReducer,
  mayAutoReconnect,
  needsReplug,
  type LinkEvent,
  type LinkPhase,
  type LinkState,
} from './state/link.js';
export { LinkSession, type OwnedLink, type SessionListener } from './state/session.js';
export {
  AircraftSession,
  LIVE_BATTERY_MAX_AGE_MS,
  type LiveReadings,
  type RememberedReadings,
} from './state/aircraftSession.js';
export {
  RestoreGate,
  describeNoGate,
  isRestoreGate,
  type NoGateReason,
} from './state/restoreGate.js';

// An operator's own build: the same recoverable path as a manifest flash, with
// the aircraft marked so no later snapshot claims to be stock.
export {
  LocalBuildError,
  MIN_FIRMWARE_BYTES,
  STM32_FLASH_BASE,
  describeLocalBuild,
  flashLocalBuild,
  readLocalBuild,
  type FlashLocalBuildOptions,
  type FlashLocalBuildResult,
  type LocalBuildImage,
} from './flows/localBuild.js';
// A board ALREADY in DFU — what a failed flash leaves. No snapshot step (a
// dead board has nothing to ask); the same `applyBoardConfig` gate as every
// other way an FC image gets written.
export {
  RecoveryCancelledError,
  RecoveryIncompleteError,
  describeRecovery,
  recoverBoardInDfu,
  type RecoverDfuOptions,
  type RecoveryImage,
  type RecoverySnapshotOffer,
} from './flows/recoverDfu.js';
export {
  describeBuild,
  explainNoBuild,
  isBuildImage,
  matchesTarget,
  pickBuild,
  type BuildCandidate,
  type BuildChoice,
  type PickBuildInput,
} from './flows/buildDirectory.js';

// The library's import flow: file → library (classed, hashed). The bytes
// decide the class where they can, the operator is asked where they cannot,
// and a positive contradiction is refused whoever asserts it. Classification
// is knowledge, never a verdict — a flash still goes through the same gates.
export {
  LibraryClassifyError,
  classContradiction,
  sniffFirmwareImage,
  versionFromImageFileName,
  type ImageLayout,
  type SniffedImage,
} from './library/classify.js';
export {
  LibraryImportRefusedError,
  importFirmwareFile,
  type AskClassQuestion,
  type ImportFirmwareInput,
  type ImportedFirmware,
} from './library/importFile.js';

// The radio: its card, its EdgeTX firmware, its Lua suite, and its
// device-source-of-truth state.
export {
  NotARadioCardError,
  describeRadioMount,
  mountRadio,
  type MountRadioInput,
  type RadioMount,
} from './flows/radio.js';
export {
  RADIO_BACKUP_FORMAT,
  RadioBackupFormatError,
  backupRadioToFile,
  parseRadioBackupFile,
  restoreRadioFromFile,
  type RadioBackupFile,
  type RestoreRadioOutcome,
} from './flows/radioState.js';
export {
  backupRadioSdCard,
  type BackupRadioSdCardInput,
  type RadioSdBackupResult,
} from './flows/radioBackup.js';
export {
  LUA_SUITE_TARGET,
  LuaSyncUnavailableError,
  fetchLuaSuite,
  syncConfirmationLines,
  syncRadioSuite,
  type LuaSyncOutcome,
  type SyncRadioSuiteInput,
} from './flows/luaSync.js';
export {
  EdgeTxRadioUnknownError,
  describePlacementFailure,
  edgeTxFirmwareFileName,
  placeEdgeTxFirmware,
  placementLines,
  type EdgeTxPlacementOutcome,
  type PlaceEdgeTxFirmwareInput,
} from './flows/edgetxFirmware.js';
export {
  flashRadioEdgeTx,
  type EdgeTxFlashBundle,
  type EdgeTxFlashFacts,
  type EdgeTxFlashOutcome,
  type FlashRadioEdgeTxInput,
} from './flows/edgetxFlash.js';

// Importing somebody else's `diff all`, which is untrusted input.
export {
  exportFileBody,
  exportFileName,
  importBlocker,
  importNote,
  importedVersions,
  reviewImport,
  type ImportCandidate,
} from './config/importExport.js';

// Persistence the flows depend on, as INTERFACES. The implementations are the
// host's: the browser's are IndexedDB and live in `app/src/registry/`.
export {
  describeAge,
  type DeviceReadingsStore,
  type ReadingProvenance,
  type StoredDeviceReadings,
} from './registry/deviceReadings.js';
export type { EscBackupStore, StoredEscBackup } from './registry/escBackups.js';
export {
  EscBackupJournalError,
  JournalEscBackupStore,
  type JournalEscBackupStoreOptions,
} from './registry/journalEscBackups.js';

// The aircraft on the cable, as the view models every surface reads. Pure
// derivations: the device tree the rail, the cards and the all-fields page are
// three views of, and the flight pack.
export {
  aircraftPack,
  aircraftTree,
  packHeldFor,
  type AircraftPackInput,
} from './ui/aircraft.js';
// The everything-page's input, assembled once. A second copy of "every field
// heliup holds" is exactly the drift that page exists to catch.
export {
  ESC_SETTING_OFFSETS,
  aircraftFields,
  type AircraftFieldsInput,
} from './ui/fields.js';
// What a flow hands a screen. Pure data — a cost, a job's progress —
// so a package with no DOM can still say "this writes to hardware".
export type { ActionCost } from './ui/actions.js';
export { confirmLines, totalCosts, type CostTotal, type JobProgress } from './ui/job.js';
