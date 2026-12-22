// SPDX-License-Identifier: GPL-3.0-only

/**
 * An AM32 ESC, reached through the flight controller, as a `DeviceAdapter`.
 *
 * The dangerous parts are already written and already hardware-proven: the
 * battery gate, the byte-exact backup of the whole application region, the
 * plan shown to a human before the first page erase, the read-back verify, and
 * the reset that comes LAST and is deliberately non-fatal. That sequencing
 * lives in `updateEscFirmware` (core) behind `updateAircraftEsc` (app). This
 * adapter's job is to present it to the plan engine WITHOUT loosening any of
 * it, which mostly means knowing what belongs in which of the engine's phases:
 *
 *   - `backup()` opens the single 4-way session for this action (sampling the
 *     live pack once over MSP just before `MSP_SET_PASSTHROUGH`), reads this
 *     ESC's settings page, and keeps the session open for `apply()`. It answers
 *     three questions while refusing is still free: is the ESC there, does
 *     heliup know its flash map, and is there a settings page to preserve. If
 *     any check fails, it exits 4-way and retakes the MSP link cleanly.
 *   - `apply()` consumes that open 4-way session (or opens its own when called
 *     standalone without a preceding `backup()`), runs the real update (which
 *     takes its own byte-exact backup of the application region into the
 *     browser's backup store before erasing anything), then exits 4-way and
 *     retakes the MSP link once. That avoids exiting and re-entering 4-way
 *     between `backup()` and `apply()`, which also avoids catching the ESC
 *     mid-reboot or reading 0 V during telemetry drop-out. This adapter
 *     deliberately has no `readBattery` hook of its own: two readers meant two
 *     answers to one question, and the gate has already been broken twice by
 *     being asked somewhere other than the wire.
 *   - `verify()` reports what was PROVEN during the apply and does not touch
 *     the ESC again. See its own comment: re-opening an ESC after the reset is
 *     the bug that reported heliup's first complete hardware flash as a
 *     failure.
 */

import {
  FourWayClient,
  MSP,
  MspClient,
  faultDetail,
  sleep,
  type ApplyContext,
  type BackupArtifact,
  type BatteryState,
  type DetectedVersion,
  type DeviceAdapter,
  type DeviceKind,
  type FourWayClientOptions,
  type MspClientOptions,
  type PlanAction,
  type Registry,
} from '@heliup/core';
import { readAm32Info, scanEscs, type EscScanResult } from '@heliup/upstream';
import type { LinkSession } from '../state/session.js';
import {
  enterPassthroughSamplingPack,
  restoreAircraftEsc,
  restoreAircraftEscSettings,
  updateAircraftEsc,
  type EscPassthroughSession,
} from '../esc.js';
import type { EscBackupStore, StoredEscBackup } from '../registry/escBackups.js';
import type { ActionAwareAdapter, AppLink, LogFn, ProgressFn } from './types.js';

export interface EscAdapterOptions<T extends AppLink> {
  readonly session: LinkSession<T>;
  /**
   * Get the serial link back when this action starts without one.
   *
   * Needed because of how a plan is shaped, not because of anything about an
   * ESC: the FC's own action ends with a `save` that reboots the board, and
   * `applyPlan` moves straight on to the passthrough actions that depend on
   * it. Without this the ESC action fails on a link that was always going to
   * come back on its own.
   */
  readonly reacquireSerial?: (reason: string) => Promise<void>;
  readonly aircraftId: string;
  /** Which motor output this ESC is on (0-based). One adapter per ESC. */
  readonly escIndex: number;
  /**
   * The firmware to write, already parsed.
   *
   * Not resolved lazily inside `apply()` on purpose: the image is either a
   * hash-verified artifact heliup pinned or a file the operator picks — and a
   * file picker needs a user gesture, which a plan run no longer has. Resolve
   * it in the click that starts the plan.
   *
   * OPTIONAL, because a run made only of RESTORE steps has no image to choose:
   * its bytes come out of the backup store, named by the step. A `flash` action
   * with no image is refused before passthrough is entered.
   */
  readonly image?: Uint8Array;
  /** Where the source file says the image belongs (Intel HEX carries this). */
  readonly imageStartAddress?: number;
  /**
   * The AM32 version this image IS. Checked against the action's target before
   * anything is erased — flashing a 2.20 image for an action that asks for
   * 2.21 is wrong firmware, and nothing downstream would notice.
   */
  readonly imageVersion?: string;
  /**
   * Settings that go WITH this image on THIS ESC (the manifest's
   * `escSettings` for this index), applied inside the flash once the image
   * verifies. A flash whose settings did not land fails the step — the
   * aircraft is not in the state the plan described, and for the bundle that
   * exists today (main motor coast) that state brakes the rotor at motor-off.
   */
  readonly settingsEdits?: readonly { readonly field: string; readonly value: number }[];
  readonly settingsEditsReason?: string;
  readonly backups: EscBackupStore;
  /**
   * The registry, so a completed write records itself in the device's journal.
   * Optional: absent changes nothing about the write's safety envelope, only
   * whether the history knows about it.
   */
  readonly registry?: Registry;
  /** Show the flash plan and return true only on an explicit yes. */
  readonly confirm: (lines: readonly string[]) => Promise<boolean>;
  /** Asked only when the FC cannot measure the pack at all. */
  readonly confirmUnmeasuredPack?: (reason: string) => Promise<boolean>;
  readonly msp?: MspClientOptions;
  readonly fourWay?: FourWayClientOptions;
  /** ESC settle window for the read-only scan; see `PASSTHROUGH_SETTLE_MS`. */
  readonly settleMs?: number;
  readonly onLog?: LogFn;
  readonly onProgress?: ProgressFn;
  readonly now?: () => Date;
}

