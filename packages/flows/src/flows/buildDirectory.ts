// SPDX-License-Identifier: GPL-3.0-only

/**
 * Remembering where a firmware build lands, so testing one is a click.
 *
 * `flashLocalBuild` already accepts any `.hex` the operator picks. That is fine
 * for a one-off and miserable as an inner loop, which is what it is about to
 * become: heliup's own Rotorflight patches (`docs/upstream-proposals.md` RF-1,
 * RF-2, RF-3) target upstream MASTER, and the crsf-schema work is a firmware
 * change that has to be flown to be believed. Every iteration is build, find
 * the hex, click through a picker, flash. The finding and the clicking are the
 * part worth deleting.
 *
 * So heliup remembers the DIRECTORY instead of the file. Pick a build output
 * folder once; from then on heliup offers the newest matching image in it, and
 * a rebuild is picked up with no picker at all.
 *
 * ## Why a directory handle and not a path
 *
 * A browser cannot open a path. `showDirectoryPicker` returns a
 * `FileSystemDirectoryHandle`, which IS structured-cloneable and therefore
 * survives in IndexedDB across reloads — the same mechanism the radio SD card
 * flow uses (`radio/fsVolume.ts`). What does NOT survive is the PERMISSION:
 * Chrome drops it when the last tab for the origin closes, so a remembered
 * handle needs `queryPermission` and, if that says `prompt`, one operator
 * gesture to `requestPermission`. That is a click per session rather than a
 * click per flash, and it is the best a browser allows.
 *
 * ## What this module is, and is not
 *
 * Everything here is platform-free selection logic over a list of candidates,
 * so it can be tested without a filesystem. The File System Access calls live
 * in `app/src/radio/fsVolume.ts` beside the SD-card ones and in the app shell.
 */

/** One image found in the remembered directory. */
export interface BuildCandidate {
  readonly name: string;
  /** Epoch ms from `File.lastModified`. */
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

/**
 * Files worth offering as a flight-controller image.
 *
 * `.hex` carries its own load address and is what the Rotorflight build emits;
 * `.bin` is accepted by `readLocalBuild` but only under an ASSUMPTION about
 * where it starts, so it is deliberately not offered automatically here. An
 * operator who means it can still pick one by hand.
 */
export function isBuildImage(name: string): boolean {
  return /\.hex$/i.test(name);
}

/**
 * Rotorflight's build emits per-target images, and a build directory routinely
 * holds several — one per board that was built. Flashing an F411 image to an
 * F405 is a bricked FC, so the target is matched rather than assumed.
 *
 * The match is deliberately loose: it asks whether the FC's target name appears
 * in the file name at all, because upstream's naming has varied
 * (`rotorflight_4.6.0_STM32F405.hex`, `*_STM32F405_*.hex`) and a strict pattern
 * would silently offer nothing on a naming heliup has not seen. Loose-and-
 * visible beats strict-and-empty: whatever is chosen is shown with its hash and
 * confirmed before anything is erased.
 */
export function matchesTarget(name: string, targetName: string | undefined): boolean {
  if (targetName === undefined || targetName === '') return true;
  return name.toUpperCase().includes(targetName.toUpperCase());
}

export interface PickBuildInput {
  readonly candidates: readonly BuildCandidate[];
  /** `FcIdentity.targetName`, e.g. STM32F405. Undefined means do not filter. */
  readonly targetName?: string | undefined;
}

export interface BuildChoice {
  readonly best?: BuildCandidate;
  /** Everything that matched, newest first — so a picker can offer the rest. */
  readonly matching: readonly BuildCandidate[];
  /**
   * Images present but excluded by the target filter. Reported rather than
   * dropped: "6 hex files here and none of them are for your board" is a real
   * thing to tell someone who just built for the wrong target.
   */
  readonly otherTargets: readonly BuildCandidate[];
}

/**
 * The newest image for this FC, plus what was rejected and why.
 *
 * NEWEST, not "the one whose name looks most like a version". A local build's
 * file name says nothing reliable — that is the entire reason `flashLocalBuild`
 * refuses to derive a version from it — so modification time is the only
 * ordering that means "the thing I just built".
 */
export function pickBuild(input: PickBuildInput): BuildChoice {
  const images = input.candidates.filter((c) => isBuildImage(c.name));
  const byNewest = (a: BuildCandidate, b: BuildCandidate): number => b.modifiedAt - a.modifiedAt;
  const matching = images.filter((c) => matchesTarget(c.name, input.targetName)).sort(byNewest);
  const otherTargets = images
    .filter((c) => !matchesTarget(c.name, input.targetName))
    .sort(byNewest);
  return {
    ...(matching[0] !== undefined ? { best: matching[0] } : {}),
    matching,
    otherTargets,
  };
}

/** What to tell the operator when nothing usable is in the directory. */
export function explainNoBuild(choice: BuildChoice, targetName: string | undefined): string {
  if (choice.otherTargets.length > 0) {
    const names = choice.otherTargets
      .slice(0, 3)
      .map((c) => c.name)
      .join(', ');
    return (
      `no image for ${targetName ?? 'this board'} in that directory, though ${choice.otherTargets.length} ` +
      `other .hex file(s) are there (${names}). Build for this target, or pick a file by hand.`
    );
  }
  return (
    'no .hex files in that directory. Check it is the build output folder and that the ' +
    'build actually produced an image.'
  );
}

/** A one-line description for the button and the log. */
export function describeBuild(candidate: BuildCandidate, now = Date.now()): string {
  const ageMs = now - candidate.modifiedAt;
  const age =
    ageMs < 90_000
      ? 'just now'
      : ageMs < 5_400_000
        ? `${Math.round(ageMs / 60_000)} min ago`
        : ageMs < 172_800_000
          ? `${Math.round(ageMs / 3_600_000)} h ago`
          : `${Math.round(ageMs / 86_400_000)} days ago`;
  return `${candidate.name} · ${(candidate.sizeBytes / 1024).toFixed(0)} KiB · built ${age}`;
}
