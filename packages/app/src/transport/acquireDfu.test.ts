// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

/**
 * THE ONE WAY EVERY FLASH REACHES THE BOOTLOADER, and until now it had no test.
 *
 * Its three routes are not a convenience ladder — they are the fix for a real
 * bench failure. A plan run captures `diff all`, reboots the FC to DFU and waits
 * for it to re-enumerate, which is minutes past the click that started it, so
 * the bare `requestDevice()` every flash path shipped died with
 *
 *     Must be handling a user gesture to show a permission request
 *
 * on a step whose image, plan and pre-flash snapshot were all fine. The order
 * below is what makes the common case unattended and the uncommon case
 * survivable, and each rung is here because skipping it is a bug somebody hit.
 */

import { describe, expect, it } from 'vitest';
import {
  DFU_DRIVER_HINT,
  acquireDfuTransport,
  withDfuAccessHint,
  type DfuAcquisition,
} from './acquireDfu.js';

const BOOTLOADER = { vendorId: 0x0483, productId: 0xdf11 } as unknown as USBDevice;

function mount(): HTMLElement {
  const parent = document.createElement('div');
  document.body.append(parent);
  return parent;
}

const click = (root: HTMLElement, label: string): void => {
  const button = [...root.querySelectorAll('button')].find((b) => b.textContent === label);
  if (button === undefined) throw new Error(`no button labelled ${label}`);
  button.click();
};

/** Everything absent, so a test only says what it is about. */
function deps(overrides: Partial<DfuAcquisition>): DfuAcquisition {
  return {
    hasUsb: () => true,
    authorized: async () => undefined,
    choose: async () => {
      throw new Error('the chooser must not be reached in this test');
    },
    activationIsLive: () => false,
    ...overrides,
  };
}

