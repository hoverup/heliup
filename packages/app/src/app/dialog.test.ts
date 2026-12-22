// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  chooseDialog,
  confirmDialog,
  elrsFlashDialog,
  openDialog,
  promptText,
} from './dialog.js';

function host(): HTMLElement {
  const parent = document.createElement('div');
  document.body.append(parent);
  return parent;
}

/** happy-dom does not submit `method="dialog"` forms on click; close by hand. */
function closeWith(parent: HTMLElement, value: string): void {
  const dialog = parent.querySelector<HTMLDialogElement>('.dialog');
  dialog?.close(value);
}

describe('openDialog', () => {
  it('shows a real modal, not a div pretending to be one', async () => {
    // showModal() is what puts it in the top layer, makes the rest of the
    // document inert and handles Escape. An overlay that merely LOOKS modal
    // can be covered by a stacking context and leaves the page interactive
    // behind it.
    const parent = host();
    const pending = openDialog({
      title: 'Flash the flight controller',
      actions: [{ label: 'Cancel', value: 'no', secondary: true }],
      onDismiss: 'no',
      parent,
    });
    const dialog = parent.querySelector<HTMLDialogElement>('.dialog');
    expect(dialog?.open).toBe(true);

    closeWith(parent, '0');
    await pending;
    expect(parent.querySelector('.dialog')).toBeNull();
  });

  /**
   * NOTHING A CONFIRMATION HAS TO STATE MAY BE BEHIND A DISCLOSURE.
   *
   * The overflow menu and the card's `+N more fields` put seldom-wanted things
   * behind a `popover` and a `<details>`. The test for that is "is this rarely
   * wanted?" — and every line of a confirmation is, by construction, the thing
   * being decided on right now. A `<details>` here would be heliup hiding the
   * consequence behind a triangle and then recording a yes.
   */
  it('states every fact in the open — no toggle, no popover, nothing folded', async () => {
    const parent = host();
    const pending = openDialog({
      title: 'Flash the flight controller',
      lede: 'Rotorflight 4.5.1 → 4.6.0.',
      detail: ['mass erase, then write 505 KiB', 'settings restored from the snapshot'],
      needs: ['props off'],
      consequence: 'The configuration sectors are erased. The snapshot is the only way back.',
      attest: 'I have checked the pack.',
      actions: [
        { label: 'Flash it', value: 'yes', writes: true },
        { label: 'Cancel', value: 'no', secondary: true },
      ],
      onDismiss: 'no',
      parent,
    });
    const dialog = parent.querySelector('.dialog');
    expect(dialog?.querySelector('details')).toBeNull();
    expect(dialog?.querySelector('[popover]')).toBeNull();
    expect(dialog?.querySelector('[hidden]')).toBeNull();
    // Every part is present and reachable without a click: the sentence, the
    // plan, the cost, what cannot be undone, and the tick that gates the write.
    for (const selector of [
      '.dialog-lede',
      '.dialog-detail',
      '.dialog-needs',
      '.dialog-consequence',
      '.dialog-attest',
    ]) {
      expect(dialog?.querySelector(selector), selector).not.toBeNull();
    }
    closeWith(parent, '1');
    await pending;
  });

  it('renders the plan as a list, not a wall of joined text', async () => {
    // The whole reason for leaving `window.confirm`: every serious question
    // here has structure, and `confirm` takes one string.
    const parent = host();
    const pending = openDialog({
      title: 'Flash the flight controller',
      lede: 'Rotorflight 4.5.1 → 4.6.0.',
      detail: ['mass erase, then write 505 KiB', 'settings restored from the pre-flash snapshot'],
      needs: ['props off'],
      consequence: 'The configuration sectors are erased. The snapshot is the only way back.',
      actions: [{ label: 'Cancel', value: 'no', secondary: true }],
      onDismiss: 'no',
      parent,
    });

    expect(parent.querySelectorAll('.dialog-detail li')).toHaveLength(2);
    expect(parent.querySelector('.dialog-needs')?.textContent).toContain('props off');
    expect(parent.querySelector('.dialog-consequence')?.textContent).toContain('only way back');

    closeWith(parent, '0');
    await pending;
  });

  it('resolves the SAFE answer when dismissed', async () => {
    // Escape, a backdrop click and the close button all land here. A dialog
    // that could be dismissed INTO a flash would be worse than window.confirm.
    const parent = host();
    const pending = openDialog({
      title: 'Flash the flight controller',
      actions: [
        { label: 'Cancel', value: 'no', secondary: true },
        { label: 'Flash 4.6.0', value: 'yes', writes: true },
      ],
      onDismiss: 'no',
      parent,
    });

    closeWith(parent, ''); // what Escape leaves in returnValue
    expect(await pending).toBe('no');
  });

  it('never focuses a button that writes to hardware', async () => {
    // The focused control is the one Enter presses, and Enter is how a dialog
    // gets dismissed by muscle memory. It must not be how a board is erased.
    const parent = host();
    const pending = openDialog({
      title: 'Flash the flight controller',
      actions: [
        { label: 'Cancel', value: 'no', secondary: true },
        { label: 'Erase and flash', value: 'yes', writes: true },
      ],
      onDismiss: 'no',
      parent,
    });

    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.textContent).toBe('Cancel');
    expect(focused?.classList.contains('writes')).toBe(false);

    closeWith(parent, '0');
    await pending;
  });

  it('gates a writing action behind the attestation tick', async () => {
    // The unmeasured pack: the operator is taking on a check heliup could not
    // make, and a tick is a different act from a reflexive Enter.
    const parent = host();
    const pending = openDialog({
      title: 'heliup cannot check your battery',
      attest: 'A charged flight pack is connected.',
      actions: [
        { label: 'Cancel', value: 'no', secondary: true },
        { label: 'Continue', value: 'yes', writes: true },
      ],
      onDismiss: 'no',
      parent,
    });

    const go = [...parent.querySelectorAll('button')].find((b) => b.textContent === 'Continue');
    expect(go?.disabled).toBe(true);

    const box = parent.querySelector<HTMLInputElement>('.dialog-attest input');
    box!.checked = true;
    box!.dispatchEvent(new Event('change'));
    expect(go?.disabled).toBe(false);

    closeWith(parent, '0');
    await pending;
  });
});

