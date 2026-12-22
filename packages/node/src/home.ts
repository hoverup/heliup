// SPDX-License-Identifier: GPL-3.0-only

/**
 * Where heliup keeps its state on a host with a filesystem.
 *
 * ONE directory, holding the registry document and the artifact cache, because
 * the two are the same kind of thing: everything heliup knows that is not on a
 * device. Pointing `--home` somewhere else gives a second, entirely separate
 * fleet — which is how the tests run without touching the operator's.
 *
 * `$XDG_STATE_HOME/heliup` before `~/.heliup` because the registry is STATE,
 * not config: it is heliup's record of what it has seen, it is not hand-edited,
 * and losing it loses snapshots. `$HELIUP_HOME` overrides both, and an explicit
 * `--home` overrides that.
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export interface HomeEnvironment {
  readonly HELIUP_HOME?: string | undefined;
  readonly XDG_STATE_HOME?: string | undefined;
}

export function resolveHome(
  override: string | undefined,
  env: HomeEnvironment = process.env,
  home: () => string = homedir,
): string {
  if (override !== undefined && override !== '') return resolve(override);
  const explicit = env.HELIUP_HOME;
  if (explicit !== undefined && explicit !== '') return resolve(explicit);
  const xdg = env.XDG_STATE_HOME;
  // A relative XDG_STATE_HOME is undefined behaviour by the spec's own words,
  // so it is ignored rather than resolved against whatever directory heliup
  // happens to have been started in — a state directory that moves with the
  // shell's cwd is a fleet that appears empty for no visible reason.
  if (xdg !== undefined && xdg !== '' && isAbsolute(xdg)) return join(xdg, 'heliup');
  return join(home(), '.heliup');
}

export function registryPath(home: string): string {
  return join(home, 'registry.json');
}

export function artifactCachePath(home: string): string {
  return join(home, 'artifacts');
}
