// SPDX-License-Identifier: GPL-3.0-only

// The radio: an EdgeTX handset whose SD card carries a Rotorflight Lua suite
// that must match the flight controller's firmware generation. Everything the
// core engine needs to identify one, diff its Lua suite against a target
// release, and apply the difference without touching the pilot's own files.
//
// Re-exported from `packages/core/src/index.ts` by the caller; this barrel
// exists so that wiring is one line rather than seven.

export {
  HELIUP_DIR,
  HELIUP_RADIO_FILE,
  HELIUP_RECEIPT_FILE,
  LUA_BYTECODE_EXT,
  LUA_SOURCE_EXT,
  LUA_SUITE_COMPILED_FLAG_FILE,
  LUA_SUITE_LEGACY_DIR,
  LUA_SUITE_LEGACY_TOOL,
  LUA_SUITE_MANIFEST_ENTRY,
  LUA_SUITE_MANIFEST_FILE,
  LUA_SUITE_OWNED_DIRS,
  LUA_SUITE_OWNED_FILES,
  LUA_SUITE_SHARED_DIRS,
  LUA_VERSION_MARKERS,
  SdPathError,
  canonicalPath,
  extensionOf,
  foldPath,
  isUnderDir,
  replaceExtension,
  type LuaVersionMarker,
} from './layout.js';

export {
  DELETABLE_OWNERSHIP,
  describeObserved,
  isRead,
  isUnknown,
  mayDelete,
  type InstalledFile,
  type LuaSuiteArtifact,
  type LuaSuiteFile,
  type Observed,
  type Ownership,
} from './types.js';

export {
  MAX_WALK_DEPTH,
  bytesEqual,
  decodeText,
  digestOf,
  listDir,
  mapWithConcurrency,
  readFile,
  readTextFile,
  walkDir,
  type ListDirResult,
  type ReadFileResult,
  type WalkResult,
} from './volume.js';

export {
  parseInstallReceipt,
  readInstallReceipt,
  writeInstallReceipt,
  type LuaInstallReceipt,
  type ReceiptFile,
} from './receipt.js';

export {
  fingerprintLuaSuiteArtifact,
  inspectLuaSuite,
  isSuitePath,
  parseSuiteManifest,
  type LuaSuiteInstallation,
  type LuaVersionMarkerReading,
} from './suite.js';

export {
  LUA_SYNC_MUTATING_ACTIONS,
  LuaSyncBackupError,
  LuaSyncPlanError,
  LuaSyncRefusedError,
  applyLuaSync,
  describeLuaSyncPlan,
  luaSyncHasChanges,
  planLuaSync,
  type ApplyLuaSyncOptions,
  type LuaSyncAction,
  type LuaSyncBackup,
  type LuaSyncEntry,
  type LuaSyncFileResult,
  type LuaSyncPlan,
  type LuaSyncReport,
  type LuaSyncStatus,
  type LuaSyncWarning,
  type LuaSyncWarningCode,
  type PlanLuaSyncInput,
} from './sync.js';

export {
  ZipError,
  crc32,
  luaSuiteArtifactFromZip,
  readZip,
  type LuaSuiteArtifactOptions,
  type ZipEntry,
} from './zip.js';

export { FatSdVolume, type FatOp, type FatSdVolumeOptions } from './mockVolume.js';

export {
  RADIO_BACKUP_DIRS,
  collectRadioBackup,
  type CollectRadioBackupOptions,
  type RadioBackupCollection,
  type RadioBackupFileEntry,
} from './backup.js';

/**
 * Radio state — the pilot's own work, whose source of truth is the RADIO and
 * not upstream, so backup/restore is the only coherent pair of operations.
 */
export {
  RADIO_STATE_DIRS,
  RADIO_STATE_EXCLUDED,
  backupRadioState,
  describeRadioRestore,
  isRadioStatePath,
  planRadioRestore,
  type RadioRestorePlan,
  type RadioRestoreStep,
  type RadioRestoreVerdict,
  type RadioStateBackup,
  type RadioStateFile,
} from './state.js';