interface EscUpdateRecord {
  readonly verified: boolean;
  readonly settingsIntact: boolean;
  readonly reset: boolean;
  readonly backupId: string;
  readonly target?: string;
}

interface PendingPassthrough<T extends AppLink> extends EscPassthroughSession {
  readonly transport: T;
}

export class EscDeviceAdapter<T extends AppLink> implements DeviceAdapter, ActionAwareAdapter {
  readonly device: DeviceKind = 'esc';
  private lastUpdate: EscUpdateRecord | undefined;
  private pendingPassthrough: PendingPassthrough<T> | undefined;

  constructor(private readonly options: EscAdapterOptions<T>) {}

  /** The last update this adapter ran, for a caller assembling a report. */
  get lastResult(): EscUpdateRecord | undefined {
    return this.lastUpdate;
  }

  /** Wired to `ApplyHooks.onActionStart`; see `ActionAwareAdapter`. */
  beginAction(action: PlanAction): void {
    if (action.device !== this.device) return;
    // A verify must never answer with a previous action's evidence.
    this.lastUpdate = undefined;
    // If a prior action aborted between backup() and apply(), detach the stale
    // listener and abandon the session cleanly without racing on the wire.
    this.discardStalePassthrough();
  }

  async detect(): Promise<DetectedVersion | null> {
    const entry = (await this.scan()).escs.find((esc) => esc.index === this.options.escIndex);
    const info = entry?.info;
    if (info === undefined) return null;
    if (info.version === 'unknown') {
      // An unrecognised signature means heliup does not know where this ESC
      // keeps anything. Reporting "unknown" as a version would make `satisfies`
      // return false and render it as out of date — which invites a flash off a
      // reading heliup never understood. Not detected is the honest answer.
      this.log(
        `ESC ${this.options.escIndex}: unrecognised AM32 signature 0x${info.signature.toString(16)} — ` +
          'reporting it as not detected rather than guessing a version',
      );
      return null;
    }
    return { component: 'am32', version: info.version, source: 'msp' };
  }

