// SPDX-License-Identifier: GPL-3.0-only

/**
 * WHAT A FAILURE MAY SAY ON A DEVICE — and what it may not.
 *
 * A bench screenshot showed both ESC rows, in BOTH columns, carrying this:
 *
 *     4-way command 0x37 failed: D_GENERAL_ERROR. If this keeps happening
 *     part-way through a long read or write, POWER THE HANDSET OFF and try a…
 *
 * ellipsised mid-word, in the slot where a VERSION belongs. The path was:
 * `escScan` stored `error.message` on the reading, `buildDeviceTree` used it as
 * the node's `summary`, and `nowText` falls back to the summary when there is
 * no version. So a sentence written for the activity log had become the device's
 * identity, re-printed by every repaint on every surface, on a column whose
 * whole job is to be readable at arm's length.
 *
 * Three rules come out of it, and this module is the second and third:
 *
 *  1. **A row never carries prose.** An unreadable device's `now` is a WORD —
 *     `did not answer` — with the red dot carrying the severity. That rule is
 *     enforced in `view/devices.ts`, which no longer puts a fault in a summary
 *     at all.
 *  2. **Remediation is not identity.** "POWER THE HANDSET OFF and try again" is
 *     advice about the OPERATION that failed, not a fact about the ESC, so it
 *     never reaches a device node: `FourWayError` carries it as `remedy`,
 *     separate from `summary`, and {@link faultSummary} is what a caller storing
 *     a fault takes. A caller cannot persist what it never received.
 *  3. **A fault that is still too long is DROPPED, never truncated.** An
 *     ellipsis mid-word is the thing being fixed; a fault heliup cannot say
 *     briefly is said in full one click away, on the selected device's detail,
 *     and the row says the word.
 */

/**
 * The longest a device row's own text may be.
 *
 * Sixty characters, the same cap `DeviceNode.statusNote` has carried since it
 * was written — one bench-legible line at the rail's width. Pinned by a test
 * over `buildDeviceTree`, so a fault that arrives as a paragraph fails CI rather
 * than a screenshot.
 */
export const DEVICE_SUMMARY_MAX = 60;

/**
 * The fault, short enough to store on a device.
 *
 * Prefers the error's own `summary` where the class provides one — `FourWayError`
 * does, precisely so its remediation stays behind. Otherwise the FIRST SENTENCE
 * of the message, which is where every error in this codebase puts the fault and
 * after which the advice starts.
 *
 * Returns `undefined` rather than a truncation when even that will not fit: the
 * full text is always available on the selected device's detail and in the log,
 * and half a sentence on a row is worse than the status word alone.
 */
export function faultSummary(error: unknown): string | undefined {
  const raw =
    typeof error === 'object' && error !== null && typeof (error as { summary?: unknown }).summary === 'string'
      ? (error as { summary: string }).summary
      : error instanceof Error
        ? error.message
        : String(error);
  const first = firstSentence(raw);
  return first.length > DEVICE_SUMMARY_MAX ? undefined : first;
}

/**
 * The full text, for the log and for the detail pane — never for a row.
 *
 * Exists so a caller has one obvious way to say "I want everything" beside the
 * one that says "I want what fits", rather than reaching for `.message` and
 * having to remember which of the two it is.
 */
export function faultDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  // `. ` rather than `.`, so a version or an address with a dot in it does not
  // split a sentence that has not ended.
  const stop = trimmed.indexOf('. ');
  return stop === -1 ? trimmed : trimmed.slice(0, stop);
}
