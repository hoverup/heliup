// SPDX-License-Identifier: GPL-3.0-only

/**
 * heliup's HOST implementations for node — the three interfaces `@heliup/core`
 * and `@heliup/flows` deliberately do not implement.
 *
 * The browser shell implements the same three against Web Serial, IndexedDB and
 * a vendored artifact directory. Nothing above this package knows which host it
 * is running on, and that is the property that made a CLI possible at all:
 * `detectAircraft`, `planUpgrade` and `buildDeviceTree` are the same code on
 * both, so the two surfaces cannot come to describe one helicopter differently.
 *
 * GPL-3.0 because it depends on `@heliup/flows`.
 *
 * ## `DfuTransport` IS HERE NOW, and the order of proof inverted
 *
 * This header used to say the transport's absence was the point: libusb was a
 * native dependency heliup would not take on for the one operation nobody had
 * proved on hardware. The owner inverted that on 2026-08-07 — the terminal is
 * HOW the DfuSe rework gets proved, because a terminal session can be driven,
 * watched and transcribed end to end. `NodeDfuTransport` (`dfu.ts`) is the
 * node binding for the transcribed engine in `@heliup/upstream`; it reaches
 * the bus through node-usb's WebUSB layer precisely so it stays a
 * line-for-line mirror of the browser's `webdfu.ts` rather than a second,
 * novel binding. What this package still deliberately lacks is any flash
 * SEQUENCING: `heliup run` and `heliup recover` drive the same flows the
 * browser drives, and a command that starts to look like a flash sequence is
 * the third door.
 */

export {
  DEFAULT_BAUD_RATE,
  NodeSerialTransport,
  SerialPortListError,
  listSerialPorts,
  openSerialPort,
  type NodeSerialPortLike,
  type OpenSerialOptions,
  type SerialPortCandidate,
} from './serial.js';
export {
  artifactCachePath,
  registryPath,
  resolveHome,
  type HomeEnvironment,
} from './home.js';
export { HomeLockedError, lockPath, withHomeLock, type LockOptions } from './lock.js';
export { JsonFileRegistryStore, RegistryFileUnreadableError } from './registryStore.js';
export {
  artifactCache,
  artifactFileName,
  type ArtifactCache,
  type ArtifactCacheOptions,
} from './artifacts.js';
export { NodeSdVolume, SdVolumeError, openSdVolume } from './sdVolume.js';
export { EscBackupStoreError, FileEscBackupStore, escBackupsPath } from './escBackups.js';
export { ByteStoreCorruptError, FileByteStore, objectsPath } from './byteStore.js';
export {
  DfuDeviceMissingError,
  NodeDfuTransport,
  ST_DFU_PRODUCT_ID,
  ST_DFU_VENDOR_ID,
  dfuAvailable,
  findDfuDevice,
  openDfuDevice,
  waitForDfuDevice,
  type DfuDeviceSource,
  type NodeDfuOptions,
  type NodeUsbControlSetup,
  type NodeUsbDeviceLike,
  type NodeUsbInResult,
  type NodeUsbOutResult,
  type OpenDfuOptions,
  type WaitForDfuOptions,
} from './dfu.js';
export {
  loadSignedManifest,
  signManifestBytes,
  verifyManifestSignature,
  type LoadSignedManifestOptions,
  type LoadedManifest,
  type ManifestSource,
} from './signedManifest.js';
