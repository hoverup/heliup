// SPDX-License-Identifier: GPL-3.0-only

// Device layers TRANSCRIBED FROM UPSTREAM PROJECTS.
//
// Everything here is a derived work of somebody else's GPL source — the AM32
// configurator and bootloader, ExpressLRS, esptool, EdgeTX, and Rotorflight's
// own tooling — so it is not heliup's to relicense. `@heliup/core` is heliup's
// own engine and depends on none of it. The licence boundary is the package
// boundary: this package depends on core, so an import the other way would be
// a cycle and `tsc` refuses it.

// Reaching the ESC and the receiver through the FC: scanning, and the AM32
// 4-way protocol layer above `FourWayClient` (which stays in core).
export {
  PASSTHROUGH_SETTLE_MS,
  SERIAL_PASSTHROUGH_SETTLE_MS,
  readElrsOverRawLink,
  scanElrsViaCli,
  scanEscs,
  summariseEscVersions,
  type ElrsScanOptions,
  type ElrsScanResult,
  type EscScanEntry,
  type EscScanOptions,
  type EscScanResult,
} from './passthrough/scan.js';
export {
  AM32_EEPROM_FIELD,
  AM32_EEPROM_LAYOUT,
  AM32_LAYOUT_SIZE,
  AM32_MCU_VARIANTS,
  AM32_NAME_SIZE,
  AM32_WRITE_BLOCK,
  am32EepromLayoutFromSchema,
  am32HighlightFields,
  am32TimingAdvanceDegrees,
  flashAm32,
  formatAm32Setting,
  type Am32EepromFieldSpec,
  type Am32EepromFormat,
  type Am32EepromSchema,
  type Am32FlashResult,
  parseAm32DeviceInfo,
  parseAm32Name,
  am32VersionFromSettings,
  parseAm32Settings,
  parseAm32SettingsMap,
  readAm32Firmware,
  readAm32Info,
  verifyAm32,
  type Am32DeviceInfo,
  type Am32FlashOptions,
  type Am32FlashProgress,
  type Am32Info,
  type Am32McuVariant,
  type Am32ReadProgress,
  type Am32Settings,
  type Am32ReadOptions,
} from './passthrough/am32.js';
export {
  Am32PlanError,
  describeAm32Plan,
  planAm32Flash,
  type Am32FlashPlan,
} from './passthrough/am32Plan.js';
export {
  Am32ProbeError,
  findBlankEscPages,
  probeEscWrite,
  type Am32ProbeInput,
  type Am32ProbeResult,
} from './passthrough/am32Probe.js';
export {
  Am32SettingsError,
  checkAm32SettingsPage,
  readAm32SettingsPage,
  restoreAm32Settings,
  type Am32SettingsRestoreResult,
  type RestoreAm32SettingsInput,
} from './passthrough/am32Settings.js';
export {
  Am32BackupError,
  Am32BatteryError,
  Am32ImageAddressError,
  MCU_FLASH_BASE,
  Am32NotConfirmedError,
  Am32SettingsEditError,
  type Am32SettingsEdit,
  type Am32SettingsEditOutcome,
  updateEscFirmware,
  type Am32Backup,
  type Am32UpdateInput,
  type Am32UpdateResult,
} from './passthrough/am32Update.js';

