// SPDX-License-Identifier: GPL-3.0-only

import type { DeviceId } from '@heliup/core';
import { el, renderEditableTitle, renderRowBusy } from './dom.js';
import {
  activityLabel,
  activityMatchesRow,
  type DeviceActivity,
  type RowStatus,
} from './state.js';

export interface MachineHeaderOptions {
  readonly name: string;
  readonly disabled: boolean;
  readonly onRename: (nextName: string) => void | Promise<void>;
  readonly subtitle?: readonly Node[];
}

export function renderMachineHeader(options: MachineHeaderOptions): HTMLDivElement {
  const header = el('div', 'app-header');
  const left = el('div', 'app-header-left');
  const titleRow = el('div', 'app-title-row');
  titleRow.append(
    renderEditableTitle(options.name, {
      disabled: options.disabled,
      onRename: options.onRename,
    }),
  );
  left.append(titleRow);

  if (options.subtitle !== undefined && options.subtitle.length > 0) {
    const sub = el('div', 'app-subtitle');
    sub.append(...options.subtitle);
    left.append(sub);
  }

  header.append(left);
  return header;
}

export interface TabBarOptions<T extends string> {
  readonly tabs: readonly (readonly [id: T, label: string])[];
  readonly activeTab: T;
  readonly onSelectTab: (tab: T) => void;
}

export function renderTabBar<T extends string>(options: TabBarOptions<T>): HTMLDivElement {
  const tabs = el('div', 'app-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [id, label] of options.tabs) {
    const active = options.activeTab === id;
    const tab = el('button', `app-tab${active ? ' is-active' : ''}`, label);
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(active));
    tab.addEventListener('click', () => options.onSelectTab(id));
    tabs.append(tab);
  }
  return tabs;
}

export function renderComponentTable(): {
  readonly table: HTMLTableElement;
  readonly tbody: HTMLTableSectionElement;
} {
  const table = el('table', 'app-table');
  const thead = el('thead');
  const headRow = el('tr');
  for (const h of ['Component', 'Version', 'Status', '']) {
    headRow.append(el('th', undefined, h));
  }
  thead.append(headRow);
  const tbody = el('tbody');
  table.append(thead, tbody);
  return { table, tbody };
}

export interface ComponentRowOptions {
  readonly entityId: string;
  readonly deviceId: DeviceId;
  readonly label: string;
  readonly nameClassName?: string;
  readonly status: RowStatus;
  readonly statusLabel?: string;
  readonly versionCell: HTMLTableCellElement;
  readonly deviceActivity?: DeviceActivity | undefined;
  readonly actionCell?: HTMLTableCellElement;
}

export function renderComponentRow(options: ComponentRowOptions): HTMLTableRowElement {
  const row = el('tr');
  row.dataset.deviceId = options.deviceId;

  const nameTd = el('td');
  const nameClass =
    options.nameClassName !== undefined ? `app-comp-name ${options.nameClassName}` : 'app-comp-name';
  const nameInner = el('span', nameClass);
  nameInner.append(
    el('span', `app-dot ${options.status.tone}`),
    document.createTextNode(options.label),
  );
  nameTd.append(nameInner);

  const statusTd = el('td');
  statusTd.dataset.statusCell = 'true';
  if (
    options.deviceActivity !== undefined &&
    activityMatchesRow(options.deviceActivity, options.entityId, options.deviceId)
  ) {
    statusTd.append(
      renderRowBusy(activityLabel(options.deviceActivity.phase), options.deviceActivity.percent),
    );
  } else {
    statusTd.append(
      el('span', `app-pill ${options.status.tone}`, options.statusLabel ?? options.status.label),
    );
  }

  row.append(nameTd, options.versionCell, statusTd, options.actionCell ?? el('td'));
  return row;
}

export interface CardFooterOptions {
  readonly className?: string;
  readonly role?: string;
  readonly children: readonly Node[];
}

export function renderCardFooter(options: CardFooterOptions): HTMLDivElement {
  const footer = el(
    'div',
    options.className !== undefined ? `app-card-footer ${options.className}` : 'app-card-footer',
  );
  if (options.role !== undefined) footer.setAttribute('role', options.role);
  footer.append(...options.children);
  return footer;
}
