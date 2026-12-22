// SPDX-License-Identifier: GPL-3.0-only

/**
 * ASK, THEN SPLICE — naming a board that would not name itself.
 *
 * `boardConfigSourceFor` returns an artifact-less source with `unnamed` set
 * when `MSP_BOARD_INFO` carries no board name, and `applyBoardConfig` refuses
 * that source. This module is what turns the refusal into a question:
 *
 *   1. RANK every config the baseline pins against the board's OWN pin map —
 *      the newest `diff all` heliup holds for it. Older factory builds carry
 *      their hardware definition there, so the evidence is the board's bytes.
 *   2. OFFER only configs written for the same MCU whose every `resource`
 *      line agrees with the board (`scoreBoardConfig().full`). A config that
 *      claims one pin this board uses differently is a different board.
 *   3. The OPERATOR picks. A full match is evidence, not a decision; this
 *      module never chooses, and a host that cannot ask gets the refusal.
 *
 * The confirmed source is marked `confirmed`, which makes the post-flash
 * restore drop the old dump's identity lines ({@link stripBoardIdentityLines})
 * so the board comes back naming itself as the config does — and is then a
 * board heliup can look up like any other.
 *
 * Real case: docs/first-run-older-goosky.md.
 */

import { headerMcuTarget, scoreBoardConfig, type ArtifactRef, type BoardConfigScore } from '@heliup/core';
import { fetchVerifiedArtifact, type ArtifactFetch, type ArtifactLocator } from './artifacts.js';
import type { BoardConfigSource, UnnamedBoard } from './flashFlow.js';

export interface BoardCandidate {
  /** `<manufacturerId>-<boardName>` as the manifest pins it. */
  readonly key: string;
  readonly artifact: ArtifactRef;
  /** What the config names itself — `board_name` / `manufacturer_id` lines. */
  readonly boardName?: string;
  readonly manufacturerId?: string;
  /** The MCU the config was written for, off its header. */
  readonly targetName?: string;
  readonly score: BoardConfigScore;
  /**
   * Same MCU (or unknown on either side) AND a full pin match. Only these may
   * be offered for confirmation.
   */
  readonly offerable: boolean;
  /** Why it is not offerable, in operator words, when it is not. */
  readonly reason?: string;
}

/** The facts a host puts in front of the operator. */
export interface BoardChoiceRequest {
  /** Whatever the FC did report. */
  readonly manufacturerId?: string;
  readonly targetName?: string;
  /** Which snapshot the pin map was read from. */
  readonly evidence: { readonly snapshotId: string; readonly takenAt: string };
  /** Offerable candidates, best first. */
  readonly offered: readonly BoardCandidate[];
  /** The rest, so the operator can see what was ruled out and why. */
  readonly ruledOut: readonly BoardCandidate[];
}

/**
 * Score every candidate config against a board's `diff all`.
 *
 * Fetches each config through the same verified path a flash uses — a config
 * that does not hash is not evidence of anything — and orders offerable ones
 * first, then by how many pins agree.
 */
export async function rankBoardCandidates(options: {
  readonly unnamed: UnnamedBoard;
  readonly dump: string;
  readonly locate: ArtifactLocator;
  readonly fetchImpl?: ArtifactFetch;
}): Promise<readonly BoardCandidate[]> {
  const live = options.unnamed.targetName?.toUpperCase();
  const ranked: BoardCandidate[] = [];
  for (const { key, artifact } of options.unnamed.candidates) {
    const bytes = await fetchVerifiedArtifact(artifact, options.locate, options.fetchImpl ?? fetch);
    const text = new TextDecoder().decode(bytes);
    const score = scoreBoardConfig(options.dump, text);
    const targetName = headerMcuTarget(text);
    const boardName = identityLine(text, 'board_name');
    const manufacturerId = identityLine(text, 'manufacturer_id');
    const otherMcu = live !== undefined && targetName !== undefined && targetName !== live;
    const reason = otherMcu
      ? `written for ${targetName}, this board is ${live}`
      : !score.full
        ? score.total === 0
          ? 'assigns no pins to compare'
          : `${score.differ.length} of ${score.total} pins differ (${score.differ.slice(0, 3).join(', ')}${score.differ.length > 3 ? ', …' : ''})`
        : undefined;
    ranked.push({
      key,
      artifact,
      ...(boardName !== undefined ? { boardName } : {}),
      ...(manufacturerId !== undefined ? { manufacturerId } : {}),
      ...(targetName !== undefined ? { targetName } : {}),
      score,
      offerable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    });
  }
  return ranked.sort(
    (a, b) =>
      Number(b.offerable) - Number(a.offerable) ||
      b.score.matched - a.score.matched ||
      a.key.localeCompare(b.key),
  );
}

/**
 * The source for a config the operator confirmed. The header names what the
 * CONFIG names, because that is what the board will report afterwards.
 */
export function confirmedBoardSource(
  candidate: BoardCandidate,
  hash?: string,
): BoardConfigSource {
  const [makeFromKey, ...rest] = candidate.key.split('-');
  const board = candidate.boardName ?? rest.join('-');
  const make = candidate.manufacturerId ?? makeFromKey ?? 'unknown';
  return {
    key: candidate.key,
    artifact: candidate.artifact,
    header: { config: board, board, make, ...(hash !== undefined ? { hash } : {}) },
    confirmed: true,
  };
}

const IDENTITY_LINE = /^\s*(manufacturer_id|board_name|board_design)\b/i;

/**
 * Drop the identity lines from a dump about to be replayed over a CONFIRMED
 * config. The rest — resources, alignment, every setting — still replays: the
 * operator's configuration is device-SOT and is not heliup's to edit.
 */
export function stripBoardIdentityLines(dump: string): { readonly dump: string; readonly dropped: readonly string[] } {
  const dropped: string[] = [];
  const kept = dump.split(/\r?\n/).filter((line) => {
    if (!IDENTITY_LINE.test(line)) return true;
    dropped.push(line.trim());
    return false;
  });
  return { dump: kept.join('\n'), dropped };
}

function identityLine(text: string, name: string): string | undefined {
  const match = new RegExp(`^\\s*${name}\\s+(\\S+)`, 'im').exec(text);
  return match?.[1];
}