// ExpressLRS: the CRSF wire protocol, the ESP8285 ROM loader, and the flash.
export {
  CRSF_ADDRESS,
  CRSF_ELRS_SERIAL_NUMBER,
  CRSF_EXTENDED_TYPE_MIN,
  CRSF_FRAMETYPE,
  CRSF_MAX_FRAME_LENGTH,
  CRSF_MIN_FRAME_LENGTH,
  CRSF_START_BYTES,
  CRSF_SYNC_BYTE,
  CrsfParser,
  CrsfTimeoutError,
  crc8Crsf,
  decodeCrsfFrame,
  encodeCrsfDevicePing,
  encodeCrsfFrame,
  formatCrsfSoftwareVersion,
  isElrsDeviceInfo,
  isExtendedFrameType,
  parseCrsfDeviceInfo,
  pingElrsDevice,
  type CrsfDeviceInfo,
  type CrsfFrame,
  type CrsfParserOptions,
  type CrsfPingOptions,
  type EncodeCrsfFrameOptions,
} from './passthrough/crsf.js';
export {
  ESP_CMD,
  ESP_FLASH_SECTOR_SIZE,
  ESP_FLASH_WRITE_SIZE,
  ESP_SYNC_TIMEOUT_MS,
  EspError,
  EspLoader,
  SlipParser,
  esp8266EraseSize,
  espChecksum,
  slipEncode,
  type EspLoaderOptions,
  type EspResponse,
} from './passthrough/esp.js';
export {
  ELRS_BOOTLOADER_BAUD,
  ELRS_CHIP_TYPE_ESP82,
  ELRS_TRAINING_SETTLE_MS,
  ElrsBootloaderSequenceError,
  ELRS_CRSF_BAUD,
  ElrsUnboundImageError,
  ESP_ROM_TRAINING_SEQUENCE,
  elrsBootloaderFrame,
  enterElrsBootloader,
  ElrsWriteError,
  assertElrsImageConfigured,
  flashElrsOverRawLink,
  flashElrsReceiver,
  prepareElrsImage,
  requestElrsBootloader,
  type ElrsBootloaderEntry,
  type ElrsBootloaderRequestOptions,
  type ElrsIdentityChoice,
  type PrepareElrsImageInput,
  type ElrsFlashOptions,
  type ElrsPassthroughOptions,
  type ElrsWriteOutcome,
} from './passthrough/elrs.js';
export {
  ESP8266_CHIP_MAGIC,
  ESP8266_EFUSE_REGS,
  ESP_CHIP_DETECT_MAGIC_REG,
  esp8266ChipDescription,
  esp8266MacFromEfuses,
  enterElrsPassthroughViaCli,
  formatMac,
  probeElrsBootloader,
  type ElrsProbeOptions,
  type ElrsProbeResult,
} from './passthrough/elrsProbe.js';
export {
  EDGETX_CLI_BAUD,
  EDGETX_PASSTHROUGH_BAUD,
  EDGETX_PASSTHROUGH_SETTLE_MS,
  HELIUP_RADIO_MARKER_DIR,
  HELIUP_RADIO_MARKER_PATTERN,
  enterEdgeTxPassthrough,
  enterElrsTxBootloader,
  flashEsp32Parts,
  parseHeliupRadioMarker,
  probeEdgeTxCli,
  readEdgeTxRadioMarker,
  readElrsTxOverPassthrough,
  rebootEdgeTxToDfu,
  scanElrsTxOverPassthrough,
  type EdgeTxPassthroughOptions,
  type EdgeTxProbeOptions,
  type ElrsTxScanResult,
  type FlashEsp32PartsOptions,
  type FlashEsp32PartsOutcome,
} from './passthrough/edgetxPassthrough.js';

// Mock devices for the far side of a passthrough hand-over.
export {
  MockCrsfDevice,
  MockEspDevice,
  MockFourWayDevice,
  type MockCrsfOptions,
  type MockEspOptions,
  type MockFourWayOptions,
} from './passthrough/mockDevices.js';

// Firmware images: ExpressLRS option blocks, ESP image layout, AM32 artifact
// naming, and Rotorflight's spliced-in board custom defaults.
export {
  ELRS_UID_LENGTH,
  ElrsOptionsError,
  appendElrsOptions,
  carryElrsOptions,
  deriveElrsUid,
  readElrsNames,
  readElrsOptions,
  type AppendOptionsInput,
  type ElrsOptions,
} from './flash/elrsOptions.js';
export {
  ESP32_FLASH_OFFSETS,
  ElrsReleaseError,
  elrsReceiverImageFromRelease,
  elrsReceiverTargetsNamed,
  elrsReleaseTargets,
  elrsTxImageFromRelease,
  elrsTxPartsFromRelease,
  elrsTxTargetsNamed,
  type ElrsFlashPart,
  type ElrsReceiverImage,
  type ElrsReceiverImageInput,
  type ElrsRegulatoryDomain,
  type ElrsTargetEntry,
  type ElrsTargetMatch,
  type ElrsTxImage,
  type ElrsTxImageInput,
  type ElrsTxParts,
} from './flash/elrsRelease.js';
export {
  ELRS_DEVICENAME_SIZE,
  ELRS_HARDWARE_OFFSET,
  ELRS_HARDWARE_SIZE,
  ELRS_OPTIONS_OFFSET,
  ELRS_OPTIONS_SIZE,
  ELRS_PRODUCTNAME_SIZE,
  ELRS_TARGET_NAME_MAGIC,
  EspImageError,
  findEspTargetNames,
  findFirmwareEnd,
  type FirmwareEnd,
} from './flash/espImage.js';
export {
  Am32ArtifactError,
  am32ArtifactFor,
  type Am32ArtifactRef,
} from './flash/am32Artifact.js';
export {
  EDGETX_STM32_FLASH_BASE,
  EdgeTxFirmwareError,
  assertEdgeTxVectorTable,
  extractEdgeTxFirmware,
  parseEdgeTxFwIndex,
  type EdgeTxFirmwareSegment,
  type EdgeTxFlashImage,
  type EdgeTxTargetEntry,
} from './flash/edgetxRelease.js';

