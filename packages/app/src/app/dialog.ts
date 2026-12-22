// SPDX-License-Identifier: GPL-3.0-only

/**
 * ASKING THE OPERATOR SOMETHING, ON THE PLATFORM'S OWN DIALOG.
 *
 * heliup asked every one of its questions through `window.confirm`, and for
 * this application that is not merely ugly. Five specific problems:
 *
 *  1. **A browser dialog cannot show a plan.** Every serious question here has
 *     STRUCTURE — what will be written, what it costs, what cannot be undone —
 *     and `confirm` takes one string.
 *  2. **OK/Cancel cannot express a CHOICE.** Cancel means STOP everywhere else
 *     in the application, never "do the other thing".
 *  3. **The browser can switch them off.** After a couple of dialogs Chrome
 *     offers "prevent this page from creating additional dialogs", and a
 *     suppressed `confirm` returns FALSE without showing anything.
 *  4. **They all look identical**, so a pack attestation looked exactly like
 *     "sync the Lua suite".
 *  5. **No way to require deliberateness.** `attest` gates the writing action
 *     behind a checkbox for the questions that deserve one.
 *
 * ## Built on `<dialog>`, not on a hand-rolled overlay
 *
 * `HTMLDialogElement.showModal()` renders in the browser's top layer, makes
 * the rest of the document inert, traps focus properly, and handles Escape.
 * `<form method="dialog">` carries the answer out through `returnValue`.
 *
 * Dismissal is always the SAFE answer: Escape, a backdrop click, and the
 * cancel button all resolve to `onDismiss` / `false` / `undefined`.
 */

import type { ElrsDomain } from '@heliup/core';
import type { SettingsDiffSummary } from './state.js';

export interface DialogAction<T> {
  readonly label: string;
  readonly value: T;
  /**
   * This action writes to hardware. Styled as such and never auto-focused —
   * the focused control is the one Enter presses, and Enter must not erase a
   * flight controller.
   */
  readonly writes?: boolean;
  /** Quiet styling. Use for "cancel" and for the road-not-taken in a choice. */
  readonly secondary?: boolean;
}

export interface DialogSpec<T> {
  readonly title: string;
  /** A sentence or two of setup. Rendered above the detail. */
  readonly lede?: string;
  /** The plan: one item per line, as a list rather than a paragraph. */
  readonly detail?: readonly string[];
  /** What the operator must have to hand — "flight battery", "props off". */
  readonly needs?: readonly string[];
  /**
   * The thing to read before saying yes: what cannot be undone, what breaks.
   * Emphasised, and always last, because it is what the eye should stop on.
   */
  readonly consequence?: string;
  /**
   * Gate the writing action behind a checkbox with this label.
   *
   * For questions where the operator is taking on a check heliup could not
   * make — the unmeasured pack above all.
   */
  readonly attest?: string;
  readonly actions: readonly DialogAction<T>[];
  /** Resolved on Escape, backdrop click, or cancel. Must be the safe answer. */
  readonly onDismiss: T;
  /** Where to mount. Defaults to `document.body`. */
  readonly parent?: HTMLElement;
}

export interface PromptSpec {
  readonly title: string;
  readonly lede?: string;
  readonly label: string;
  readonly value?: string;
  readonly confirmLabel?: string;
  readonly placeholder?: string;
  readonly parent?: HTMLElement;
}

export interface ConfirmDialogOptions {
  readonly title: string;
  /** A sentence or two of setup. Rendered above rows/detail. */
  readonly lede?: string;
  /** Optional structured key/value summary rows. */
  readonly rows?: readonly (readonly [string, string])[];
  /** Optional plan lines rendered as a list rather than joined text. */
  readonly detail?: readonly string[];
  /** What the operator must have to hand — "flight battery", "props off". */
  readonly needs?: readonly string[];
  /** Optional structured settings diff rendered in a scrollable monospace box above the warning. */
  readonly diff?: SettingsDiffSummary;
  /** Neutral informational/reassurance line rendered in muted text. */
  readonly note?: string;
  /** Amber safety or risk warning rendered with `.is-warn`. */
  readonly warning?: string;
  /** Emphatic consequence line rendered after detail/needs. */
  readonly consequence?: string;
  /** The affirmative button's words. Name the ACT: "Flash 4.6.0", not "OK". */
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  /** Button tone. Defaults to `'primary'`; use `'danger'` for destructive or unbacked-up writes. */
  readonly tone?: 'primary' | 'danger';
  /** True when saying yes writes to hardware. Adds `.writes`, danger tone, and focuses cancel. */
  readonly writes?: boolean;
  /** Defaults to `'cancel'` when `writes`, `tone === 'danger'`, `warning`, or `consequence` is present. */
  readonly defaultFocus?: 'confirm' | 'cancel';
  readonly attest?: string;
  readonly parent?: HTMLElement;
}

