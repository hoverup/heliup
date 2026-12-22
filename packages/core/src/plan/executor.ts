// SPDX-License-Identifier: GPL-3.0-only

import { adapterFor, type AdapterSet, type BackupArtifact } from '../adapters/types.js';
import type { Plan, PlanAction } from './types.js';

export type ActionStatus = 'done' | 'failed' | 'skipped' | 'manual' | 'noop';

export interface ActionResult {
  readonly actionId: string;
  readonly status: ActionStatus;
  readonly error?: string;
  readonly backup?: BackupArtifact | null;
}

export interface ApplyReport {
  readonly planId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  /**
   * True when no action FAILED. Manual actions are surfaced, not failures.
   *
   * NOT the same as "the job did what it said", and a caller that treats it
   * that way will lie. Every action being `manual` or `skipped` satisfies
   * this while nothing was written to any device — `ok` means "heliup broke
   * nothing", which is a much smaller claim than it looks. Use `completed`
   * for the other one.
   */
  readonly ok: boolean;
  /**
   * True when every action that was meant to change something DID.
   *
   * `done` or `noop` for all of them: nothing failed, nothing was skipped
   * because a dependency did not complete, and nothing was left for the
   * operator to do by hand. This is the flag that means the aircraft moved.
   */
  readonly completed: boolean;
  readonly results: readonly ActionResult[];
}

export interface ApplyHooks {
  readonly onActionStart?: (action: PlanAction) => void;
  readonly onActionResult?: (action: PlanAction, result: ActionResult) => void;
  readonly onBackup?: (action: PlanAction, backup: BackupArtifact | null) => void;
}

export interface ApplyOptions {
  readonly adapters: AdapterSet;
  readonly hooks?: ApplyHooks;
  readonly now?: () => Date;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Execute a plan sequentially in plan order. Invariants:
 *
 * - Backup strictly precedes apply; a failed backup aborts the action
 *   without touching the device (rollback is the trust feature).
 * - An action whose dependency did not complete is skipped, so a failed FC
 *   flash never cascades into passthrough flashes against a dead FC.
 * - Verification runs after apply whenever the action has a target version;
 *   a mismatch is a failure, not a warning.
 */
export async function applyPlan(plan: Plan, options: ApplyOptions): Promise<ApplyReport> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const statuses = new Map<string, ActionStatus>();
  const results: ActionResult[] = [];

  const record = (action: PlanAction, result: ActionResult): void => {
    statuses.set(action.id, result.status);
    results.push(result);
    options.hooks?.onActionResult?.(action, result);
  };

  for (const action of plan.actions) {
    options.hooks?.onActionStart?.(action);

    if (action.kind === 'noop') {
      record(action, { actionId: action.id, status: 'noop' });
      continue;
    }
    if (action.kind === 'manual') {
      record(action, { actionId: action.id, status: 'manual' });
      continue;
    }

    const unmetDependency = action.dependsOn.find((id) => {
      const status = statuses.get(id);
      return status !== 'done' && status !== 'noop';
    });
    if (unmetDependency !== undefined) {
      record(action, {
        actionId: action.id,
        status: 'skipped',
        error: `dependency "${unmetDependency}" did not complete`,
      });
      continue;
    }

    const adapter = adapterFor(options.adapters, action);
    if (!adapter) {
      record(action, {
        actionId: action.id,
        status: 'failed',
        error: `no adapter registered for device "${action.device}"`,
      });
      continue;
    }

    let backup: BackupArtifact | null | undefined;
    if (action.requiresBackup) {
      try {
        backup = await adapter.backup();
        options.hooks?.onBackup?.(action, backup);
      } catch (error) {
        record(action, {
          actionId: action.id,
          status: 'failed',
          error: `backup failed, device untouched: ${message(error)}`,
        });
        continue;
      }
    }

    try {
      await adapter.apply({ action });
    } catch (error) {
      record(action, {
        actionId: action.id,
        status: 'failed',
        ...(backup !== undefined ? { backup } : {}),
        error: `apply failed: ${message(error)}`,
      });
      continue;
    }

    if (action.target !== undefined) {
      let verified: boolean;
      try {
        verified = await adapter.verify(action.target);
      } catch (error) {
        verified = false;
      }
      if (!verified) {
        record(action, {
          actionId: action.id,
          status: 'failed',
          ...(backup !== undefined ? { backup } : {}),
          error: `verification failed: device does not report ${action.target}`,
        });
        continue;
      }
    }

    record(action, {
      actionId: action.id,
      status: 'done',
      ...(backup !== undefined ? { backup } : {}),
    });
  }

  return {
    planId: plan.id,
    startedAt,
    finishedAt: now().toISOString(),
    ok: results.every((r) => r.status !== 'failed'),
    completed: results.every((r) => r.status === 'done' || r.status === 'noop'),
    results,
  };
}
