// SPDX-License-Identifier: GPL-3.0-only

/**
 * The device tree as text — the terminal's view of the SAME
 * `buildDeviceTree` result the rail and the aircraft cards are views of.
 *
 * That sameness is the whole point of putting the view models in `@heliup/core`
 * rather than in the browser shell. This codebase's most-repeated bug is two
 * surfaces describing one helicopter differently, and a command line is a third
 * surface. It cannot judge a device, cannot decide what is current, and cannot
 * invent a status string: it walks nodes somebody else built and prints them.
 *
 * The one thing it decides is what to leave out — `diagnostic` details, which
 * belong on the everything-page — and it says how many it left out, because
 * hidden detail with no trace is indistinguishable from detail heliup never
 * read.
 */

import { STATUS_TEXT, type DeviceNode } from '@heliup/core';
import { nullable } from '../output.js';
import { pairs, wrap } from './text.js';

export interface TreeRenderOptions {
  /** Show `diagnostic` details too, as `--all-fields` does. */
  readonly everything?: boolean;
}

export function renderTree(node: DeviceNode, options: TreeRenderOptions = {}): string[] {
  return renderNode(node, 0, options);
}

function renderNode(node: DeviceNode, depth: number, options: TreeRenderOptions): string[] {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  lines.push(`${indent}${node.name}`);
  const inner = `${indent}    `;
  lines.push(...pairs([['status', STATUS_TEXT[node.status]]], inner));
  if (node.version !== undefined) lines.push(...pairs([['version', node.version]], inner));
  lines.push(...pairs([['summary', node.summary]], inner));
  if (node.statusNote !== undefined) lines.push(...wrap(node.statusNote, 76, inner));

  const shown = options.everything === true
    ? node.details
    : node.details.filter((detail) => detail.diagnostic !== true);
  if (shown.length > 0) {
    lines.push(...pairs(shown.map((detail) => [detail.label, detail.value] as const), inner));
  }
  const hidden = node.details.length - shown.length;
  if (hidden > 0) {
    lines.push(`${inner}+${hidden} more field${hidden === 1 ? '' : 's'} — heliup show --all-fields`);
  }

  for (const child of node.children) {
    lines.push('');
    lines.push(...renderNode(child, depth + 1, options));
  }
  return lines;
}

/** The same tree as records, one per node, for `--json`. */
export function treeRecords(node: DeviceNode, parent: string | null = null): Record<string, unknown>[] {
  const record: Record<string, unknown> = {
    type: 'device',
    id: node.id,
    parent,
    kind: node.kind,
    name: node.name,
    // Absent is a VALUE: the key is always here, `null` when heliup holds no
    // reading. Omitting it would read as "there is nothing there", and a zero
    // would read as a measurement.
    component: nullable(node.component),
    version: nullable(node.version),
    status: node.status,
    statusText: STATUS_TEXT[node.status],
    statusNote: nullable(node.statusNote),
    summary: node.summary,
    details: node.details.map((detail) => ({
      label: detail.label,
      value: detail.value,
      diagnostic: detail.diagnostic === true,
    })),
  };
  return [record, ...node.children.flatMap((child) => treeRecords(child, node.id))];
}
