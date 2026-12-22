// SPDX-License-Identifier: GPL-3.0-only

/**
 * `DfuTransport` over libusb for the STM32 ROM bootloader (DfuSe) — the
 * terminal's counterpart of the browser's `webdfu.ts`.
 *
 * THE PROTOCOL LIVES IN `@heliup/upstream` (`flash/stm32Dfuse.ts`), transcribed
 * from the Rotorflight Configurator's `stm32usbdfu.js`. This file is only the
 * node binding: find/open/claim/release the device and adapt its two
 * control-transfer calls to the engine's port interface. Keep it that way;
 * protocol behaviour added here is protocol behaviour the transcription cannot
 * vouch for.
 *
 * ## Why the `usb` package's WebUSB layer, not raw libusb
 *
 * node-usb ships a WebUSB-compatible API over libusb, and the browser binding
 * already consumes exactly that API — so going through it keeps this file a
 * line-for-line mirror of `webdfu.ts` rather than a second, novel binding.
 * Two bindings that differ only in how a device is FOUND can be compared by
 * eye; one that also re-derives bmRequestType composition and result mapping
 * cannot. The engine underneath is the same transcribed bytes either way.
 *
 * ## The device is injected, and that is deliberate
 *
 * The class takes a {@link NodeUsbDeviceLike} rather than enumerating devices
 * itself, so its behaviour can be tested against a fake with no hardware and
 * no libusb. {@link findDfuDevice} / {@link openDfuDevice} /
 * {@link waitForDfuDevice} are the thin functions that reach the real bus;
 * they are the only place in heliup that imports `usb`, and the import is
 * dynamic for the same reason serialport's is — a command that never touches
 * a bootloader must not fail to start because a native binding is missing.
 */

import { sleep as defaultSleep, type DfuTransport } from '@heliup/core';
import {
  DfuError,
  ST_DFU_INTERFACE,
  ST_DFU_PRODUCT_ID,
  ST_DFU_VENDOR_ID,
  Stm32DfuseTransport,
  createDfuseControlPort,
  type DfuseUsbDevice,
} from '@heliup/upstream';

export { DfuError, ST_DFU_PRODUCT_ID, ST_DFU_VENDOR_ID };

/**
 * Per-transfer timeout handed to libusb, and it must be LONG.
 *
 * First guessed at 5 s on the theory that no individual control transfer
 * blocks long once the engine waits out busy windows host-side. The real
 * F405 ROM refuted that within one sector: a GETSTATUS that lands anywhere
 * near a sector erase is NAKed for the REMAINDER of the erase — the ROM
 * stalls while flash is busy — and libusb answered the 5 s ceiling by
 * CANCELLING the transfer mid-rung, which ended a real recovery at
 * `erasing 12 sector(s)…` with the board (safely, per-sector) half-erased.
 * The transcription's own host, `chrome.usb`, runs these transfers with NO
 * timeout at all: being stalled by the device IS the flow control. This
 * bound exists only to detect a device that fell off the bus, so it merely
 * has to exceed the longest legitimate stall — a 128 KB sector erase, worst
 * case low-voltage, is seconds; a minute is nowhere near any busy window
 * heliup can produce, since the mass-erase command is never sent.
 */
const DFU_TRANSFER_TIMEOUT_MS = 60_000;

/** Waiting for a rebooting flight controller to reappear as a bootloader. */
const DFU_WAIT_TIMEOUT_MS = 30_000;
const DFU_WAIT_POLL_MS = 400;

/**
 * The part of node-usb's WebUSB `USBDevice` this transport actually uses.
 *
 * Written out rather than imported so the transport can be driven by a fake in
 * tests, and so a change in the package's surface shows up here as a compile
 * error in one adapter function rather than as drift spread through the class.
 * The shapes are the W3C WebUSB ones — which is the point (see the header).
 */
export interface NodeUsbControlSetup {
  readonly requestType: 'class' | 'standard';
  readonly recipient: 'interface' | 'device';
  readonly request: number;
  readonly value: number;
  readonly index: number;
}

export interface NodeUsbInResult {
  readonly data?: DataView;
  readonly status?: string;
}

export interface NodeUsbOutResult {
  readonly status?: string;
}

export interface NodeUsbDeviceLike {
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
  /**
   * The third parameter is node-usb's EXTENSION of the W3C signature, and it
   * is the ONLY timeout that governs a control transfer: the WebUSB class's
   * `deviceTimeout` option never reaches them, and their per-call default is
   * 1000 ms — measured on the bench as a cancel ~1064 ms into a 128 KB
   * sector erase's bus stall, three runs in a row.
   */
  controlTransferIn(
    setup: NodeUsbControlSetup,
    length: number,
    timeoutMs?: number,
  ): Promise<NodeUsbInResult>;
  controlTransferOut(
    setup: NodeUsbControlSetup,
    data?: ArrayBufferView,
    timeoutMs?: number,
  ): Promise<NodeUsbOutResult>;
}