describe('acquireDfuTransport', () => {
  it('uses an already-authorized bootloader, with no chooser and no button', async () => {
    // `getDevices()` needs no gesture at all, which is what makes a second
    // flash on the same machine unattended. Skipping this rung would put a
    // prompt in front of an operator who has already granted access.
    const parent = mount();
    let chose = false;
    const transport = await acquireDfuTransport(
      'entering DFU',
      () => {},
      deps({
        authorized: async () => BOOTLOADER,
        choose: async () => {
          chose = true;
          return BOOTLOADER;
        },
        gestureParent: parent,
      }),
    );

    expect(transport).toBeDefined();
    expect(chose).toBe(false);
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it('shows the chooser directly while the click is still warm', async () => {
    // The `onFlashConnect` case. Asking for a SECOND click when the first is
    // still live is a worse experience than the bug this exists to fix.
    const parent = mount();
    let chose = 0;
    const transport = await acquireDfuTransport(
      'entering DFU',
      () => {},
      deps({
        activationIsLive: () => true,
        choose: async () => {
          chose += 1;
          return BOOTLOADER;
        },
        gestureParent: parent,
      }),
    );

    expect(transport).toBeDefined();
    expect(chose).toBe(1);
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it('calls the chooser as the FIRST statement of the borrowed click', async () => {
    // The whole point of route 3. Asserting only "it was called" would still
    // pass if the call happened a turn later, which is exactly the bug —
    // `requestDevice()` is refused unless it reaches the browser while the
    // activation is live. So this asserts it had ALREADY happened by the time
    // `click()` returned.
    const parent = mount();
    let calledDuringClick = false;
    const pending = acquireDfuTransport(
      'entering DFU',
      () => {},
      deps({
        choose: async () => {
          calledDuringClick = true;
          return BOOTLOADER;
        },
        gestureParent: parent,
      }),
    );
    // Let the `authorized()` await settle so the panel is on screen.
    await Promise.resolve();
    await Promise.resolve();

    expect(parent.querySelector('.dialog')).not.toBeNull();
    click(parent, 'Choose the bootloader…');
    expect(calledDuringClick).toBe(true); // no awaits in between

    await expect(pending).resolves.toBeDefined();
  });

  it('says nothing has been erased, because the aircraft is dark while it waits', async () => {
    // The FC is sitting in its bootloader with its existing firmware intact. An
    // operator who cannot tell reads the safe answer as the dangerous one.
    const parent = mount();
    void acquireDfuTransport('entering DFU', () => {}, deps({ gestureParent: parent }));
    await Promise.resolve();
    await Promise.resolve();

    const card = parent.querySelector('.dialog-card');
    expect(card?.textContent).toContain('Nothing has been erased');
    expect(card?.textContent).toContain('0483:df11');
  });

  it('re-throws a dismissed chooser instead of prompting again', async () => {
    // A `NotFoundError` is the operator saying no. Falling through to the
    // gesture panel would ask them to say no twice.
    const parent = mount();
    const declined = new DOMException('No device selected.', 'NotFoundError');
    await expect(
      acquireDfuTransport(
        'entering DFU',
        () => {},
        deps({
          activationIsLive: () => true,
          choose: async () => {
            throw declined;
          },
          gestureParent: parent,
        }),
      ),
    ).rejects.toBe(declined);
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it('falls back to a fresh gesture when the warm click is refused for any other reason', async () => {
    const parent = mount();
    const said: string[] = [];
    let attempts = 0;
    const pending = acquireDfuTransport(
      'entering DFU',
      (message) => said.push(message),
      deps({
        activationIsLive: () => true,
        choose: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('Must be handling a user gesture');
          return BOOTLOADER;
        },
        gestureParent: parent,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    click(parent, 'Choose the bootloader…');
    await expect(pending).resolves.toBeDefined();
    expect(attempts).toBe(2);
    expect(said.some((line) => line.includes('asking for a fresh one'))).toBe(true);
  });

  it('reports a declined gesture as "nothing was written", not as a failed flash', async () => {
    // Declining is a decision. "apply failed" over a helicopter in DFU implies
    // the flash went wrong; it did not start.
    const parent = mount();
    const pending = acquireDfuTransport('entering DFU', () => {}, deps({ gestureParent: parent }));
    await Promise.resolve();
    await Promise.resolve();

    click(parent, 'Cancel');
    await expect(pending).rejects.toThrow(/nothing was written/);
    await expect(pending).rejects.toThrow(/existing firmware intact/);
  });

  it('refuses a browser with no WebUSB before it touches anything', async () => {
    await expect(
      acquireDfuTransport('entering DFU', () => {}, deps({ hasUsb: () => false })),
    ).rejects.toThrow(/does not expose WebUSB/);
  });

  it('appends Windows WinUSB / Zadig and Linux udev hints on SecurityError without losing the error class', async () => {
    const failure = new DOMException('Access denied.', 'SecurityError');
    await expect(
      acquireDfuTransport(
        'entering DFU',
        () => {},
        deps({
          activationIsLive: () => true,
          choose: async () => {
            throw failure;
          },
        }),
      ),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof DOMException &&
        error.name === 'SecurityError' &&
        error.message.includes('Access denied.') &&
        error.message.includes('Zadig') &&
        error.message.includes('ImpulseRC Driver Fixer') &&
        error.message.includes('WinUSB') &&
        error.message.includes('STM32 BOOTLOADER') &&
        error.message.includes('0483:df11') &&
        error.message.includes('udev')
      );
    });
  });

  it('appends the driver hint inside the gesture fallback when claiming fails', async () => {
    const parent = mount();
    const pending = acquireDfuTransport(
      'entering DFU',
      () => {},
      deps({
        choose: async () => {
          throw new DOMException('Unable to claim interface.', 'NetworkError');
        },
        gestureParent: parent,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    click(parent, 'Choose the bootloader…');
    await expect(pending).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof DOMException &&
        error.name === 'NetworkError' &&
        error.message.includes('Unable to claim interface.') &&
        error.message.includes(DFU_DRIVER_HINT)
      );
    });
  });
});

describe('withDfuAccessHint', () => {
  it('formats Error instances matching claim/access messages and leaves unrelated errors alone', () => {
    const claimError = new Error('Unable to claim interface 0');
    const hinted = withDfuAccessHint(claimError);
    expect(hinted).toBeInstanceOf(Error);
    expect(hinted.name).toBe('Error');
    expect(hinted.message).toContain('Unable to claim interface 0');
    expect(hinted.message).toContain('0483:df11');
    expect(withDfuAccessHint(hinted)).toBe(hinted);

    const unrelated = new Error('Something else');
    expect(withDfuAccessHint(unrelated)).toBe(unrelated);
  });
});
