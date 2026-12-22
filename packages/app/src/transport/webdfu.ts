// SPDX-License-Identifier: GPL-3.0-only

import type { DfuTransport } from '@heliup/core';
import {
  DfuError,
  ST_DFU_INTERFACE,
  ST_DFU_PRODUCT_ID,
  ST_DFU_VENDOR_ID,
  Stm32DfuseTransport,
  createDfuseControlPort,
  type DfuseUsbDevice,
} from '@heliup/upstream';

/**
 * `DfuTransport` over WebUSB for the STM32 ROM bootloader (DfuSe). The FC
 * enters this mode via the CLI `dfu` command and enumerates as 0483:df11.
 *
 * THE PROTOCOL LIVES IN `@heliup/upstream` (`flash/stm32Dfuse.ts`), transcribed
 * from the Rotorflight Configurator's `stm32usbdfu.js` — see its header for the
 * bench failure that forced the transcription. This file is only the WebUSB
 * binding: open/claim/release the device and adapt its two control-transfer
 * calls to the engine's port interface. Keep it that way; protocol behaviour
 * added here is protocol behaviour the transcription cannot vouch for.
 *
 * Flash model: erase EVERY sector (sector by sector — the DfuSe mass-erase
 * command is never sent), then write the image at its start address. Erasing
 * the config sectors is intentional: heliup restores configuration from the
 * `diff all` snapshot afterwards, and the snapshot-first rule in the flash
 * flow is what makes that safe.
 */

const DFU_ACCESS_ERROR_NAMES = new Set(['SecurityError', 'NetworkError']);
const DFU_ACCESS_ERROR_MESSAGE_RE = /unable to claim interface|access denied/i;

export const DFU_DRIVER_HINT =
  'On Windows, use Zadig or the ImpulseRC Driver Fixer to bind the WinUSB driver to ' +
  '"STM32 BOOTLOADER" (0483:df11). On Linux, add a udev rule granting access to 0483:df11.';

export function isDfuAccessError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return DFU_ACCESS_ERROR_NAMES.has(error.name) || DFU_ACCESS_ERROR_MESSAGE_RE.test(error.message);
}

/**
 * Append an actionable WinUSB / udev hint when WebUSB fails to open or claim an
 * STM32 DFU interface, preserving the original error class and `name`.
 */
export function withDfuAccessHint<T>(error: T): T {
  if (!(error instanceof Error)) return error;
  if (!isDfuAccessError(error)) return error;
  if (error.message.includes('0483:df11')) return error;

  const hinted = `${error.message} — ${DFU_DRIVER_HINT}`;
  if (error instanceof DOMException) {
    return new DOMException(hinted, error.name) as T;
  }
  if (error.constructor === Error) {
    const wrapped = new Error(hinted, { cause: error });
    wrapped.name = error.name;
    return wrapped as T;
  }
  try {
    Object.defineProperty(error, 'message', {
      value: hinted,
      configurable: true,
      writable: true,
    });
    return error;
  } catch {
    const wrapped = new Error(hinted, { cause: error });
    wrapped.name = error.name;
    return wrapped as T;
  }
}

export { DfuError };

export interface WebUsbDfuOptions {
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
}

/** Adapt a WebUSB `USBDevice` to the shared {@link DfuseUsbDevice} contract. */
function dfuseDeviceOf(device: USBDevice): DfuseUsbDevice {
  const setupOf = (setup: {
    readonly requestType: 'class' | 'standard';
    readonly recipient: 'interface' | 'device';
    readonly request: number;
    readonly value: number;
    readonly index: number;
  }): USBControlTransferParameters => ({
    requestType: setup.requestType,
    recipient: setup.recipient,
    request: setup.request,
    value: setup.value,
    index: setup.index,
  });
  return {
    vendorId: device.vendorId,
    productId: device.productId,
    ...(device.serialNumber !== undefined ? { serialNumber: device.serialNumber } : {}),
    configuration: device.configuration,
    open: () => device.open(),
    close: () => device.close(),
    selectConfiguration: (configurationValue) => device.selectConfiguration(configurationValue),
    claimInterface: (interfaceNumber) => device.claimInterface(interfaceNumber),
    releaseInterface: (interfaceNumber) => device.releaseInterface(interfaceNumber),
    controlPort: createDfuseControlPort<ArrayBuffer | undefined>({
      controlTransferIn: (setup, length) => device.controlTransferIn(setupOf(setup), length),
      controlTransferOut: (setup, data) => device.controlTransferOut(setupOf(setup), data),
      encodeOutData: (data) =>
        data !== undefined && data.length > 0 ? data.slice().buffer : undefined,
    }),
  };
}

export class WebUsbDfuTransport extends Stm32DfuseTransport implements DfuTransport {
  constructor(device: USBDevice, options: WebUsbDfuOptions = {}) {
    super(dfuseDeviceOf(device), {
      interfaceNumber: ST_DFU_INTERFACE,
      ...(options.transferSize !== undefined ? { transferSize: options.transferSize } : {}),
      ...(options.eraseAll !== undefined ? { eraseAll: options.eraseAll } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
      mapConnectError: withDfuAccessHint,
    });
  }
}

export const ST_DFU_FILTER: USBDeviceFilter = {
  vendorId: ST_DFU_VENDOR_ID,
  productId: ST_DFU_PRODUCT_ID,
};

/**
 * An STM32 bootloader this origin has already been granted, if one is
 * plugged in right now — the WebUSB counterpart of `getAuthorizedPort`.
 *
 * `requestDevice()` IS the permission grant, so the first flash on a given
 * browser must show the chooser; there is no API to claim an ungranted
 * device. Afterwards `getDevices()` returns it without a dialog or a user
 * gesture, which is what makes a repeat flash one click instead of two.
 *
 * Not guaranteed, and deliberately not treated as such: Chrome keys a
 * persistent WebUSB grant on vendorId/productId **and serial number**, and
 * STM32 DFU bootloaders commonly report none — so the grant may not outlive
 * a replug. The caller must always be able to fall back to the chooser.
 */
export async function getAuthorizedDfuDevice(): Promise<USBDevice | undefined> {
  if (!('usb' in navigator)) return undefined;
  const devices = await navigator.usb.getDevices();
  return devices.find(
    (device) =>
      device.vendorId === ST_DFU_FILTER.vendorId && device.productId === ST_DFU_FILTER.productId,
  );
}
