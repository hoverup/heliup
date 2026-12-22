// SPDX-License-Identifier: GPL-3.0-only

import { errorMessage, sleep, type ResolvedBaseline } from '@heliup/core';
import {
  batteryIndicator,
  channelLabel,
  orderedChannelBaselines,
  releaseLabel,
  rowNeedsChange,
  type ReleaseLabelScope,
  type RowStatus,
} from './state.js';

export { errorMessage, sleep };

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(
  label: string,
  options: {
    readonly className?: string;
    readonly disabled?: boolean;
    readonly title?: string;
    readonly onClick: () => void | Promise<void>;
  },
): HTMLButtonElement {
  const btn = el('button', options.className ?? 'app-btn', label);
  btn.type = 'button';
  if (options.disabled === true) btn.disabled = true;
  if (options.title !== undefined) btn.title = options.title;
  btn.addEventListener('click', () => {
    void options.onClick();
  });
  return btn;
}

export function createChevronRightIcon(className = 'app-feed-chevron'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M6 4l4 4-4 4');
  svg.append(path);
  return svg;
}

function createRefreshIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const arc = document.createElementNS(SVG_NS, 'path');
  arc.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.5');
  const head = document.createElementNS(SVG_NS, 'path');
  head.setAttribute('d', 'M13.5 2.5v3h-3');
  svg.append(arc, head);
  return svg;
}

export function renderRefreshIconButton(options: {
  readonly title: string;
  readonly disabled: boolean;
  readonly onClick: () => void | Promise<void>;
}): HTMLButtonElement {
  const btn = el('button', 'app-btn ghost sm icon-only');
  btn.type = 'button';
  btn.disabled = options.disabled;
  btn.title = options.title;
  btn.setAttribute('aria-label', options.title);
  btn.append(createRefreshIcon());
  btn.addEventListener('click', () => {
    void options.onClick();
  });
  return btn;
}

export function formatClock(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `${date} · ${time}`;
}