export interface ElrsFlashOptions {
  readonly title: string;
  readonly version: string;
  /** Neutral informational line rendered in muted text. */
  readonly note?: string;
  /** Amber safety/replug warning rendered with `.is-warn`. */
  readonly warning?: string;
  readonly defaultDomain?: ElrsDomain;
  readonly savedUid?: readonly number[];
  readonly parent?: HTMLElement;
}

export type ElrsFlashChoice = { readonly domain: ElrsDomain } & (
  | {
      readonly binding: 'phrase';
      readonly bindingPhrase: string;
    }
  | {
      readonly binding: 'saved-uid';
      readonly savedUid: readonly number[];
    }
  | {
      readonly binding: 'keep';
    }
);

export interface ChooseDialogOption<T> {
  readonly label: string;
  readonly value: T;
  readonly writes?: boolean;
  readonly secondary?: boolean;
}

export interface ChooseDialogOptions<T> {
  readonly title: string;
  readonly lede?: string;
  readonly options: readonly ChooseDialogOption<T>[];
  readonly cancelLabel?: string;
  readonly parent?: HTMLElement;
}

/**
 * Create and show a modal `<dialog>`, returning it and its content host.
 *
 * Shared with `requestGesture`, which needs the same shell but cannot use
 * {@link openDialog}'s form-submit plumbing.
 */
export function dialogShell(options: {
  readonly title: string;
  readonly parent?: HTMLElement;
  readonly cardClassName?: string;
  /** Called for a backdrop click. Escape is the platform's own `cancel`. */
  readonly onBackdrop?: () => void;
}): { readonly dialog: HTMLDialogElement; readonly card: HTMLElement } {
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog';

  const card = document.createElement('div');
  card.className = options.cardClassName ?? 'dialog-card';
  const heading = document.createElement('h2');
  heading.className = 'dialog-title';
  heading.textContent = options.title;
  card.append(heading);
  dialog.append(card);
  (options.parent ?? document.body).append(dialog);

  if (options.onBackdrop !== undefined) {
    dialog.addEventListener('click', (event) => {
      // The dialog element fills the viewport and the card sits inside it, so
      // a click landing on the element ITSELF is a click on the backdrop. A
      // click that started inside the card must never read as a dismissal.
      if (event.target === dialog) options.onBackdrop?.();
    });
  }
  dialog.showModal();
  return { dialog, card };
}

function appendAttestation(
  form: HTMLFormElement,
  labelText: string,
  buttons: readonly HTMLButtonElement[],
): void {
  const label = document.createElement('label');
  label.className = 'dialog-attest';
  const box = document.createElement('input');
  box.type = 'checkbox';
  const text = document.createElement('span');
  text.textContent = labelText;
  label.append(box, text);
  for (const button of buttons) button.disabled = true;
  box.addEventListener('change', () => {
    for (const button of buttons) button.disabled = !box.checked;
  });
  form.append(label);
}

function wireClosePromise<T>(
  dialog: HTMLDialogElement,
  resolveValue: (returnValue: string) => T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    dialog.addEventListener('close', () => {
      const value = resolveValue(dialog.returnValue);
      dialog.remove();
      resolve(value);
    });
  });
}

function appendPlanSections(
  card: HTMLElement,
  sections: Pick<DialogSpec<unknown>, 'lede' | 'detail' | 'needs' | 'consequence'>,
): void {
  if (sections.lede !== undefined) {
    const lede = document.createElement('p');
    lede.className = 'dialog-lede';
    lede.textContent = sections.lede;
    card.append(lede);
  }
  if (sections.detail !== undefined && sections.detail.length > 0) {
    const list = document.createElement('ul');
    list.className = 'dialog-detail';
    for (const line of sections.detail) {
      const item = document.createElement('li');
      item.textContent = line;
      list.append(item);
    }
    card.append(list);
  }
  if (sections.needs !== undefined && sections.needs.length > 0) {
    const needs = document.createElement('p');
    needs.className = 'dialog-needs';
    needs.textContent = `Needs: ${sections.needs.join(' · ')}`;
    card.append(needs);
  }
  if (sections.consequence !== undefined) {
    const consequence = document.createElement('p');
    consequence.className = 'dialog-consequence';
    consequence.textContent = sections.consequence;
    card.append(consequence);
  }
}

