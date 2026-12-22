// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { GestureDeclinedError, requestGesture } from './gesture.js';

const click = (root: HTMLElement, label: string): void => {
  const button = [...root.querySelectorAll('button')].find((b) => b.textContent === label);
  if (button === undefined) throw new Error(`no button labelled ${label}`);
  button.click();
};

describe('requestGesture', () => {
  it('calls the API SYNCHRONOUSLY inside the click, before yielding', async () => {
    // The whole reason this exists. `requestDevice()` is refused unless it
    // reaches the browser while the click is still warm, so anything awaited
    // between the listener firing and the call may spend the very activation
    // being borrowed. Asserting "it was called" would pass even if the call
    // happened a turn later, which is exactly the bug — so this asserts it had
    // already happened by the time `click()` returned.
    const parent = document.createElement('div');
    document.body.append(parent);
    let calledDuringClick = false;
    const pending = requestGesture({
      title: 'Pick it',
      body: [],
      action: 'Choose…',
      parent,
      run: async () => {
        calledDuringClick = true;
        return 'device';
      },
    });

    click(parent, 'Choose…');
    expect(calledDuringClick).toBe(true); // no awaits in between

    await expect(pending).resolves.toBe('device');
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it('rejects when the operator cancels, and says so as its own error', async () => {
    // Distinguishable on purpose: a caller has to be able to tell "you said
    // no" from "the hardware failed", because only one of them is a fault.
    const parent = document.createElement('div');
    document.body.append(parent);
    let ran = false;
    const pending = requestGesture({
      title: 'Pick it',
      body: [],
      action: 'Choose…',
      parent,
      run: async () => {
        ran = true;
        return 'device';
      },
    });

    click(parent, 'Cancel');

    await expect(pending).rejects.toBeInstanceOf(GestureDeclinedError);
    expect(ran).toBe(false);
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it("passes the API's own failure through, and stops asking", async () => {
    // A chooser the operator dismissed throws NotFoundError. That is a
    // decision too, and re-prompting would ask them to say no twice.
    const parent = document.createElement('div');
    document.body.append(parent);
    const pending = requestGesture({
      title: 'Pick it',
      body: [],
      action: 'Choose…',
      parent,
      run: async () => {
        throw new Error('NotFoundError: no device selected');
      },
    });

    click(parent, 'Choose…');

    await expect(pending).rejects.toThrow(/no device selected/);
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  it('says what is at stake, because the aircraft is dark while it waits', () => {
    // The panel is shown over a helicopter that has just restarted into its
    // bootloader. An operator reading it needs to know that nothing has been
    // erased yet — otherwise the safe answer looks like the dangerous one.
    const parent = document.createElement('div');
    document.body.append(parent);
    void requestGesture({
      title: 'heliup needs access to the bootloader',
      body: ['Nothing has been erased.', 'Choose the device named "STM32  BOOTLOADER".'],
      action: 'Choose the bootloader…',
      parent,
      run: async () => 'device',
    });

    const card = parent.querySelector('.dialog-card');
    expect(card?.textContent).toContain('Nothing has been erased');
    expect(card?.querySelector('h2')?.textContent).toContain('bootloader');
    // Modal for real, not merely visually: showModal() puts it in the top
    // layer and makes the rest of the document inert, which is what the
    // hand-rolled overlay this replaced could only approximate.
    expect(parent.querySelector<HTMLDialogElement>('.dialog')?.open).toBe(true);
  });
});
