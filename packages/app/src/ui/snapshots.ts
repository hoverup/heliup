// SPDX-License-Identifier: GPL-3.0-only

/**
 * The snapshot list, and writing one out as a file the operator owns.
 *
 * Two things are load-bearing here rather than cosmetic. A snapshot captured
 * on a different firmware version says so on its Restore button, because a
 * cross-version restore surfaces rejections and the operator should know that
 * before starting one. And an imported config whose `mcu_id` never matched
 * this board carries a warning badge — those are another helicopter's servo
 * trims and swashplate geometry.
 */

import type { SettingsSnapshot } from '@heliup/core';
import { exportFileBody, exportFileName } from '@heliup/flows';

export interface SnapshotHandlers {
  /** Replay this snapshot's SETTINGS onto the aircraft as it is now. */
  readonly onRestore: (snapshot: SettingsSnapshot, button: HTMLButtonElement) => void;
  /**
   * Put the WHOLE aircraft back — the firmware versions this snapshot
   * recorded, and its settings, as one job.
   *
   * Deliberately a separate action from restore, and not a variant of it.
   * Restoring settings changes configuration; rolling back reflashes
   * firmware. Presenting them as one button with different consequences
   * depending on state is how an operator ends up flashing when they meant
   * to tweak.
   */
  readonly onRollBack?: (snapshot: SettingsSnapshot, button: HTMLButtonElement) => void;
  /** Write this snapshot out as a file the operator keeps. */
  readonly onDownload: (snapshot: SettingsSnapshot) => void;
}

/**
 * Whether a rollback to this snapshot is a thing heliup could actually do.
 *
 * Three conditions, and each removes a button that could only ever be refused:
 *
 *   - a DIFFERENT version, because on a matching one a rollback and a settings
 *     restore do the same thing and two buttons imply a difference that is not
 *     there;
 *   - a version at all, because "Roll back to unknown" is heliup offering to
 *     flash something it cannot name;
 *   - a BASELINE, because `planRollback` resolves the flash image from
 *     `snapshot.baselineId` and nothing else. With no baseline there is no artifact, so
 *     `jobBlockers` refuses the whole job — every step of it, including the
 *     settings restore that would otherwise have run. Snapshots captured before
 *     heliup pinned a baseline are exactly this case, and the honest offer for them
 *     is the Restore button already beside this one.
 */
function canRollBack(snapshot: SettingsSnapshot, runningVersion: string): boolean {
  const captured = snapshot.versions.rotorflight;
  return captured !== undefined && captured !== runningVersion && snapshot.baselineId !== undefined;
}

export function renderSnapshotList(
  root: HTMLUListElement,
  snapshots: readonly SettingsSnapshot[],
  runningVersion: string,
  handlers: SnapshotHandlers,
): void {
  if (snapshots.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = 'No snapshots yet — capture one above before making changes.';
    root.replaceChildren(empty);
    return;
  }
  root.replaceChildren(
    ...snapshots.map((snapshot) => renderOne(snapshot, runningVersion, handlers)),
  );
}

function renderOne(
  snapshot: SettingsSnapshot,
  runningVersion: string,
  handlers: SnapshotHandlers,
): HTMLLIElement {
  const item = document.createElement('li');
  const meta = document.createElement('span');
  meta.className = 'meta';
  const captured = snapshot.versions.rotorflight ?? 'unknown';
  meta.textContent = `${new Date(snapshot.takenAt).toLocaleString()} · ${captured}`;
  if (snapshot.origin === 'import') {
    const badge = document.createElement('span');
    badge.className = snapshot.identityVerified === true ? 'badge' : 'badge badge-warn';
    badge.textContent = snapshot.identityVerified === true ? 'imported' : 'imported · unverified';
    meta.append(' ', badge);
  }

  const actions = document.createElement('span');
  actions.className = 'actions';
  const restore = document.createElement('button');
  restore.type = 'button';
  // Say what it does to the aircraft as it is NOW. A snapshot taken on 4.5.1
  // replayed onto 4.6.0 is a settings migration, not a return to 4.5.1, and
  // the old label ("Restore (4.5.1 → 4.6.0)") read like a downgrade.
  restore.textContent = 'Restore settings';
  restore.title =
    captured === runningVersion
      ? 'Replay this snapshot onto the running firmware.'
      : `Replay settings captured on ${captured} onto the running ${runningVersion}. ` +
        'The firmware is not changed.';
  restore.addEventListener('click', () => {
    handlers.onRestore(snapshot, restore);
  });
  const download = document.createElement('button');
  download.type = 'button';
  download.className = 'secondary';
  download.textContent = 'Download';
  download.disabled = snapshot.settingsDump === undefined;
  download.addEventListener('click', () => {
    handlers.onDownload(snapshot);
  });
  actions.append(restore);
  if (handlers.onRollBack !== undefined && canRollBack(snapshot, runningVersion)) {
    const rollBack = document.createElement('button');
    rollBack.type = 'button';
    rollBack.className = 'writes';
    rollBack.textContent = `Roll back to ${captured}`;
    rollBack.title =
      `Put the whole aircraft back to what this snapshot recorded: reflash ${captured} ` +
      'and restore these settings, as one job. You will see the plan first.';
    rollBack.addEventListener('click', () => {
      handlers.onRollBack?.(snapshot, rollBack);
    });
    actions.append(rollBack);
  }
  actions.append(download);

  const sub = document.createElement('span');
  sub.className = 'sub';
  const lineCount = snapshot.settingsDump?.split('\n').length ?? 0;
  sub.textContent = `${snapshot.id}${snapshot.note !== undefined ? ` · ${snapshot.note}` : ''} · ${lineCount} lines`;
  item.append(meta, actions, sub);
  return item;
}

/** Write a snapshot out as a plain text file the operator owns. */
export function downloadSnapshot(snapshot: SettingsSnapshot, aircraftName: string): void {
  const blob = new Blob([exportFileBody(snapshot, aircraftName)], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = exportFileName(snapshot, aircraftName);
  anchor.click();
  // Revoking immediately can race the download in some builds; a tick is enough.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}