  /**
   * Read this ESC's settings page before anything is written to it, opening
   * the single 4-way passthrough session that `apply()` will reuse.
   *
   * Everything here is read-only (`testAlive` and `readAm32Info` issue no
   * write, erase or reset), so every refusal below costs nothing: the catch
   * block exits 4-way and retakes MSP, and the executor turns the throw into
   * "backup failed, device untouched".
   *
   * Never returns null. `null` means "this device genuinely has nothing to
   * back up", and an ESC with a settings page is never that — a flash that
   * quietly changed motor direction or timing is a crash on a heli's tail
   * motor, and this is the copy that proves it did not.
   */
  async backup(): Promise<BackupArtifact | null> {
    this.discardStalePassthrough();
    const { escIndex } = this.options;
    const transport = await this.link(`reconnecting to read ESC ${escIndex}`);
    this.options.session.handOver(`ESC ${escIndex} 4-way interface`);
    let client: FourWayClient | undefined;
    let battery: BatteryState | undefined;
    try {
      battery = await enterPassthroughSamplingPack(transport, this.log, {
        ...(this.options.msp !== undefined ? { msp: this.options.msp } : {}),
        ...(this.options.settleMs !== undefined ? { settleMs: this.options.settleMs } : {}),
      });
      client = new FourWayClient(transport, this.options.fourWay ?? { timeoutMs: 5000 });
      client.attach();
      await client.testAlive();
      let info;
      try {
        info = await readAm32Info(client, escIndex);
      } catch (readError) {
        const detail = faultDetail(readError);
        throw new Error(`ESC ${escIndex} could not be read (${detail}) — nothing was written`, {
          cause: readError,
        });
      }
      if (info === undefined) {
        throw new Error(
          `ESC ${escIndex} could not be read (EEPROM page too short to identify) — nothing was written`,
        );
      }
      const settings = info.raw;
      if (settings === undefined) {
        throw new Error(`ESC ${escIndex} answered without a settings page to back up`);
      }
      this.pendingPassthrough = {
        transport,
        client,
        ...(battery !== undefined ? { battery } : {}),
      };
      return {
        device: this.device,
        label:
          `AM32 ESC ${escIndex} settings` +
          (info.name !== undefined ? ` (${info.name} ${info.version})` : ''),
        takenAt: this.now().toISOString(),
        data: settings,
      };
    } catch (error) {
      if (client !== undefined) {
        await this.closePassthrough(
          { transport, client, ...(battery !== undefined ? { battery } : {}) },
          `ESC ${escIndex} backup failed`,
          `ESC ${escIndex} backup failed mid-passthrough`,
        );
      } else {
        this.options.session.abandon(`ESC ${escIndex} backup failed entering passthrough`);
      }
      throw error;
    }
  }