describe('confirmDialog (unified plan/writes API)', () => {
  it('labels the affirmative with the ACT, so a wrong one can be noticed', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Sync the Lua suite',
      confirmLabel: 'Sync 2.3.0',
      writes: true,
      parent,
    });
    const labels = [...parent.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(['Cancel', 'Sync 2.3.0']);
    expect(labels).not.toContain('OK');
    const confirmBtn = parent.querySelector<HTMLButtonElement>('button[value="confirm"]');
    expect(confirmBtn?.classList.contains('writes')).toBe(true);
    expect(confirmBtn?.classList.contains('danger')).toBe(true);
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');

    closeWith(parent, 'confirm');
    expect(await pending).toBe(true);
  });

  it('is false when dismissed', async () => {
    const parent = host();
    const pending = confirmDialog({ title: 'Sync', confirmLabel: 'Sync', parent });
    closeWith(parent, '');
    expect(await pending).toBe(false);
  });
});

describe('chooseDialog (unified options API)', () => {
  it('offers real options instead of overloading OK and Cancel', async () => {
    const parent = host();
    const pending = chooseDialog<number>({
      title: 'Which ESC is this step for?',
      lede: 'Pick the motor controller to update.',
      options: [
        { label: 'ESC 0 — main', value: 0 },
        { label: 'ESC 1 — tail', value: 1 },
      ],
      parent,
    });

    expect(parent.querySelector('.dialog-lede')?.textContent).toBe('Pick the motor controller to update.');
    const labels = [...parent.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(['ESC 0 — main', 'ESC 1 — tail', 'Cancel']);

    closeWith(parent, '1');
    expect(await pending).toBe(1);
  });

  it('gives cancel its own answer, distinct from every option', async () => {
    const parent = host();
    const pending = chooseDialog<number>({
      title: 'Which ESC?',
      options: [
        { label: 'ESC 0', value: 0 },
        { label: 'ESC 1', value: 1 },
      ],
      parent,
    });
    closeWith(parent, 'cancel');
    expect(await pending).toBeUndefined();
  });

  it('never auto-focuses a writing option', async () => {
    const parent = host();
    const pending = chooseDialog<number>({
      title: 'Dangerous choice',
      options: [{ label: 'Erase', value: 0, writes: true }],
      parent,
    });
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');
    closeWith(parent, 'cancel');
    expect(await pending).toBeUndefined();
  });
});

describe('promptText', () => {
  it('returns the trimmed text', async () => {
    const parent = host();
    const pending = promptText({ title: 'Name this helicopter', label: 'Name', value: 'Goosky', parent });
    const input = parent.querySelector<HTMLInputElement>('.dialog-field input');
    input!.value = '  Tail-heavy  ';
    closeWith(parent, 'save');
    expect(await pending).toBe('Tail-heavy');
  });

  it('treats a blank answer as no answer, so a name cannot be erased', async () => {
    const parent = host();
    const pending = promptText({ title: 'Name this helicopter', label: 'Name', value: 'Goosky', parent });
    parent.querySelector<HTMLInputElement>('.dialog-field input')!.value = '   ';
    closeWith(parent, 'save');
    expect(await pending).toBeUndefined();
  });

  it('is undefined when cancelled, even with text typed', async () => {
    const parent = host();
    const pending = promptText({ title: 'Name this helicopter', label: 'Name', parent });
    parent.querySelector<HTMLInputElement>('.dialog-field input')!.value = 'Typed then cancelled';
    closeWith(parent, 'cancel');
    expect(await pending).toBeUndefined();
  });
});

describe('confirmDialog', () => {
  it('renders rows and neutral note with primary tone and confirm focus by default', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Update Goosky',
      rows: [['ESC 1', '2.20 → 2.22']],
      note: 'A backup will be saved before anything is written.',
      confirmLabel: 'Update',
      tone: 'primary',
      parent,
    });
    expect(parent.querySelector('.app-dlg-rows')?.textContent).toContain('ESC 1');
    const noteEl = parent.querySelector('.app-dlg-note');
    expect(noteEl?.textContent).toContain('backup');
    expect(noteEl?.classList.contains('is-warn')).toBe(false);
    expect(parent.querySelector('.app-dlg-note.is-warn')).toBeNull();
    const confirmBtn = parent.querySelector<HTMLButtonElement>('button[value="confirm"]');
    expect(confirmBtn?.classList.contains('danger')).toBe(false);
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Update');
    closeWith(parent, 'confirm');
    expect(await pending).toBe(true);
  });

  it('renders both note and amber warning, and defaults focus to cancel when warning is present', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Update Goosky',
      note: 'A backup will be saved before anything is written.',
      warning: 'Remove the main and tail blades before continuing.',
      confirmLabel: 'Update',
      tone: 'primary',
      parent,
    });
    const notes = [...parent.querySelectorAll('.app-dlg-note')];
    expect(notes).toHaveLength(2);
    expect(notes[0]?.classList.contains('is-warn')).toBe(false);
    expect(notes[0]?.textContent).toContain('backup');
    expect(notes[1]?.classList.contains('is-warn')).toBe(true);
    expect(notes[1]?.textContent).toContain('blades');
    const confirmBtn = parent.querySelector<HTMLButtonElement>('button[value="confirm"]');
    expect(confirmBtn?.classList.contains('danger')).toBe(false);
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');
    closeWith(parent, 'cancel');
    expect(await pending).toBe(false);
  });

  it('adds danger class and focuses cancel for danger tone even without warning', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Restore settings',
      confirmLabel: 'Restore',
      tone: 'danger',
      parent,
    });
    const confirmBtn = parent.querySelector<HTMLButtonElement>('button[value="confirm"]');
    expect(confirmBtn?.classList.contains('danger')).toBe(true);
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');
    closeWith(parent, 'cancel');
    expect(await pending).toBe(false);
  });

  it('honors explicit defaultFocus overrides', async () => {
    const parent1 = host();
    const p1 = confirmDialog({
      title: 'Safe default override',
      confirmLabel: 'Continue',
      defaultFocus: 'cancel',
      parent: parent1,
    });
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');
    closeWith(parent1, 'cancel');
    await p1;

    const parent2 = host();
    const p2 = confirmDialog({
      title: 'Confirm focus override',
      warning: 'Heads up.',
      confirmLabel: 'Proceed',
      defaultFocus: 'confirm',
      parent: parent2,
    });
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Proceed');
    closeWith(parent2, 'confirm');
    await p2;
  });

  it('gates confirmation behind an attestation checkbox when provided', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Battery Not Measured',
      warning: 'Battery voltage was not measured.',
      attest: 'I confirm the flight battery is connected.',
      confirmLabel: 'Continue',
      tone: 'danger',
      parent,
    });
    const confirmBtn = parent.querySelector<HTMLButtonElement>('button[value="confirm"]');
    expect(confirmBtn?.disabled).toBe(true);
    expect(confirmBtn?.classList.contains('danger')).toBe(true);
    const box = parent.querySelector<HTMLInputElement>('.dialog-attest input');
    box!.checked = true;
    box!.dispatchEvent(new Event('change'));
    expect(confirmBtn?.disabled).toBe(false);
    closeWith(parent, 'cancel');
    expect(await pending).toBe(false);
  });

  it('renders a scrollable monospace diff box above the warning and widens the dialog when diff is provided', async () => {
    const parent = host();
    const pending = confirmDialog({
      title: 'Restore Flight Controller settings',
      diff: {
        heading: 'Changes vs. most recent backup (2)',
        changedCount: 2,
        lines: [
          { kind: 'header', text: 'Flight Controller' },
          { kind: 'remove', text: 'set p_roll = 40' },
          { kind: 'add', text: 'set p_roll = 45' },
          { kind: 'context', text: 'feature TELEMETRY' },
        ],
      },
      warning: 'This will overwrite your flight controller settings.',
      confirmLabel: 'Restore',
      tone: 'danger',
      parent,
    });

    const dialog = parent.querySelector<HTMLDialogElement>('.dialog');
    expect(dialog?.classList.contains('is-wide')).toBe(true);
    expect(parent.querySelector('.app-diff-heading')?.textContent).toBe(
      'Changes vs. most recent backup (2)',
    );
    const box = parent.querySelector('.app-diff-box');
    expect(box).not.toBeNull();
    const lines = [...parent.querySelectorAll('.app-diff-line')];
    expect(lines.map((el) => [el.className, el.textContent])).toEqual([
      ['app-diff-line is-header', 'Flight Controller'],
      ['app-diff-line is-remove', '- set p_roll = 40'],
      ['app-diff-line is-add', '+ set p_roll = 45'],
      ['app-diff-line is-context', 'feature TELEMETRY'],
    ]);

    const warn = parent.querySelector('.app-dlg-note.is-warn');
    expect(box && warn && Boolean(box.compareDocumentPosition(warn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    closeWith(parent, 'cancel');
    expect(await pending).toBe(false);
  });
});

describe('elrsFlashDialog', () => {
  it('pre-selects default domain (fcc), renders amber warning and danger button, and returns binding phrase without deriving UID in UI modal', async () => {
    const parent = host();
    const pending = elrsFlashDialog({
      title: 'Flash ELRS Receiver',
      version: '4.1.0',
      warning: 'Replug after flashing.',
      parent,
    });
    expect(parent.querySelector('.app-dlg-note.is-warn')?.textContent).toContain('Replug');
    expect((document.activeElement as HTMLElement | null)?.textContent).toBe('Cancel');
    const flashBtn = parent.querySelector<HTMLButtonElement>('button[value="flash"]');
    expect(flashBtn?.classList.contains('danger')).toBe(true);
    expect(flashBtn?.classList.contains('writes')).toBe(false);
    expect(flashBtn?.disabled).toBe(false);

    const fccBtn = [...parent.querySelectorAll<HTMLButtonElement>('.app-seg-btn')].find(
      (b) => b.textContent === 'FCC',
    );
    expect(fccBtn?.classList.contains('is-active')).toBe(true);

    parent.querySelector<HTMLInputElement>('.app-dlg-input')!.value = '  142,83,19,204,7,11  ';
    closeWith(parent, 'flash');
    expect(await pending).toEqual({
      domain: 'fcc',
      binding: 'phrase',
      bindingPhrase: '142,83,19,204,7,11',
    });
  });

  it('pre-selects saved domain and returns savedUid without stuffing it into bindingPhrase when blank', async () => {
    const parent = host();
    const pending = elrsFlashDialog({
      title: 'Flash ELRS Receiver',
      version: '4.1.0',
      defaultDomain: 'lbt',
      savedUid: [142, 83, 19, 204, 7, 11],
      parent,
    });

    const lbtBtn = [...parent.querySelectorAll<HTMLButtonElement>('.app-seg-btn')].find(
      (b) => b.textContent === 'LBT',
    );
    expect(lbtBtn?.classList.contains('is-active')).toBe(true);
    expect(parent.querySelector('.app-dlg-note')?.textContent).toBe(
      'Saved binding UID: 142, 83, 19, 204, 7, 11',
    );
    expect(parent.querySelector<HTMLInputElement>('.app-dlg-input')?.placeholder).toBe(
      'Leave blank to keep saved binding UID',
    );

    closeWith(parent, 'flash');
    const result = await pending;
    expect(result).toEqual({
      domain: 'lbt',
      binding: 'saved-uid',
      savedUid: [142, 83, 19, 204, 7, 11],
    });
    expect(result && 'bindingPhrase' in result).toBe(false);
  });

  it('returns binding keep when neither phrase nor saved UID is provided', async () => {
    const parent = host();
    const pending = elrsFlashDialog({
      title: 'Flash ELRS Receiver',
      version: '4.1.0',
      parent,
    });
    closeWith(parent, 'flash');
    expect(await pending).toEqual({
      domain: 'fcc',
      binding: 'keep',
    });
  });
});

describe('chooseDialog', () => {
  it('resolves the selected option value and undefined on cancel', async () => {
    const parent = host();
    const pending = chooseDialog<string>({
      title: 'Select recovery image',
      options: [
        { label: 'Pinned', value: 'artifact' },
        { label: 'Local file', value: 'file', secondary: true },
      ],
      parent,
    });
    closeWith(parent, '1');
    expect(await pending).toBe('file');
  });
});