/**
 * Ask, and resolve with the chosen action's value.
 *
 * Nothing here returns until the operator answers or dismisses; there is no
 * timeout, because on the other side of this is a helicopter that will wait.
 */
export function openDialog<T>(spec: DialogSpec<T>): Promise<T> {
  const { dialog, card } = dialogShell({
    title: spec.title,
    ...(spec.parent !== undefined ? { parent: spec.parent } : {}),
    onBackdrop: () => dialog.close(),
  });

  appendPlanSections(card, spec);

  const form = document.createElement('form');
  form.method = 'dialog';

  const writeButtons: HTMLButtonElement[] = [];
  const row = document.createElement('div');
  row.className = 'dialog-actions';
  let focusTarget: HTMLButtonElement | undefined;
  spec.actions.forEach((action, index) => {
    const button = document.createElement('button');
    button.type = 'submit';
    button.value = String(index);
    button.textContent = action.label;
    if (action.writes === true) {
      button.classList.add('danger', 'writes');
      writeButtons.push(button);
    }
    if (action.secondary === true) button.classList.add('secondary');
    row.append(button);
    // Focus the first NON-writing action so Enter cannot erase a board.
    if (focusTarget === undefined && action.writes !== true) focusTarget = button;
  });
  if (spec.attest !== undefined) {
    appendAttestation(form, spec.attest, writeButtons);
  }
  form.append(row);
  card.append(form);
  focusTarget?.focus();

  return wireClosePromise(dialog, (returnValue) => {
    const at = Number.parseInt(returnValue, 10);
    const chosen = spec.actions[at];
    return chosen === undefined ? spec.onDismiss : chosen.value;
  });
}

/**
 * Ask for a line of text. Resolves `undefined` for cancel or a blank answer —
 * an empty string is not a name, and treating it as one blanks the fleet list.
 */
export function promptText(spec: PromptSpec): Promise<string | undefined> {
  const { dialog, card } = dialogShell({
    title: spec.title,
    ...(spec.parent !== undefined ? { parent: spec.parent } : {}),
    onBackdrop: () => dialog.close(),
  });

  if (spec.lede !== undefined) {
    const lede = document.createElement('p');
    lede.className = 'dialog-lede';
    lede.textContent = spec.lede;
    card.append(lede);
  }

  const form = document.createElement('form');
  form.method = 'dialog';
  const field = document.createElement('label');
  field.className = 'dialog-field';
  const caption = document.createElement('span');
  caption.textContent = spec.label;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = spec.value ?? '';
  if (spec.placeholder !== undefined) input.placeholder = spec.placeholder;
  field.append(caption, input);
  form.append(field);

  const row = document.createElement('div');
  row.className = 'dialog-actions';
  const ok = document.createElement('button');
  ok.type = 'submit';
  ok.value = 'save';
  ok.textContent = spec.confirmLabel ?? 'Save';
  const cancel = document.createElement('button');
  cancel.type = 'submit';
  cancel.value = 'cancel';
  cancel.className = 'secondary';
  cancel.textContent = 'Cancel';
  row.append(ok, cancel);
  form.append(row);
  card.append(form);
  input.focus();
  input.select();

  return wireClosePromise(dialog, (returnValue) => {
    const saved = returnValue === 'save';
    const trimmed = input.value.trim();
    return saved && trimmed !== '' ? trimmed : undefined;
  });
}

function appendRows(card: HTMLElement, rows: readonly (readonly [string, string])[]): void {
  if (rows.length === 0) return;
  const table = document.createElement('table');
  table.className = 'app-dlg-rows';
  const tbody = document.createElement('tbody');
  for (const [key, value] of rows) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = key;
    const td = document.createElement('td');
    td.textContent = value;
    tr.append(th, td);
    tbody.append(tr);
  }
  table.append(tbody);
  card.append(table);
}

