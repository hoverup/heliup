// SPDX-License-Identifier: GPL-3.0-only

import type { DfuDeviceInfo, DfuDownloadOptions, DfuTransport } from '@heliup/core';
import {
  DfuError,
  Stm32Dfuse,
  type DfuseControlPort,
  type DfuseSetup,
} from './stm32Dfuse.js';

/** The STM32 ROM bootloader's USB identity, `STM32 BOOTLOADER` in a chooser. */
export const ST_DFU_VENDOR_ID = 0x0483;
export const ST_DFU_PRODUCT_ID = 0xdf11;
export const ST_DFU_INTERFACE = 0;

/**
 * Minimal platform USB device contract shared by WebUSB (`USBDevice`) and
 * node-usb's WebUSB layer (`NodeUsbDeviceLike`).
 *
 * Keeping the lifecycle (`open`/`close`/`selectConfiguration`/`claimInterface`/
 * `releaseInterface`) alongside the two-call {@link DfuseControlPort} lets both
 * hosts share one {@link DfuTransport} implementation instead of duplicating
 * the connect/disconnect/download/leave sequence.
 */
export interface DfuseUsbDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly serialNumber?: string;
  /** WebUSB reports `null` before a configuration is selected. */
  readonly configuration?: unknown;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  releaseInterface(interfaceNumber: number): Promise<void>;
  readonly controlPort: DfuseControlPort;
}

/** Platform-neutral result of a USB control IN transfer. */
export interface DfuseRawInResult {
  readonly status?: string;
  readonly data?: DataView;
}

/** Platform-neutral result of a USB control OUT transfer. */
export interface DfuseRawOutResult {
  readonly status?: string;
}

/**
 * Build a {@link DfuseControlPort} from platform `controlTransferIn` /
 * `controlTransferOut` callbacks with uniform status checking and error types.
 */
export function createDfuseControlPort<TOut>(adapter: {
  controlTransferIn(setup: DfuseSetup, length: number): Promise<DfuseRawInResult>;
  controlTransferOut(setup: DfuseSetup, data: TOut): Promise<DfuseRawOutResult>;
  encodeOutData(data?: Uint8Array): TOut;
}): DfuseControlPort {
  return {
    async controlTransferIn(setup, length) {
      const result = await adapter.controlTransferIn(setup, length);
      if (result.status !== 'ok' || result.data === undefined) {
        throw new DfuError('transfer', `IN request ${setup.request} ${result.status ?? 'failed'}`);
      }
      return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
    },
    async controlTransferOut(setup, data) {
      const result = await adapter.controlTransferOut(setup, adapter.encodeOutData(data));
      if (result.status !== undefined && result.status !== 'ok') {
        throw new DfuError('transfer', `OUT request ${setup.request} ${result.status}`);
      }
    },
  };
}

export interface Stm32DfuseTransportOptions {
  /** USB interface number (default `0`). */
  readonly interfaceNumber?: number;
  /** Fallback only — the device's own `wTransferSize` wins. */
  readonly transferSize?: number;
  /**
   * Erase the whole chip rather than just the image's sectors. Defaults to
   * true: heliup's restore path assumes the config sectors were wiped.
   */
  readonly eraseAll?: boolean;
  /** Injectable clock for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onLog?: (message: string) => void;
  /** Optional platform error decorator (e.g. WebUSB WinUSB/udev access hint). */
  readonly mapConnectError?: (error: unknown) => unknown;
}

/**
 * Shared {@link DfuTransport} implementation driving {@link Stm32Dfuse} over a
 * platform {@link DfuseUsbDevice}.
 *
 * Flash model: erase EVERY sector (sector by sector — the DfuSe mass-erase
 * command is never sent), then write the image at its start address.
 */
export class Stm32DfuseTransport implements DfuTransport {
  private readonly engine: Stm32Dfuse;
  private readonly interfaceNumber: number;
  private readonly eraseAll: boolean;
  private readonly mapConnectError: ((error: unknown) => unknown) | undefined;
  private lastStartAddress = 0x08000000;

  constructor(
    private readonly device: DfuseUsbDevice,
    options: Stm32DfuseTransportOptions = {},
  ) {
    this.interfaceNumber = options.interfaceNumber ?? ST_DFU_INTERFACE;
    this.eraseAll = options.eraseAll ?? true;
    this.mapConnectError = options.mapConnectError;
    this.engine = new Stm32Dfuse(device.controlPort, {
      interfaceNumber: this.interfaceNumber,
      ...(options.transferSize !== undefined ? { transferSize: options.transferSize } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    });
  }

  async connect(): Promise<DfuDeviceInfo> {
    try {
      await this.device.open();
      if (this.device.configuration == null) await this.device.selectConfiguration(1);
      await this.device.claimInterface(this.interfaceNumber);
    } catch (error) {
      throw this.mapConnectError !== undefined ? this.mapConnectError(error) : error;
    }
    // Read the chip's own memory map and transfer size, and get the state
    // machine to dfuIDLE — a bootloader left in an error or mid-download state
    // by an interrupted flash is the NORMAL case for the recovery door.
    await this.engine.readChipInfo();
    await this.engine.clearStatus();
    return {
      vendorId: this.device.vendorId,
      productId: this.device.productId,
      ...(this.device.serialNumber !== undefined ? { serial: this.device.serialNumber } : {}),
    };
  }

  async disconnect(): Promise<void> {
    try {
      await this.device.releaseInterface(this.interfaceNumber);
    } catch {
      // The device typically drops off USB after manifestation.
    }
    try {
      await this.device.close();
    } catch {
      // Same — a vanished device cannot be closed.
    }
  }

  async download(image: Uint8Array, options?: DfuDownloadOptions): Promise<void> {
    const startAddress = options?.startAddress ?? 0x08000000;
    this.lastStartAddress = startAddress;
    await this.engine.download(image, {
      startAddress,
      eraseAll: this.eraseAll,
      ...(options?.onProgress !== undefined
        ? {
            onProgress: (bytesTransferred: number, totalBytes: number) => {
              options.onProgress?.({ bytesTransferred, totalBytes });
            },
          }
        : {}),
    });
  }

  async leaveDfu(): Promise<void> {
    try {
      await this.engine.leave(this.lastStartAddress);
    } catch {
      // An error here usually means the device already rebooted — success.
    }
  }
}
