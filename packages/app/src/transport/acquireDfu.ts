// SPDX-License-Identifier: GPL-3.0-only

import {
  DFU_DRIVER_HINT,
  ST_DFU_FILTER,
  WebUsbDfuTransport,
  getAuthorizedDfuDevice,
  isDfuAccessError,
  withDfuAccessHint,
} from './webdfu.js';
import { GestureDeclinedError, requestGesture } from '../ui/gesture.js';

export { DFU_DRIVER_HINT, withDfuAccessHint };

/**
 * Get hold of the DFU bootloader, whatever the browser's mood about gestures.
 *
 * ONE implementation for all three flash paths, because they differ in exactly
 * the thing that broke and nothing else. `onFlashConnect` runs inside a click
 * and has always worked; the plan run and the local-build flow are minutes
 * past theirs, and both shipped `await navigator.usb.requestDevice(...)` as a
 * bare fallback. On the bench that produced
 *
 *     apply failed: Failed to execute 'requestDevice' on 'USB':
 *     Must be handling a user gesture to show a permission request.
 *
 * on a step whose image, plan and pre-flash snapshot were all fine — reported
 * as `failed` next to `Backed up first`, which is a frightening thing to read
 * and an untrue one. The adapter's own comment already said the callback
 * "is free to put a button on screen and resolve when the operator clicks it";
 * nothing did.
 *
 * Three routes, cheapest first:
 *
 *   1. **Already authorized** — `getDevices()` needs no gesture at all, so a
 *      second flash on the same machine is unattended. Not guaranteed: Chrome
 *      keys the grant on serial number and STM32 bootloaders report none, so
 *      this can miss for reasons that have nothing to do with the operator.
 *   2. **A live click** — `navigator.userActivation.isActive` says the chooser
 *      may be shown right now, which is the `onFlashConnect` case. No extra
 *      button; asking for a second click when the first is still warm is a
 *      worse experience than the bug.
 *   3. **Ask for a fresh one** — the prompt in `ui/gesture.ts`. The FC is
 *      already sitting in its bootloader by the time this is reached, and
 *      NOTHING HAS BEEN ERASED yet, so waiting here is free and cancelling is
 *      safe. Both are said on screen, because "grant access" over a helicopter
 *      that has just gone dark is a moment to be explicit about what is at
 *      stake.
 */

/**
 * The browser facts this needs, as four functions.
 *
 * Not injected for elegance: this is the ONE path every flash reaches the
 * bootloader through and it had no test at all, because exercising it meant a
 * real `navigator.usb`. The defaults ARE the browser, so the call sites in
 * the app shell pass nothing and behave exactly as before.
 */
export interface DfuAcquisition {
  /** Does this browser expose WebUSB at all? */
  readonly hasUsb: () => boolean;
  /** A bootloader this origin already has permission for, if one is plugged in. */
  readonly authorized: () => Promise<USBDevice | undefined>;
  /** The chooser. Gesture-requiring — never called outside a live activation. */
  readonly choose: () => Promise<USBDevice>;
  /** Whether a click is still warm enough for {@link choose} to be shown. */
  readonly activationIsLive: () => boolean;
  /** Where the gesture prompt mounts. Defaults to `document.body`. */
  readonly gestureParent?: HTMLElement;
}

export const browserDfuAcquisition: DfuAcquisition = {
  hasUsb: () => 'usb' in navigator,
  authorized: getAuthorizedDfuDevice,
  choose: () => navigator.usb.requestDevice({ filters: [ST_DFU_FILTER] }),
  activationIsLive: () => navigator.userActivation?.isActive === true,
};

export async function acquireDfuTransport(
  reason: string,
  log: (message: string) => void,
  deps: DfuAcquisition = browserDfuAcquisition,
  /**
   * Replacement copy for the gesture prompt. The default speaks for the flash
   * paths, where the FC has just been SENT to DFU and nothing is erased. The
   * recovery door adopts a board that may already be half-erased, and telling
   * that operator "the firmware currently on the aircraft is untouched" would
   * be exactly the reassuring falsehood this codebase keeps paying for.
   */
  prompt?: { readonly title?: string; readonly body: readonly string[] },
  transportOptions?: { readonly eraseAll?: boolean },
): Promise<WebUsbDfuTransport> {
  if (!deps.hasUsb()) {
    throw new Error('this browser does not expose WebUSB — it cannot reach the DFU bootloader');
  }
  log(reason);
  const remembered = await deps.authorized();
  if (remembered !== undefined) {
    log('DFU device already authorized — no picker needed');
    return new WebUsbDfuTransport(remembered, transportOptions);
  }
  const choose = deps.choose;

  if (deps.activationIsLive()) {
    try {
      return new WebUsbDfuTransport(await choose(), transportOptions);
    } catch (error) {
      // A dismissed chooser is the operator's answer, not a gesture problem —
      // re-prompting would ask them to say no twice.
      if (error instanceof DOMException && error.name === 'NotFoundError') throw error;
      if (isDfuAccessError(error)) throw withDfuAccessHint(error);
      log('the browser would not show the chooser on that click — asking for a fresh one');
    }
  }

  log('waiting for you to grant access to the bootloader');
  try {
    return new WebUsbDfuTransport(
      await requestGesture({
        title: prompt?.title ?? 'heliup needs access to the bootloader',
        body: prompt?.body ?? [
          'The flight controller has restarted into its DFU bootloader, which is a NEW USB ' +
            'device as far as this browser is concerned — so it has to be picked once, by hand.',
          'Nothing has been erased. The firmware currently on the aircraft is untouched, and ' +
            'cancelling here leaves it that way; power-cycle to go back to it.',
          'Choose the device named "STM32  BOOTLOADER" (0483:df11).',
        ],
        action: 'Choose the bootloader…',
        run: choose,
        ...(deps.gestureParent !== undefined ? { parent: deps.gestureParent } : {}),
      }),
      transportOptions,
    );
  } catch (error) {
    // Declining is a decision, and the step that reports it should say what
    // state the aircraft is in rather than leaving "apply failed" to imply the
    // flash went wrong. It did not start.
    if (error instanceof GestureDeclinedError || (error instanceof DOMException && error.name === 'NotFoundError')) {
      throw new Error(
        'no bootloader was chosen, so nothing was written — the FC is sitting in DFU with its ' +
          'existing firmware intact; power-cycle it to fly, or run this again to flash',
      );
    }
    throw withDfuAccessHint(error);
  }
}