/**
 * Unified confirmation dialog: title, optional setup/plan sections, optional
 * key/value rows, optional monospace settings diff, neutral note and/or amber
 * warning, optional attestation checkbox, Cancel + confirm.
 */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  const writes = options.writes === true;
  const tone = options.tone ?? (writes ? 'danger' : 'primary');
  const defaultFocus =
    options.defaultFocus ??
    (writes ||
    tone === 'danger' ||
    options.warning !== undefined ||
    options.consequence !== undefined
      ? 'cancel'
      : 'confirm');

  const { dialog, card } = dialogShell({
    title: options.title,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    cardClassName: 'dialog-card app-dlg-card',
    onBackdrop: () => dialog.close(),
  });
  if (options.diff !== undefined) {
    dialog.classList.add('is-wide');
  }

  appendPlanSections(card, {
    ...(options.lede !== undefined ? { lede: options.lede } : {}),
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    ...(options.needs !== undefined ? { needs: options.needs } : {}),
    ...(options.consequence !== undefined ? { consequence: options.consequence } : {}),
  });

  if (options.rows !== undefined && options.rows.length > 0) {
    appendRows(card, options.rows);
  }

  if (options.note !== undefined && options.note.trim() !== '') {
    const note = document.createElement('p');
    note.className = 'app-dlg-note';
    note.textContent = options.note;
    card.append(note);
  }

  if (options.diff !== undefined) {
    const wrap = document.createElement('div');
    wrap.className = 'app-diff';
    const heading = document.createElement('div');
    heading.className = 'app-diff-heading';
    heading.textContent = options.diff.heading;
    const box = document.createElement('div');
    box.className = 'app-diff-box mono';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', options.diff.heading);
    for (const line of options.diff.lines) {
      const row = document.createElement('div');
      row.className = `app-diff-line is-${line.kind}`;
      const prefix = line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '';
      row.textContent = `${prefix}${line.text}`;
      box.append(row);
    }
    wrap.append(heading, box);
    card.append(wrap);
  }

  if (options.warning !== undefined && options.warning.trim() !== '') {
    const warning = document.createElement('p');
    warning.className = 'app-dlg-note is-warn';
    warning.textContent = options.warning;
    card.append(warning);
  }

  const form = document.createElement('form');
  form.method = 'dialog';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'submit';
  confirmBtn.value = 'confirm';
  confirmBtn.textContent = options.confirmLabel;
  if (tone === 'danger') confirmBtn.classList.add('danger');
  if (writes) confirmBtn.classList.add('writes');

  if (options.attest !== undefined) {
    appendAttestation(form, options.attest, [confirmBtn]);
  }

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'submit';
  cancelBtn.value = 'cancel';
  cancelBtn.className = 'secondary';
  cancelBtn.textContent = options.cancelLabel ?? 'Cancel';

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  actions.append(cancelBtn, confirmBtn);
  form.append(actions);
  card.append(form);

  if (defaultFocus === 'cancel') {
    cancelBtn.focus();
  } else {
    confirmBtn.focus();
  }

  return wireClosePromise(dialog, (returnValue) => returnValue === 'confirm');
}

/**
 * Single compact modal for ELRS RX/RF flashing: domain toggle (FCC | LBT),
 * optional binding phrase input, optional note/warning line, Cancel + Flash button.
 */