export function hasSerialApi(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

export function hasWebUsb(): boolean {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function applyRingState(svg: SVGSVGElement, percent: number | undefined): void {
  const arc = svg.querySelector<SVGCircleElement>('.app-ring-arc');
  if (arc === null) return;
  if (percent === undefined) {
    svg.classList.add('is-spinning');
    arc.style.strokeDasharray = '10 28';
    arc.style.strokeDashoffset = '0';
  } else {
    const clamped = Math.max(0, Math.min(100, percent));
    svg.classList.remove('is-spinning');
    arc.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(2)}`;
    arc.style.strokeDashoffset = `${(RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(2)}`;
  }
}

export function renderRowBusy(label: string, percent?: number): HTMLElement {
  const wrap = el('span', 'app-row-busy');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'app-ring');

  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('cx', '8');
  track.setAttribute('cy', '8');
  track.setAttribute('r', String(RING_RADIUS));
  track.setAttribute('class', 'app-ring-track');

  const arc = document.createElementNS(SVG_NS, 'circle');
  arc.setAttribute('cx', '8');
  arc.setAttribute('cy', '8');
  arc.setAttribute('r', String(RING_RADIUS));
  arc.setAttribute('class', 'app-ring-arc');

  svg.append(track, arc);
  applyRingState(svg, percent);

  const text = el('span', 'app-busy-text', label);
  wrap.title = percent !== undefined ? `${label} ${percent}%` : label;
  wrap.append(svg, text);
  return wrap;
}

export function updateRowBusy(busyEl: Element, label: string, percent?: number): boolean {
  const svg = busyEl.querySelector<SVGSVGElement>('.app-ring');
  const textEl = busyEl.querySelector('.app-busy-text');
  if (svg === null || textEl === null) return false;
  applyRingState(svg, percent);
  textEl.textContent = label;
  if (busyEl instanceof HTMLElement) {
    busyEl.title = percent !== undefined ? `${label} ${percent}%` : label;
  }
  return true;
}

export function renderVersionCell(
  installed: string | undefined,
  target: string | undefined,
  status: RowStatus,
): HTMLTableCellElement {
  const td = el('td', 'mono');
  if (installed !== undefined) {
    if (rowNeedsChange(status) && target !== undefined) {
      td.append(
        el('span', status.tone === 'warn' ? 'app-ver-warn' : 'app-ver-muted', installed),
        el('span', 'app-ver-arrow', ' → '),
        el('span', status.tone === 'warn' ? undefined : 'app-ver-muted', target),
      );
    } else {
      td.textContent = installed;
    }
    return td;
  }
  if (target !== undefined) {
    td.append(
      el('span', 'app-ver-muted', '—'),
      el('span', 'app-ver-arrow', ' → '),
      el('span', 'app-ver-muted', target),
    );
    return td;
  }
  td.className = 'app-ver-muted';
  td.textContent = '—';
  return td;
}

export interface PopoverMenuItem<T> {
  readonly label: string;
  readonly value: T;
  readonly active?: boolean;
  readonly mono?: boolean;
  readonly separatorBefore?: boolean;
}

let activePopoverCleanup: (() => void) | undefined;

export function openMenuPopover<T>(
  anchor: HTMLElement,
  items: readonly PopoverMenuItem<T>[],
): Promise<T | undefined> {
  activePopoverCleanup?.();
  return new Promise<T | undefined>((resolve) => {
    const menu = el('div', 'app-popover');
    menu.setAttribute('role', 'menu');

    let settled = false;
    const finish = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      activePopoverCleanup = undefined;
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onDismiss);
      menu.remove();
      resolve(value);
    };

    const onOutside = (event: Event): void => {
      const target = event.target as Node | null;
      if (target !== null && (menu.contains(target) || anchor.contains(target))) return;
      finish(undefined);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(undefined);
      }
    };
    const onDismiss = (): void => finish(undefined);

    for (const item of items) {
      if (item.separatorBefore === true) {
        menu.append(el('div', 'app-popover-sep'));
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.className = `app-popover-item${item.active === true ? ' is-active' : ''}${item.mono === true ? ' mono' : ''}`;
      const check = el('span', 'app-popover-check', item.active === true ? '✓' : '');
      const text = el('span', undefined, item.label);
      btn.append(check, text);
      btn.addEventListener('click', () => finish(item.value));
      menu.append(btn);
    }

    document.body.append(menu);
    const rect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const pad = 8;
    const left = Math.min(Math.max(pad, rect.left), window.innerWidth - menuRect.width - pad);
    const below = rect.bottom + 4;
    const top =
      below + menuRect.height <= window.innerHeight - pad
        ? below
        : Math.max(pad, rect.top - menuRect.height - 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    activePopoverCleanup = () => finish(undefined);
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onDismiss);
  });
}

export function renderBatteryChip(voltage: number, cellCount: number): HTMLElement {
  const info = batteryIndicator(voltage, cellCount);
  const chip = el('span', `app-chip ${info.tone} mono`);
  if (info.perCell !== undefined && info.fillPercent !== undefined) {
    chip.title = `${info.perCell.toFixed(2)}V/cell · ${info.fillPercent}%`;
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'app-batt-icon');
  svg.setAttribute('viewBox', '0 0 20 11');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '10');
  svg.setAttribute('aria-hidden', 'true');

  // Battery body outline
  const body = document.createElementNS(SVG_NS, 'rect');
  body.setAttribute('x', '0.75');
  body.setAttribute('y', '0.75');
  body.setAttribute('width', '15.5');
  body.setAttribute('height', '9.5');
  body.setAttribute('rx', '2');
  body.setAttribute('fill', 'none');
  body.setAttribute('stroke', 'currentColor');
  body.setAttribute('stroke-width', '1.3');
  svg.append(body);

  // Positive terminal nub
  const nub = document.createElementNS(SVG_NS, 'rect');
  nub.setAttribute('x', '17.2');
  nub.setAttribute('y', '3.3');
  nub.setAttribute('width', '2');
  nub.setAttribute('height', '4.4');
  nub.setAttribute('rx', '0.8');
  nub.setAttribute('fill', 'currentColor');
  svg.append(nub);

  // Proportional inner charge bar (max width 12px inside the 15.5px shell)
  if (info.fillPercent !== undefined && info.fillPercent > 0) {
    const fillW = Math.max(1.8, (12 * info.fillPercent) / 100);
    const fill = document.createElementNS(SVG_NS, 'rect');
    fill.setAttribute('x', '2.5');
    fill.setAttribute('y', '2.5');
    fill.setAttribute('width', fillW.toFixed(1));
    fill.setAttribute('height', '6');
    fill.setAttribute('rx', '1');
    fill.setAttribute('fill', 'currentColor');
    svg.append(fill);
  }

  chip.append(svg, document.createTextNode(info.label));
  return chip;
}

export function renderReleaseSelect(options: {
  readonly baselines: readonly ResolvedBaseline[];
  readonly scope: ReleaseLabelScope;
  readonly currentId: string | undefined;
  readonly fallbackId: string | undefined;
  readonly activeId?: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (templateId: string) => void | Promise<void>;
}): HTMLElement {
  const wrap = el('div', 'app-target-bar');
  wrap.append(el('span', 'app-select-label', 'Target'));
  const group = el('div', 'app-segmented');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Target');
  const ordered = orderedChannelBaselines(options.baselines);
  const effectiveId = options.currentId ?? options.fallbackId ?? ordered[0]?.id ?? '';
  for (const baseline of ordered) {
    const selected = baseline.id === effectiveId;
    const btn = el('button', `app-seg-btn${selected ? ' active' : ''}`, channelLabel(baseline));
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
    btn.title = releaseLabel(baseline, options.scope);
    btn.disabled = options.disabled;
    btn.addEventListener('click', () => {
      if (baseline.id !== effectiveId) void options.onChange(baseline.id);
    });
    group.append(btn);
  }
  wrap.append(group);
  return wrap;
}

function createPencilIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'app-title-pencil');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M11.5 2.5a1.5 1.5 0 0 1 2.12 2.12L5.5 12.75l-3 .75.75-3z');
  svg.append(path);
  return svg;
}

export function renderEditableTitle(
  name: string,
  options: {
    readonly disabled?: boolean;
    readonly placeholder?: string;
    readonly allowEmpty?: boolean;
    readonly className?: string;
    readonly inputClassName?: string;
    readonly tag?: 'h1' | 'h2' | 'h3' | 'div';
    readonly ariaLabel?: string;
    readonly onRename: (nextName: string) => void | Promise<void>;
  },
): HTMLElement {
  const tag = options.tag ?? 'h1';
  const baseClass = options.className ?? 'app-title';
  const inputClass = options.inputClassName ?? 'app-title-input';
  const isEmpty = name.trim() === '';
  const display = isEmpty ? (options.placeholder ?? '') : name;
  const heading = el(tag, baseClass);
  if (options.disabled === true) {
    heading.textContent = display;
    if (isEmpty && options.placeholder !== undefined) {
      heading.classList.add('is-placeholder');
    }
    return heading;
  }
  heading.classList.add('app-title-editable');
  if (isEmpty && options.placeholder !== undefined) {
    heading.classList.add('is-placeholder');
  }
  heading.title = isEmpty ? (options.placeholder ?? 'Click to rename') : 'Click to rename';
  heading.append(el('span', 'app-title-text', display), createPencilIcon());

  heading.addEventListener('click', () => {
    const input = el('input', inputClass);
    input.type = 'text';
    input.value = name;
    if (options.placeholder !== undefined) input.placeholder = options.placeholder;
    input.setAttribute('aria-label', options.ariaLabel ?? 'Rename');
    let settled = false;

    const restore = (): void => {
      if (settled) return;
      settled = true;
      input.replaceWith(heading);
    };

    const commit = (): void => {
      if (settled) return;
      settled = true;
      const trimmed = input.value.trim();
      const unchanged = trimmed === name.trim();
      const allowed = options.allowEmpty === true || trimmed !== '';
      if (allowed && !unchanged) {
        input.replaceWith(heading);
        void options.onRename(trimmed);
      } else {
        input.replaceWith(heading);
      }
    };

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        restore();
      }
    });
    input.addEventListener('blur', () => {
      commit();
    });

    heading.replaceWith(input);
    input.focus();
    input.select();
  });

  return heading;
}