  async apply(context: ApplyContext): Promise<void> {
    const { action } = context;
    const { escIndex, imageVersion } = this.options;
    const pending = this.pendingPassthrough;
    this.pendingPassthrough = undefined;
    let closeSummary = `ESC ${escIndex} closed`;
    let closeAbandonReason = `ESC ${escIndex} work failed mid-passthrough`;

    try {
      // **THE SETTINGS PAGE IS ITS OWN STEP AND ITS OWN CODE PATH.** One page,
      // not 27 KB; it changes how the MOTOR BEHAVES rather than what code runs.
      // It leaves before the flash branch because everything below is about
      // writing an application image.
      if (action.kind === 'restore-settings') {
        closeSummary = `ESC ${escIndex} settings restored`;
        await this.restoreSettingsPage(action, pending);
        return;
      }
      if (action.kind !== 'flash' && action.kind !== 'restore-image') {
        throw new Error(`the ESC adapter cannot run a "${action.kind}" action`);
      }
      const progress = context.onProgress ?? this.options.onProgress;
      const log = this.log;

      // A RESTORE IS THE SAME WRITE WITH A DIFFERENT SOURCE OF BYTES, and that is
      // the whole reason it is a plan step rather than a button. It was one —
      // `Restore firmware…` on the ESC card, with its own image choice, its own
      // confirmation and its own pack gate, calling `restoreAircraftEsc` and
      // never `applyPlan`. Here it goes through the executor's backup-first rule,
      // the queue, the closure and the one confirmation, exactly like a flash.
      const backup =
        action.kind === 'restore-image' ? await this.requireBackup(action) : undefined;
      if (action.kind === 'flash') {
        if (this.options.image === undefined) {
          throw new Error(`no firmware image was chosen for ESC ${escIndex}`);
        }
        if (
          imageVersion !== undefined &&
          action.target !== undefined &&
          imageVersion !== action.target
        ) {
          // Refused here, before passthrough is even entered: an image for another
          // version is wrong firmware, and no check further down would catch it.
          throw new Error(
            `the supplied image is AM32 ${imageVersion} but this action targets ${action.target}`,
          );
        }
      }

      const passthrough: EscPassthroughSession | undefined =
        pending !== undefined
          ? {
              client: pending.client,
              ...(pending.battery !== undefined ? { battery: pending.battery } : {}),
            }
          : undefined;
      const transport =
        pending !== undefined
          ? pending.transport
          : await this.link(`reconnecting to update ESC ${escIndex}`);
      if (pending === undefined) {
        this.options.session.handOver(`ESC ${escIndex} 4-way interface`);
      }
      let outcome;
      try {
        outcome =
          backup !== undefined
            ? await restoreAircraftEsc({
                transport,
                ...(passthrough !== undefined ? { passthrough } : {}),
                aircraftId: this.options.aircraftId,
                escIndex,
                backup,
                backups: this.options.backups,
                ...(this.options.registry !== undefined
                  ? {
                      journal: {
                        registry: this.options.registry,
                        ...(action.artifact?.sha256 !== undefined
                          ? { artifactSha256: action.artifact.sha256 }
                          : {}),
                      },
                    }
                  : {}),
                confirm: this.options.confirm,
                ...(this.options.confirmUnmeasuredPack !== undefined
                  ? { confirmUnmeasuredPack: this.options.confirmUnmeasuredPack }
                  : {}),
                onLog: log,
                ...(progress !== undefined
                  ? {
                      onProgress: (written: number, total: number) => {
                        const fraction = total === 0 ? 1 : written / total;
                        const message = `restoring ESC ${escIndex}`;
                        progress(fraction, message, {
                          fraction,
                          phase: 'restoring',
                          facet: 'firmware',
                          deviceId: `esc-${escIndex}`,
                          message,
                        });
                      },
                    }
                  : {}),
              })
            : await updateAircraftEsc({
                transport,
                ...(passthrough !== undefined ? { passthrough } : {}),
                aircraftId: this.options.aircraftId,
                escIndex,
                image: this.options.image!,
                ...(this.options.imageStartAddress !== undefined
                  ? { imageStartAddress: this.options.imageStartAddress }
                  : {}),
                backups: this.options.backups,
                ...(imageVersion !== undefined ? { version: imageVersion } : {}),
                ...(this.options.settingsEdits !== undefined
                  ? { settingsEdits: this.options.settingsEdits }
                  : {}),
                ...(this.options.settingsEditsReason !== undefined
                  ? { settingsEditsReason: this.options.settingsEditsReason }
                  : {}),
                ...(this.options.registry !== undefined
                  ? {
                      journal: {
                        registry: this.options.registry,
                        ...(action.artifact?.sha256 !== undefined
                          ? { artifactSha256: action.artifact.sha256 }
                          : {}),
                      },
                    }
                  : {}),
                confirm: this.options.confirm,
                ...(this.options.confirmUnmeasuredPack !== undefined
                  ? { confirmUnmeasuredPack: this.options.confirmUnmeasuredPack }
                  : {}),
                onLog: log,
                ...(progress !== undefined
                  ? {
                      onProgress: (written: number, total: number) => {
                        const fraction = total === 0 ? 1 : written / total;
                        const verifying = total > 0 && written >= total;
                        const message = verifying
                          ? `verifying ESC ${escIndex}`
                          : `writing ESC ${escIndex}`;
                        progress(fraction, message, {
                          fraction,
                          phase: verifying ? 'verifying' : 'writing',
                          facet: 'firmware',
                          deviceId: `esc-${escIndex}`,
                          message,
                        });
                      },
                    }
                  : {}),
              });
      } catch (error) {
        if (pending === undefined) {
          // The FC's link state is unknown after a failed passthrough. Walk away
          // from the port — never close one whose device may be rebooting — and
          // let the app's reconnect path re-establish it.
          this.options.session.abandon(`ESC ${escIndex} work failed mid-passthrough`);
        }
        throw error;
      }

      this.lastUpdate = {
        verified: outcome.verified,
        settingsIntact: outcome.settingsIntact,
        reset: outcome.reset,
        backupId: outcome.backupId,
        ...(action.target !== undefined ? { target: action.target } : {}),
      };
      if (!outcome.reset) {
        // Cosmetic next to the other two: the image is written and read back by
        // this point, and the reset is deliberately the last thing tried.
        log(`ESC ${escIndex} did not restart — power-cycle the helicopter to run the new firmware`);
      }
      // Taking the link back is reported, never thrown: the ESC has been written
      // and read back by now, and a wedged FC link must not turn a good flash
      // into a failed action. That mistake has been made here before.
      progress?.(1, `finishing ESC ${escIndex}`, {
        fraction: 1,
        phase: 'finishing',
        facet: 'firmware',
        deviceId: `esc-${escIndex}`,
        message: `finishing ESC ${escIndex}`,
      });
      closeSummary = `ESC ${escIndex} updated`;
      closeAbandonReason = 'FC did not answer MSP after the 4-way interface';
      if (pending === undefined) {
        try {
          await this.retakeLink(closeSummary);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`WARNING: the FC did not answer MSP after the ESC work (${message}) — reconnect it`);
          this.options.session.abandon(closeAbandonReason);
        }
      }
      const edits = 'settingsEdits' in outcome ? outcome.settingsEdits : undefined;
      if (outcome.verified && outcome.settingsIntact && edits !== undefined && !edits.verified) {
        throw new Error(
          `ESC ${escIndex}'s new firmware verified, but the settings that go with it did NOT land` +
            (edits.skipped !== undefined ? ` (${edits.skipped})` : '') +
            (edits.error !== undefined ? ` (${edits.error})` : '') +
            ` — set ${edits.changes.map((c) => c.field).join(', ') || 'them'} before flying` +
            ` (backup ${outcome.backupId})`,
        );
      }
      if (!outcome.verified || !outcome.settingsIntact) {
        throw new Error(
          `ESC ${escIndex} did not verify clean` +
            (!outcome.verified ? ' — the read-back does not match the image' : '') +
            (!outcome.settingsIntact ? ' — the settings page changed' : '') +
            ` (backup ${outcome.backupId})`,
        );
      }
    } finally {
      if (pending !== undefined) {
        await this.closePassthrough(pending, closeSummary, closeAbandonReason);
      }
    }
  }

  /**
   * What the flash PROVED, reported without touching the ESC again.
   *
   * Two hardware facts make a fresh read here wrong rather than merely
   * wasteful. The reset at the end of the update takes the ESC OUT of its
   * bootloader, and anything that then opens with `DeviceInitFlash` fails —
   * heliup shipped a verify after that reset once and it reported the first
   * complete hardware flash as `0x37 D_GENERAL_ERROR` on an image that was
   * correctly written. And the version an ESC reports lives in its settings
   * page, which a flash deliberately does NOT rewrite: the new firmware
   * updates it when it first boots, so between the write and a power cycle the
   * ESC still reports the OLD version. Asking it would produce a confident
   * wrong answer.
   *
   * So the evidence is the byte-exact read-back `updateEscFirmware` took
   * before the reset, plus the settings page surviving, plus the version this
   * image was declared to be. No apply, no evidence, and no evidence is false.
   */
  async verify(expectedVersion: string): Promise<boolean> {
    const outcome = this.lastUpdate;
    if (outcome === undefined) return false;
    if (!outcome.verified || !outcome.settingsIntact) return false;
    if (this.options.imageVersion !== undefined) {
      return this.options.imageVersion === expectedVersion;
    }
    // No declared image version: the read-back matched the image the caller
    // chose for this action, which is all that was ever checked.
    return outcome.target === undefined || outcome.target === expectedVersion;
  }

  /** The read-only sweep, with the link handed over and taken back around it. */
  private async scan(): Promise<EscScanResult> {
    const transport = await this.link(`reconnecting to read ESC ${this.options.escIndex}`);
    this.options.session.handOver(`ESC ${this.options.escIndex} 4-way interface (read-only)`);
    try {
      const scan = await scanEscs(transport, {
        ...(this.options.msp !== undefined ? { msp: this.options.msp } : {}),
        ...(this.options.fourWay !== undefined ? { fourWay: this.options.fourWay } : {}),
        ...(this.options.settleMs !== undefined ? { settleMs: this.options.settleMs } : {}),
        onLog: this.log,
      });
      await this.retakeLink('ESCs read');
      return scan;
    } catch (error) {
      this.options.session.abandon('ESC scan failed mid-passthrough');
      throw error;
    }
  }

  private discardStalePassthrough(): void {
    const stale = this.pendingPassthrough;
    this.pendingPassthrough = undefined;
    if (stale === undefined) return;
    stale.client.detach();
    this.options.session.abandon(`ESC ${this.options.escIndex} aborted mid-passthrough`);
  }

  private async closePassthrough(
    pending: PendingPassthrough<T>,
    summary: string,
    abandonReason: string,
  ): Promise<void> {
    let exited = false;
    try {
      await pending.client.exit();
      exited = true;
    } catch (exitError) {
      const message = exitError instanceof Error ? exitError.message : String(exitError);
      this.log(`WARNING: could not leave the 4-way interface (${message}) — reconnect the FC`);
    }
    pending.client.detach();
    if (exited) {
      try {
        await this.retakeLink(summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`WARNING: the FC did not answer MSP after the ESC work (${message}) — reconnect it`);
        this.options.session.abandon(abandonReason);
      }
    } else {
      this.options.session.abandon(abandonReason);
    }
  }

  /**
   * The stored backup a restore step names, or a refusal.
   *
   * Looked up HERE rather than resolved when the step was staged, because a
   * backup is 27 KB of binary and the queue may sit on screen for a long time
   * before it is committed — and because a step that names a backup the store
   * no longer holds must fail BEFORE passthrough is entered, where refusing
   * still costs nothing. The bytes are checked against their own hash inside
   * `restoreAircraftEsc`, which is where that check belongs.
   */
  private async requireBackup(action: PlanAction): Promise<StoredEscBackup> {
    const { backupId } = action;
    if (backupId === undefined) {
      throw new Error(`ESC ${this.options.escIndex}: this restore step names no backup`);
    }
    const backup = await this.options.backups.get(backupId);
    if (backup === undefined) {
      throw new Error(`backup ${backupId} is no longer stored — nothing was written`);
    }
    return backup;
  }

  /**
   * Put a stored settings page back: one page, and never the application.
   *
   * Deliberately not folded into the firmware restore. That one changes what
   * CODE runs; this changes how the MOTOR BEHAVES — direction, timing, startup
   * tune — and an operator must not reach for the 27 KB operation to fix a
   * one-page problem. They are two steps in the queue for the same reason.
   */
  private async restoreSettingsPage(
    action: PlanAction,
    pending?: PendingPassthrough<T>,
  ): Promise<void> {
    const { escIndex } = this.options;
    const backup = await this.requireBackup(action);
    if (backup.escIndex !== escIndex) {
      throw new Error(
        `backup ${backup.id} was taken from ESC ${backup.escIndex}, and this is ESC ${escIndex}`,
      );
    }
    const passthrough: EscPassthroughSession | undefined =
      pending !== undefined
        ? {
            client: pending.client,
            ...(pending.battery !== undefined ? { battery: pending.battery } : {}),
          }
        : undefined;
    const transport =
      pending !== undefined
        ? pending.transport
        : await this.link(`reconnecting to restore ESC ${escIndex} settings`);
    if (pending === undefined) {
      this.options.session.handOver(`ESC ${escIndex} 4-way interface`);
    }
    let outcome;
    try {
      outcome = await restoreAircraftEscSettings({
        transport,
        ...(passthrough !== undefined ? { passthrough } : {}),
        escIndex,
        page: backup.settings,
        ...(this.options.registry !== undefined
          ? {
              journal: {
                registry: this.options.registry,
                aircraftId: this.options.aircraftId,
                note: `restored settings page from backup ${backup.id}`,
              },
            }
          : {}),
        confirm: this.options.confirm,
        onLog: this.log,
      });
    } catch (error) {
      if (pending === undefined) {
        this.options.session.abandon(`ESC ${escIndex} settings restore failed mid-passthrough`);
      }
      throw error;
    }
    if (pending === undefined) {
      try {
        await this.retakeLink(`ESC ${escIndex} settings restored`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`WARNING: the FC did not answer MSP after the settings restore (${message})`);
        this.options.session.abandon('FC did not answer MSP after the 4-way interface');
      }
    }
    if (!outcome.verified) {
      throw new Error(`ESC ${escIndex} settings page did not read back as written`);
    }
  }

  /**
   * The live link, reconnecting first if the previous action left the FC
   * rebooting. Asked for at the moment it is needed and never stored — a
   * transport held across an await is a handle that can go stale.
   */
  private async link(reason: string): Promise<T> {
    if (this.options.session.transport === undefined && this.options.reacquireSerial !== undefined) {
      this.log(reason);
      await this.options.reacquireSerial(reason);
    }
    return this.options.session.requireLive();
  }

  /**
   * Prove the FC took the link back after passthrough, and say so in the
   * session — otherwise the phase stays "handed over" and nothing else may
   * touch a link that is in fact fine.
   */
  private async retakeLink(summary: string): Promise<void> {
    const transport = this.options.session.transport;
    if (transport === undefined) throw new Error('the link did not survive the 4-way interface');
    // The FC is often still settling when the ESC resets and the 4-way
    // interface closes, so give it a few tries before calling the link lost.
    let lastError: unknown;
    let answered = false;
    for (let attempt = 0; attempt < 5 && !answered; attempt++) {
      if (attempt > 0) await sleep(600);
      const client = new MspClient(transport, this.options.msp);
      try {
        await client.open();
        await client.request(MSP.API_VERSION);
        answered = true;
      } catch (error) {
        lastError = error;
        this.log(`FC not answering yet (attempt ${attempt + 1} of 5)`);
      } finally {
        client.detach();
      }
    }
    if (!answered) throw lastError instanceof Error ? lastError : new Error(String(lastError));
    await this.options.session.adopt(transport, summary);
  }

  private get log(): LogFn {
    return this.options.onLog ?? ((): void => undefined);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}