export function elrsFlashDialog(options: ElrsFlashOptions): Promise<ElrsFlashChoice | undefined> {
  const { dialog, card } = dialogShell({
    title: options.title,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    cardClassName: 'dialog-card app-dlg-card',
    onBackdrop: () => dialog.close(),
  });

  const form = document.createElement('form');
  form.method = 'dialog';
  form.className = 'app-dlg-form';

  let domain: ElrsDomain = options.defaultDomain ?? 'fcc';

  const domainField = document.createElement('div');
  domainField.className = 'app-dlg-field';
  const domainLabel = document.createElement('span');
  domainLabel.className = 'app-dlg-label';
  domainLabel.textContent = 'Domain';

  const seg = document.createElement('div');
  seg.className = 'app-seg';
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Regulatory domain');

  const flashBtn = document.createElement('button');
  flashBtn.type = 'submit';
  flashBtn.value = 'flash';
  flashBtn.className = 'danger';
  flashBtn.textContent = `Flash ${options.version}`;

  const segButtons = new Map<ElrsDomain, HTMLButtonElement>();
  const syncDomain = (): void => {
    for (const [value, btn] of segButtons) {
      const active = value === domain;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  };

  for (const [value, label] of [
    ['fcc', 'FCC'],
    ['lbt', 'LBT'],
  ] as const) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'app-seg-btn';
    btn.setAttribute('role', 'radio');
    btn.textContent = label;
    btn.addEventListener('click', () => {
      domain = value;
      syncDomain();
    });
    segButtons.set(value, btn);
    seg.append(btn);
  }
  syncDomain();
  domainField.append(domainLabel, seg);
  form.append(domainField);

  const phraseField = document.createElement('label');
  phraseField.className = 'app-dlg-field';
  const phraseLabel = document.createElement('span');
  phraseLabel.className = 'app-dlg-label';
  phraseLabel.textContent = 'Binding phrase';
  const phraseInput = document.createElement('input');
  phraseInput.type = 'text';
  phraseInput.className = 'app-dlg-input';
  phraseInput.placeholder =
    options.savedUid !== undefined
      ? 'Leave blank to keep saved binding UID'
      : 'Leave blank to keep existing';
  phraseInput.autocomplete = 'off';
  phraseField.append(phraseLabel, phraseInput);
  if (options.savedUid !== undefined) {
    const savedNote = document.createElement('p');
    savedNote.className = 'app-dlg-note';
    savedNote.textContent = `Saved binding UID: ${options.savedUid.join(', ')}`;
    phraseField.append(savedNote);
  }
  form.append(phraseField);

  if (options.note !== undefined && options.note.trim() !== '') {
    const note = document.createElement('p');
    note.className = 'app-dlg-note';
    note.textContent = options.note;
    form.append(note);
  }

  if (options.warning !== undefined && options.warning.trim() !== '') {
    const warning = document.createElement('p');
    warning.className = 'app-dlg-note is-warn';
    warning.textContent = options.warning;
    form.append(warning);
  }

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'submit';
  cancelBtn.value = 'cancel';
  cancelBtn.className = 'secondary';
  cancelBtn.textContent = 'Cancel';

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  actions.append(cancelBtn, flashBtn);
  form.append(actions);
  card.append(form);
  cancelBtn.focus();

  return wireClosePromise(dialog, (returnValue) => {
    if (returnValue !== 'flash') return undefined;
    const trimmed = phraseInput.value.trim();
    if (trimmed !== '') {
      return {
        domain,
        binding: 'phrase',
        bindingPhrase: trimmed,
      };
    }
    if (options.savedUid !== undefined) {
      return {
        domain,
        binding: 'saved-uid',
        savedUid: [...options.savedUid],
      };
    }
    return { domain, binding: 'keep' };
  });
}

/** Unified single-choice modal, with cancel as its own `undefined` answer. */
export function chooseDialog<T>(options: ChooseDialogOptions<T>): Promise<T | undefined> {
  const { dialog, card } = dialogShell({
    title: options.title,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    cardClassName: 'dialog-card app-dlg-card',
    onBackdrop: () => dialog.close(),
  });

  if (options.lede !== undefined) {
    const lede = document.createElement('p');
    lede.className = 'dialog-lede';
    lede.textContent = options.lede;
    card.append(lede);
  }

  const form = document.createElement('form');
  form.method = 'dialog';
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';

  let focusTarget: HTMLButtonElement | undefined;
  options.options.forEach((opt, index) => {
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.value = String(index);
    btn.textContent = opt.label;
    if (opt.writes === true) btn.classList.add('danger', 'writes');
    if (opt.secondary === true) btn.classList.add('secondary');
    if (focusTarget === undefined && opt.writes !== true) focusTarget = btn;
    actions.append(btn);
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'submit';
  cancelBtn.value = 'cancel';
  cancelBtn.className = 'secondary';
  cancelBtn.textContent = options.cancelLabel ?? 'Cancel';
  actions.append(cancelBtn);
  if (focusTarget === undefined) focusTarget = cancelBtn;

  form.append(actions);
  card.append(form);
  focusTarget.focus();

  return wireClosePromise(dialog, (returnValue) => {
    const index = Number.parseInt(returnValue, 10);
    const chosen = options.options[index];
    return chosen === undefined ? undefined : chosen.value;
  });
}