/** Adapt a `NodeUsbDeviceLike` to the shared {@link DfuseUsbDevice} contract. */
function dfuseDeviceOf(device: NodeUsbDeviceLike): DfuseUsbDevice {
  const setupOf = (setup: {
    readonly requestType: 'class' | 'standard';
    readonly recipient: 'interface' | 'device';
    readonly request: number;
    readonly value: number;
    readonly index: number;
  }): NodeUsbControlSetup => ({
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
    controlPort: createDfuseControlPort<ArrayBufferView>({
      // The per-call timeout is the one that counts — see NodeUsbDeviceLike.
      // Long, because the ROM stalls the bus for the remainder of a sector
      // erase when a poll lands inside it, and being stalled by the device IS
      // the flow control (chrome.usb runs these with no timeout at all).
      controlTransferIn: (setup, length) =>
        device.controlTransferIn(setupOf(setup), length, DFU_TRANSFER_TIMEOUT_MS),
      controlTransferOut: (setup, data) =>
        device.controlTransferOut(setupOf(setup), data, DFU_TRANSFER_TIMEOUT_MS),
      // A data-less request gets an EMPTY view, never `undefined`: node-usb v3's
      // WebUSB layer crashes on an absent argument (CLRSTATUS and zero-length DNLOAD).
      encodeOutData: (data) =>
        data !== undefined && data.length > 0 ? data.slice() : new Uint8Array(0),
    }),
  };
}

export interface NodeDfuOptions {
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

export class NodeDfuTransport extends Stm32DfuseTransport implements DfuTransport {
  constructor(device: NodeUsbDeviceLike, options: NodeDfuOptions = {}) {
    super(dfuseDeviceOf(device), {
      interfaceNumber: ST_DFU_INTERFACE,
      ...(options.transferSize !== undefined ? { transferSize: options.transferSize } : {}),
      ...(options.eraseAll !== undefined ? { eraseAll: options.eraseAll } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    });
  }
}

/**
 * No STM32 bootloader on the bus when one was needed.
 *
 * The remedy differs by how the operator got here, so the two entry points
 * write their own sentences; what is shared is that this is a statement about
 * the BUS, not about the board — an F405 with no firmware is silent on USB
 * and perfectly recoverable.
 */
export class DfuDeviceMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DfuDeviceMissingError';
  }
}

/** How the real bus is reached; injectable so tests need no libusb. */
export interface DfuDeviceSource {
  list(): Promise<readonly NodeUsbDeviceLike[]>;
}

/**
 * Whether the native `usb` module loads on this host at all.
 *
 * Probed BEFORE a job is allowed to carry an FC flash, so a missing prebuild
 * becomes the `NO_DFU_ON_THIS_HOST` blocker computed up front — never a throw
 * at the one moment the aircraft is erased and unreachable in its bootloader.
 */
export async function dfuAvailable(): Promise<boolean> {
  try {
    await import('usb');
    return true;
  } catch {
    return false;
  }
}

/**
 * The ONE place `usb` is imported for real work, and it is imported
 * dynamically: the package carries a native binding, and a command that never
 * touches a bootloader (`fleet`, `plan`, `snapshot list`) must not fail to
 * start because the prebuild for this platform is missing.
 */
async function libusbSource(): Promise<DfuDeviceSource> {
  const { WebUSB } = await import('usb');
  const webusb = new WebUSB({ allowAllDevices: true, deviceTimeout: DFU_TRANSFER_TIMEOUT_MS });
  return {
    // The one cast in this file: node-usb's `UsbDevice` implements the W3C
    // USBDevice surface this interface is a structural subset of, but its
    // declarations reach for ambient WebUSB types this package does not load.
    list: async () => (await webusb.getDevices()) as unknown as readonly NodeUsbDeviceLike[],
  };
}

export async function findDfuDevice(
  source?: DfuDeviceSource,
): Promise<NodeUsbDeviceLike | undefined> {
  const bus = source ?? (await libusbSource());
  const devices = await bus.list();
  return devices.find(
    (device) => device.vendorId === ST_DFU_VENDOR_ID && device.productId === ST_DFU_PRODUCT_ID,
  );
}

export interface OpenDfuOptions extends NodeDfuOptions {
  readonly source?: DfuDeviceSource;
}

/**
 * A board that is ALREADY in DFU — the recovery door's adoption.
 *
 * No waiting: either the bootloader is on the bus or the operator has a
 * physical step to do first, and polling would just delay the sentence that
 * says which.
 */
export async function openDfuDevice(options: OpenDfuOptions = {}): Promise<NodeDfuTransport> {
  const device = await findDfuDevice(options.source);
  if (device === undefined) {
    throw new DfuDeviceMissingError(
      'no STM32 DFU bootloader (0483:df11) is on the USB bus. A board that just failed a flash ' +
        'is still in DFU while it stays plugged in — do not unplug it. A dark or healthy board ' +
        'enters DFU with BOOT0 held while plugging in, WITH THE FLIGHT BATTERY DISCONNECTED: ' +
        'BOOT0 is only sampled at power-on, and a pack keeps the board powered through a USB ' +
        'replug.',
    );
  }
  return new NodeDfuTransport(device, options);
}

export interface WaitForDfuOptions extends OpenDfuOptions {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/**
 * A board that was just TOLD to reboot into DFU — the plan path's acquisition.
 *
 * The CLI `dfu` command reboots the FC out of its serial identity, the device
 * node disappears, and the bootloader enumerates a moment later; this polls
 * the bus until it does. The timeout message does not suggest replugging:
 * mid-job the board is between identities, and the honest remedy is the
 * recovery door.
 */
export async function waitForDfuDevice(options: WaitForDfuOptions = {}): Promise<NodeDfuTransport> {
  const timeoutMs = options.timeoutMs ?? DFU_WAIT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DFU_WAIT_POLL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const device = await findDfuDevice(options.source);
    if (device !== undefined) return new NodeDfuTransport(device, options);
    if (Date.now() >= deadline) {
      throw new DfuDeviceMissingError(
        `the flight controller did not come back as an STM32 DFU bootloader (0483:df11) within ` +
          `${Math.round(timeoutMs / 1000)}s of being told to reboot into it. If it is dark on ` +
          'USB, its firmware may not be running: hold BOOT0 while plugging in (flight battery ' +
          'disconnected) and run `heliup recover`.',
      );
    }
    await sleep(pollMs);
  }
}
