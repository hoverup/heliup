// SPDX-License-Identifier: GPL-3.0-only

/**
 * Borrowing a user gesture back, when the one that started the work is gone.
 *
 * Some browser APIs — `navigator.usb.requestDevice()` above all — may only run
 * while a click is still "warm". Chrome calls this TRANSIENT ACTIVATION and
 * gives it about five seconds; it is not a permission check heliup can satisfy
 * by asking nicely, it is a hard refusal with no way round it from script.
 *
 * That is a problem for exactly one shape of work, and heliup is built out of
 * that shape: an operation the operator starts with one click and which then
 * takes MINUTES of hardware conversation before it discovers it needs a device
 * the browser has never been told about. A firmware flash captures `diff all`,
 * reboots the FC into DFU, waits for it to re-enumerate — and only then, long
 * past five seconds, needs the WebUSB chooser. The plan run reported
 *
 *     apply failed: Failed to execute 'requestDevice' on 'USB':
 *     Must be handling a user gesture to show a permission request.
 *
 * which reads as a flash failure and is not one: nothing was wrong with the
 * aircraft, the image, or the plan.
 *
 * The DEVICE CANNOT BE ASKED FOR EARLIER, which is what makes this its own
 * primitive rather than a matter of ordering. Pre-authorising at the click is
 * how heliup handles the ESC file picker, and it cannot work here — the DFU
 * bootloader does not exist yet at that moment. The FC is still running
 * Rotorflight and enumerates as a serial port; `0483:df11` appears only after
 * the reboot this very flow performs. So the gesture has to be a NEW one,
 * taken at the moment the need is discovered.
 *
 * Hence: put a button on screen, wait however long it takes, and call the API
 * as the first statement of the click handler.
 */

import { dialogShell } from '../app/dialog.js';

export interface GestureRequest<T> {
  /** Heading. Say what heliup needs, not what went wrong. */
  readonly title: string;
  /** Sentences of context, rendered one per line. */
  readonly body: readonly string[];
  /** The primary button's label. */
  readonly action: string;
  /**
   * The gesture-requiring call.
   *
   * Invoked as the FIRST statement of the click handler, synchronously, so the
   * activation is still live when it reaches the browser. Anything awaited
   * before it — even a fast IndexedDB read — risks spending the very thing
   * this exists to obtain, so do the preparation before calling `requestGesture`
   * and keep this to the one call that needs it.
   */
  readonly run: () => Promise<T>;
  /** Where to mount. Defaults to `document.body`. */
  readonly parent?: HTMLElement;
}

export class GestureDeclinedError extends Error {
  constructor(what: string) {
    super(`cancelled: ${what}`);
    this.name = 'GestureDeclinedError';
  }
}

/**
 * Show a prompt and run `request.run()` inside the operator's click.
 *
 * Resolves with whatever `run` returns. Rejects with {@link GestureDeclinedError}
 * if the operator cancels, or with `run`'s own error — a chooser the operator
 * dismissed throws `NotFoundError`, which is a decision and not a fault.
 *
 * The panel stays until one of those happens. There is no timeout on purpose:
 * the operator may be at the other end of the bench with a helicopter in
 * pieces, and the FC is sitting in its bootloader waiting, which costs nothing.
 */
export function requestGesture<T>(request: GestureRequest<T>): Promise<T> {
  // Deliberately NOT built on `openDialog`. That answers through
  // `<form method="dialog">`, which CLOSES the dialog on submit — and this one
  // has to stay open while `requestDevice()` runs, with the API called
  // synchronously inside the click. It shares the shell, and therefore the
  // look, and nothing else. No backdrop dismissal either: the operator is
  // being asked for the one thing that unblocks a halted flash, and a stray
  // click outside the card should not answer it.
  const { dialog, card } = dialogShell({
    title: request.title,
    ...(request.parent !== undefined ? { parent: request.parent } : {}),
  });

  for (const line of request.body) {
    const paragraph = document.createElement('p');
    paragraph.className = 'dialog-lede';
    paragraph.textContent = line;
    card.append(paragraph);
  }

  const row = document.createElement('div');
  row.className = 'dialog-actions';
  const primary = document.createElement('button');
  primary.type = 'button';
  primary.textContent = request.action;
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'secondary';
  cancel.textContent = 'Cancel';
  row.append(primary, cancel);
  card.append(row);
  primary.focus();

  return new Promise<T>((resolve, reject) => {
    const close = (): void => dialog.remove();
    primary.addEventListener('click', () => {
      // FIRST, synchronously. `run()` runs up to its own first await before
      // this handler yields, so the gesture-requiring call reaches the browser
      // while the activation is unambiguously live. Do not await anything here
      // before this line, and do not make this listener `async` — an `async`
      // listener is fine in principle but invites exactly that mistake.
      const running = request.run();
      primary.disabled = true;
      cancel.disabled = true;
      running.then(
        (value) => {
          close();
          resolve(value);
        },
        (error: unknown) => {
          close();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
    cancel.addEventListener('click', () => {
      close();
      reject(new GestureDeclinedError(request.title));
    });
  });
}
