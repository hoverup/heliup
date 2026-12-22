// SPDX-License-Identifier: GPL-3.0-only

/**
 * STM32 DFU flashing transport, shaped after WebUSB DFU implementations.
 * "download" is DFU's term for host-to-device transfer. The real WebUSB
 * implementation arrives with milestone M2; mocks implement this today.
 */

export interface DfuDeviceInfo {
  readonly vendorId: number;
  readonly productId: number;
  readonly serial?: string;
}

export interface DfuProgress {
  readonly bytesTransferred: number;
  readonly totalBytes: number;
}

export interface DfuDownloadOptions {
  readonly onProgress?: (progress: DfuProgress) => void;
  /** Flash base address for the image; STM32 application flash is 0x08000000. */
  readonly startAddress?: number;
}

export interface DfuTransport {
  connect(): Promise<DfuDeviceInfo>;
  disconnect(): Promise<void>;
  download(image: Uint8Array, options?: DfuDownloadOptions): Promise<void>;
  /** Reboot out of DFU mode into the freshly flashed firmware. */
  leaveDfu(): Promise<void>;
}
