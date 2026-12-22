// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import type { SettingsSnapshot } from '@heliup/core';
import { renderSnapshotList } from './snapshots.js';

const snapshot = (over: Partial<SettingsSnapshot> = {}): SettingsSnapshot => ({
  id: 'snap-1',
  takenAt: '2026-08-03T09:07:00.000Z',
  versions: { rotorflight: '4.5.1' },
  baselineId: 'rf-2.2-stable',
  settingsDump: 'set foo = 1\nset bar = 2',
  ...over,
});

const list = (): HTMLUListElement => document.createElement('ul');
const noop = { onRestore: vi.fn(), onDownload: vi.fn() };

/** Find a button by what it SAYS, so adding one does not shift an index. */
const labelled = (root: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find((button) => button.textContent === text);

describe('renderSnapshotList', () => {
  it('tells the operator to capture one when there are none', () => {
    const root = list();
    renderSnapshotList(root, [], '4.5.1', noop);
    expect(root.textContent).toContain('No snapshots yet');
    expect(root.querySelectorAll('button')).toHaveLength(0);
  });

  it('says what restore does to the aircraft as it is NOW', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.6.0', noop);
    // The old label read "Restore (4.5.1 → 4.6.0)", which looks like a version
    // move. It is not one: the firmware is untouched and the settings are
    // replayed onto whatever is running. Rolling BACK is the other button.
    const restore = root.querySelector('button');
    expect(restore?.textContent).toBe('Restore settings');
    expect(restore?.title).toContain('The firmware is not changed.');
  });

  it('names both versions in the cross-version restore title', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.6.0', noop);
    // Settings renamed between versions surface as rejections, so the version
    // gap still has to be on screen before the operator starts one.
    expect(root.querySelector('button')?.title).toContain('captured on 4.5.1 onto the running 4.6.0');
  });

  it('flags an import whose identity was never proven', () => {
    const root = list();
    renderSnapshotList(
      root,
      [snapshot({ origin: 'import', identityVerified: false })],
      '4.5.1',
      noop,
    );
    const badge = root.querySelector('.badge');
    expect(badge?.textContent).toBe('imported · unverified');
    expect(badge?.className).toContain('badge-warn');
  });

  it('marks a verified import without the warning styling', () => {
    const root = list();
    renderSnapshotList(root, [snapshot({ origin: 'import', identityVerified: true })], '4.5.1', noop);
    const badge = root.querySelector('.badge');
    expect(badge?.textContent).toBe('imported');
    expect(badge?.className).not.toContain('badge-warn');
  });

  it('leaves a captured snapshot unbadged', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.5.1', noop);
    expect(root.querySelector('.badge')).toBeNull();
  });

  it('disables Download for a snapshot with no dump', () => {
    const root = list();
    renderSnapshotList(root, [snapshot({ settingsDump: undefined })], '4.5.1', noop);
    const download = labelled(root, 'Download');
    expect(download?.disabled).toBe(true);
  });

  it('hands the snapshot and its own button back on restore', () => {
    const root = list();
    const onRestore = vi.fn();
    renderSnapshotList(root, [snapshot()], '4.5.1', { onRestore, onDownload: vi.fn() });
    const button = root.querySelector('button');
    button?.dispatchEvent(new Event('click'));
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ id: 'snap-1' }), button);
  });

  it('offers a rollback when the snapshot recorded a different firmware version', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.6.0', { ...noop, onRollBack: vi.fn() });
    const rollBack = labelled(root, 'Roll back to 4.5.1');
    expect(rollBack).toBeDefined();
    // The class the rest of the UI uses to mark a button that touches flash.
    expect(rollBack?.className).toBe('writes');
  });

  it('does not offer a rollback to the version already running', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.5.1', { ...noop, onRollBack: vi.fn() });
    // On a matching version a rollback and a settings restore do the same
    // thing, and two buttons imply a difference that is not there.
    expect(labelled(root, 'Roll back to 4.5.1')).toBeUndefined();
    expect(labelled(root, 'Restore settings')).toBeDefined();
  });

  it('never offers a rollback to a version the snapshot never recorded', () => {
    const root = list();
    renderSnapshotList(root, [snapshot({ versions: {} })], '4.6.0', {
      ...noop,
      onRollBack: vi.fn(),
    });
    // "Roll back to unknown" is heliup offering to flash a version it cannot
    // name — the exact guess this product refuses to make.
    expect(labelled(root, 'Roll back to unknown')).toBeUndefined();
  });

  it('never offers a rollback for a snapshot that recorded no baseline', () => {
    const root = list();
    renderSnapshotList(root, [snapshot({ baselineId: undefined })], '4.6.0', {
      ...noop,
      onRollBack: vi.fn(),
    });
    // `planRollback` resolves the image from `baselineId` and nothing else, so this
    // job would be refused `artifact-missing` before step 1 — taking the
    // settings restore inside it down too. Restore is the honest offer here.
    expect(labelled(root, 'Roll back to 4.5.1')).toBeUndefined();
    expect(labelled(root, 'Restore settings')).toBeDefined();
  });

  it('shows no rollback at all when the caller cannot run one', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.6.0', noop);
    expect([...root.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      'Restore settings',
      'Download',
    ]);
  });

  it('hands the snapshot and its own button back on rollback', () => {
    const root = list();
    const onRollBack = vi.fn();
    renderSnapshotList(root, [snapshot()], '4.6.0', { ...noop, onRollBack });
    const button = labelled(root, 'Roll back to 4.5.1');
    button?.dispatchEvent(new Event('click'));
    expect(onRollBack).toHaveBeenCalledWith(expect.objectContaining({ id: 'snap-1' }), button);
  });

  it('says a rollback reflashes, where restore says it does not', () => {
    const root = list();
    renderSnapshotList(root, [snapshot()], '4.6.0', { ...noop, onRollBack: vi.fn() });
    // The one distinction that matters between these two buttons, and the
    // reason they are not one button whose meaning depends on state.
    expect(labelled(root, 'Roll back to 4.5.1')?.title).toContain('reflash 4.5.1');
    expect(labelled(root, 'Restore settings')?.title).toContain('The firmware is not changed.');
  });

  it('counts the dump lines in the sub-line', () => {
    const root = list();
    renderSnapshotList(root, [snapshot({ note: 'pre-flash' })], '4.5.1', noop);
    expect(root.querySelector('.sub')?.textContent).toBe('snap-1 · pre-flash · 2 lines');
  });
});