// STM32 DfuSe flashing engine, transcribed from the Rotorflight Configurator's
// `stm32usbdfu.js` after heliup's spec-derived mass-erase driver dropped a real
// board off the bus mid-erase — see the module header. The mock models that
// exact failure, so a driver that polls a busy bootloader fails its tests.
export {
  DFUSE_CMD,
  DFU_REQUEST,
  DFU_STATE,
  DFU_STATUS_NAMES,
  DfuError,
  Stm32Dfuse,
  parseDfuseDescriptor,
  type DfuStatus,
  type DfuseChipInfo,
  type DfuseControlPort,
  type DfuseDownloadOptions,
  type DfuseMemory,
  type DfuseSector,
  type DfuseSetup,
  type Stm32DfuseOptions,
} from './flash/stm32Dfuse.js';
export {
  ST_DFU_INTERFACE,
  ST_DFU_PRODUCT_ID,
  ST_DFU_VENDOR_ID,
  Stm32DfuseTransport,
  createDfuseControlPort,
  type DfuseRawInResult,
  type DfuseRawOutResult,
  type DfuseUsbDevice,
  type Stm32DfuseTransportOptions,
} from './flash/stm32DfuseTransport.js';
export { MockStm32Dfuse, type MockStm32DfuseOptions } from './flash/mockStm32Dfuse.js';
export {
  CUSTOM_DEFAULTS_POINTER_ADDRESS,
  CUSTOM_DEFAULTS_PREFIX,
  CustomDefaultsError,
  boardConfigKey,
  buildCustomDefaults,
  customDefaultsPresent,
  insertCustomDefaults,
  readCustomDefaultsRegion,
  type BoardConfigHeader,
  type CustomDefaultsRegion,
} from './flash/customDefaults.js';

// Settings migration between Rotorflight firmware versions.
export {
  MigrationRulesError,
  migrationsResolved,
  parseMigrationRules,
  parseSetLine,
  planMigrations,
  type MigrationAction,
  type MigrationRule,
  type PlanMigrationsInput,
  type Resolution,
  type ResolutionStatus,
} from './migrate/rules.js';

// The EdgeTX handset: its SD card layout, and its firmware images with the two
// install routes a radio can have. See `docs/edgetx.md`.
export {
  EDGETX_BOARD_NAMES,
  EDGETX_COLOR_ONLY_DIRS,
  EDGETX_RADIO_SETTINGS_FILE,
  EDGETX_ROOT_DIRS,
  EDGETX_SDCARD_VERSION_FILE,
} from './radio/edgetxCard.js';
export {
  ensureRadioIdentity,
  inspectRadioSdCard,
  parseRadioIdentityFile,
  parseSdContentVersion,
  readYamlTopLevelScalar,
  type EdgeTxBoard,
  type EnsureRadioIdentityOptions,
  type RadioIdentityFile,
  type RadioIdentityResult,
  type RadioSdCard,
} from './radio/sdcard.js';
export {
  EdgeTxCliSession,
  afterEdgeTxEcho,
  concatBytes,
  hasEdgeTxPrompt,
  stripCliFraming,
  type EdgeTxCliCommandOptions,
  type EdgeTxCliProbeOptions,
  type EdgeTxCliSessionOptions,
  type EdgeTxProbeMatch,
} from './radio/edgetxCliSession.js';
export {
  EDGETX_CLI_FPUT_MAX,
  EdgeTxCliVolumeError,
  EdgeTxSerialSdVolume,
  probeEdgeTxFileAccess,
  type EdgeTxCliVolumeOptions,
} from './radio/edgetxCliVolume.js';
export * from './radio/edgetx.js';
