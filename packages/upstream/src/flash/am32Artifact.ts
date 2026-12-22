// SPDX-License-Identifier: GPL-3.0-only

/**
 * Which AM32 build an ESC wants.
 *
 * This is the one device class whose artifact is not guessed from a board
 * table: the ESC reports its own firmware name in the block below its
 * settings page (`GOOSKY_3S_F421`), and AM32 publishes release assets under
 * exactly that name. So the target key comes from the device that will be
 * flashed, which is a stronger position than either the FC or the receiver.
 *
 * Confirmed end to end: `AM32_GOOSKY_3S_F421_2.20.hex` from the v2.20 release
 * hashes identically to the application region read off both ESCs of a real
 * S2 Ultra (`docs/m5-hardware-validation.md` §1h).
 */

export interface Am32ArtifactRef {
  /** Release asset filename, e.g. "AM32_GOOSKY_3S_F421_2.20.hex". */
  readonly fileName: string;
  /** Git tag the asset hangs off, e.g. "v2.20". */
  readonly tag: string;
  /** Canonical upstream URL. Vendoring copies FROM here, never at run time. */
  readonly url: string;
}

const RELEASES = 'https://github.com/am32-firmware/AM32/releases/download';

/**
 * AM32 target names are `[A-Z0-9_]`, which is also what
 * `parseAm32Name` accepts off the wire. Anything else did not come from a
 * programmed name block and must not be turned into a URL.
 */
const TARGET_NAME = /^[A-Z0-9_]+$/i;
const VERSION = /^\d+\.\d+$/;

export class Am32ArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Am32ArtifactError';
  }
}

/**
 * Resolve the release asset for a target name and version as read off an ESC.
 *
 * Refuses anything it cannot build a name from. There is no safe fallback: an
 * ESC flashed with another target's build needs a solder station, so a
 * half-recognised name is a reason to stop rather than to approximate.
 */
export function am32ArtifactFor(options: {
  name: string;
  version: string;
}): Am32ArtifactRef {
  const name = options.name.trim();
  const version = options.version.trim();
  if (!TARGET_NAME.test(name)) {
    throw new Am32ArtifactError(
      `"${name}" is not an AM32 target name — refusing to guess an artifact for it`,
    );
  }
  if (!VERSION.test(version)) {
    throw new Am32ArtifactError(
      `"${version}" is not an AM32 version (expected MAJOR.MINOR, e.g. 2.20)`,
    );
  }
  const tag = `v${version}`;
  const fileName = `AM32_${name}_${version}.hex`;
  return { fileName, tag, url: `${RELEASES}/${tag}/${fileName}` };
}
