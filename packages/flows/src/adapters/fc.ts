// SPDX-License-Identifier: GPL-3.0-only

/**
 * The flight controller as a `DeviceAdapter`.
 *
 * The FC is the hard one, and it is why this layer did not exist: applying its
 * action DESTROYS AND RECREATES ITS OWN TRANSPORT. The sequence is
 *
 *   diff all → CLI `dfu` → the board re-enumerates as a USB DFU device →
 *   mass erase → write → manifestation reboot → it re-enumerates as serial →
 *   reconnect → replay the dump → `save` → it reboots again
 *
 * and `applyPlan` calls `apply()` exactly once and awaits it. That works, and
 * the reason it works is worth writing down, because it is not obvious:
 *
 *   - The manifestation reboot needs no power cycle
 *     (`docs/m2-hardware-validation.md` §2), so nobody has to touch the
 *     aircraft in the middle of the sequence.
 *   - Reclaiming the serial port afterwards needs no user gesture:
 *     `navigator.serial.getPorts()` returns the port this origin was already
 *     granted, and the app already reconnects that way from a timer
 *     (`autoReconnect`). Hence `reacquireSerial`.
 *   - Reclaiming the DFU device needs no gesture EITHER, but only when the
 *     bootloader is already authorized (`navigator.usb.getDevices()`).
 *     `requestDevice()` — which IS the WebUSB permission grant — requires
 *     transient user activation, and by the time `apply()` reaches DFU the
 *     click that started the plan is long gone. Chrome also keys the grant on
 *     serial number, and STM32 DFU bootloaders report none, so the grant may
 *     not survive a replug (see `transport/webdfu.ts`).
 *
 * That last point is why `acquireDfu` is a CALLBACK rather than something this
 * adapter does itself. When the device is already authorized the callback
 * returns immediately and the whole cycle is unattended; when it is not, the
 * callback is free to put a button on screen and resolve when the operator
 * clicks it — the picker then runs inside a real user gesture, which is the
 * only way a browser will ever show it. `apply()` simply awaits, for as long
 * as that takes.
 *
 * What this does NOT survive is the tab dying mid-flash: an in-flight
 * `applyPlan` is not resumable the way the app's persisted three-step flow is.
 * The snapshot is in the registry and the FC is in DFU, so nothing is lost —
 * but the plan run is.
 */

import {
  type ResolvedManifest,
  CliSession,
  MspClient,
  fingerprintSettingsDump,
  firmwareImageFingerprint,
  readFcIdentity,
  type ApplyContext,
  type ArtifactRef,
  type BackupArtifact,
  type CliSessionOptions,
  type DetectedVersion,
  type DeviceAdapter,
  type DeviceKind,
  type DfuTransport,
  type FlatImage,
  type MspClientOptions,
  type PlanAction,
  type Registry,
  type RestoreReport,
} from '@heliup/core';
import type { LinkSession } from '../state/session.js';
import {
  flashImage,
  prepareArtifact,
  type BoardConfigSource,
  restoreSettings,
  snapshotAndEnterBootloader,
} from '../flash/flashFlow.js';
import type { ArtifactFetch, ArtifactLocator } from '../flash/artifacts.js';
import { captureSettingsSnapshot } from '../detect.js';
import { stripBoardIdentityLines } from '../flash/boardChoice.js';
import type { ActionAwareAdapter, AppLink, LogFn, ProgressFn } from './types.js';

export interface FcAdapterOptions<T extends AppLink> {
  /** The one owner of the USB link. Never cached — asked afresh at each step. */
  readonly session: LinkSession<T>;
  readonly registry: Registry;
  readonly aircraftId: string;
  /**
   * Hand back a DFU transport for the bootloader the FC re-enumerated as.
   *
   * May take as long as it likes: on a browser that has not yet been granted
   * this device, the only legal way to get one is to await an operator click
   * and call `requestDevice()` inside that click's handler.
   */
  readonly acquireDfu: (reason: string) => Promise<DfuTransport>;
  /**
   * Get the serial link back after the FC rebooted. Must leave a LIVE link
   * adopted into the session (`session.adopt`) or throw; resolving without one
   * is reported here as a failure rather than silently flashing on.
   */
  readonly reacquireSerial: (reason: string) => Promise<void>;
  /*
   * There was an `artifactFor` override here. It is gone, and its reason went
   * first: it existed because `detectAircraft` stored the FC's BOARD name
   * (GOOSKY_F4MINI) in `Aircraft.hardwareTarget` while the manifest keys images
   * by MCU TARGET name (STM32F405), so every plan built from a real detection
   * resolved no artifact. `detect.ts` stores the target name now, the planner
   * resolves the image correctly, and nothing ever passed the override — it was
   * a hook for a bug that had been fixed, with a doc comment still describing
   * that bug as current. The artifact comes off the action.
   */
  /**
   * The BOARD's configuration for a unified firmware image.
   *
   * A second, independent lookup from `artifactFor`, and both are needed to
   * flash one aircraft: that one answers "which image for this MCU"
   * (STM32F405), this one answers "which helicopter is this" (GSKY-
   * GOOSKY_F4MINI). heliup shipped only the first, so every FC it flashed came
   * up as a generic F405 with no motor or servo pins, no gyro orientation and
   * no ESC telemetry — none of which a settings restore returns.
   *
   * Resolved by the app rather than here because it keys off the LIVE board
   * identity (`MSP_BOARD_INFO`), not off anything in the plan.
   */
  readonly boardConfigFor?: (action: PlanAction) => BoardConfigSource | undefined;
  /**
   * Lets the pre-flash snapshot DERIVE which baseline describes what is about
   * to be erased. Without it the snapshot records no baseline and cannot be rolled back
   * to — safe, but it throws away the rollback this whole flow exists to make
   * possible.
   */
  readonly manifest?: ResolvedManifest;
  /** Fetch + hash-verify + parse. Overridable so tests need no network. */
  readonly prepareImage?: (artifact: ArtifactRef, label: string) => Promise<FlatImage>;
  /**
   * Where THIS HOST keeps its copy of an artifact, for the default
   * `prepareImage` — see `PrepareFirmwareOptions.locate`. Required, because the
   * one thing an adapter must never do is guess where to fetch a flight
   * controller's firmware from; a caller supplying its own `prepareImage`
   * answers the same question its own way and this then goes unused.
   */
  readonly locateArtifact: ArtifactLocator;
  /**
   * HOW this host fetches what `locateArtifact` names. The two travel
   * together: `@heliup/node`'s cache pairs a locator with a read-through
   * fetcher sharing one map, and pairing its locator with the global `fetch`
   * silently bypasses the cache — the exact bug that shape exists to prevent
   * (and, in a process, `fetch` cannot open the cache's local files at all).
   * Absent means the platform fetch, which is the browser's answer.
   */
  readonly fetchImpl?: ArtifactFetch;
  /**
   * Replay the pre-flash dump at the end of the flash. Default true, and the
   * default matters: a DFU mass erase takes the config sectors with it, board
   * identity included, and `planUpgrade` emits NO `restore-settings` action —
   * so unless something else in the plan puts the configuration back, the
   * flash must. Set false only when the plan carries its own restore action
   * for this FC (see `planRestoresFcSettings`).
   */
  readonly restoreAfterFlash?: boolean;
  readonly cli?: CliSessionOptions;
  readonly msp?: MspClientOptions;
  readonly onLog?: LogFn;
  readonly onProgress?: ProgressFn;
  /**
   * The restore's own report: how many lines the firmware rejected, and which
   * arming lines are being withheld until they are settled. The executor has
   * nowhere to put this and it is the operator's next task, so it goes to the
   * caller directly. Called AFTER the link is dropped, so the app's own
   * message about it is the one left on the status bar.
   */
  readonly onRestoreReport?: (
    report: RestoreReport,
    context: { readonly fromVersion?: string; readonly toVersion?: string },
  ) => void;
  readonly now?: () => Date;
}

interface PendingFlash {
  readonly dump: string;
  readonly snapshotId: string;
  /** Prepared before the FC was touched; absent for a settings-only backup. */
  readonly image?: FlatImage;
  /** True once `dfu` has been sent and the board is in its bootloader. */
  bootloader: boolean;
  /**
   * The image carries a board config the OPERATOR confirmed for a board that
   * did not name itself — so the restore must not replay the old identity
   * lines over it (`stripBoardIdentityLines`).
   */
  readonly confirmedBoard?: boolean;
}

export class FcDeviceAdapter<T extends AppLink> implements DeviceAdapter, ActionAwareAdapter {
  readonly device: DeviceKind = 'fc';
  private expected: PlanAction | undefined;
  private pending: PendingFlash | undefined;
  /** The version read after manifestation — the evidence `verify` reports. */
  private flashedVersion: string | undefined;
  /** Library SHA-256 written & DFU-verified by `applyFlash`, when flashing a local library image. */
  private flashedLibrarySha256: string | undefined;
  private lastRestoreReport: RestoreReport | undefined;
  /** Set by `prepareImage`: the spliced config was operator-confirmed. */
  private preparedConfirmedBoard = false;

  constructor(private readonly options: FcAdapterOptions<T>) {}

  /** The last restore this adapter ran, for a caller assembling a report. */
  get lastRestore(): RestoreReport | undefined {
    return this.lastRestoreReport;
  }

  /**
   * Told by `ApplyHooks.onActionStart` which action is next, because
   * `backup()` is given no context and the FC's two backups are different
   * operations on different hardware states.
   *
   * An action for any OTHER device clears the expectation rather than being
   * ignored. The engine runs one action at a time, so nothing legitimate is
   * lost — and an expectation that outlives its action is the one way this
   * adapter could send a flight controller to its bootloader when the caller
   * only asked for a settings backup.
   */
  beginAction(action: PlanAction): void {
    this.expected = action.device === this.device ? action : undefined;
    // Evidence never carries across actions: a second flash that fails before
    // it can read the FC must not verify against the first one's reading.
    this.flashedVersion = undefined;
    this.flashedLibrarySha256 = undefined;
  }

  async detect(): Promise<DetectedVersion | null> {
    const transport = this.options.session.requireLive();
    const client = new MspClient(transport, this.options.msp);
    await client.open();
    try {
      const identity = await readFcIdentity(client);
      return { component: 'rotorflight', version: identity.fcVersion, source: 'msp' };
    } finally {
      // detach, never close: the link belongs to the session, and a CLI
      // session may follow on it immediately.
      client.detach();
    }
  }

  /**
   * The pre-flash backup, and the only thing standing between a mass erase and
   * a wiped helicopter.
   *
   * For a flash it does three things IN THIS ORDER, and the order is the whole
   * point:
   *
   *   1. fetch, hash-verify and parse the image. Nothing has been touched yet,
   *      so an artifact that will not verify fails the BACKUP — which the
   *      executor reports as "backup failed, device untouched", literally true.
   *   2. capture a fresh `diff all` and store it as a snapshot.
   *   3. send `dfu` — in the SAME CLI session as the dump, so there is no
   *      window in which heliup could flash without the snapshot it just took.
   *
   * For anything else (a `restore-settings` action) it captures the dump and
   * leaves the FC flying: whatever is about to be replayed over the top, the
   * operator must be able to get back to what was there.
   */
  async backup(): Promise<BackupArtifact | null> {
    const takenAt = this.now().toISOString();
    const log = this.log;
    // Consumed, not merely read: one `beginAction` authorises exactly one
    // pre-flash backup, so a second call cannot drop the board to DFU again.
    const expected = this.expected;
    this.expected = undefined;
    if (expected?.kind === 'flash') {
      const image = await this.prepareImage(expected);
      const transport = this.options.session.requireLive();
      const { snapshot, dump } = await snapshotAndEnterBootloader({
        ...(this.options.manifest !== undefined ? { manifest: this.options.manifest } : {}),
        transport,
        registry: this.options.registry,
        aircraftId: this.options.aircraftId,
        ...(this.options.cli !== undefined ? { cli: this.options.cli } : {}),
        onLog: log,
      });
      this.pending = {
        dump,
        snapshotId: snapshot.id,
        image,
        bootloader: true,
        ...(this.preparedConfirmedBoard ? { confirmedBoard: true } : {}),
      };
      // The board is re-enumerating. NEVER close a port whose device is
      // rebooting — that wedges Chrome on macOS.
      this.options.session.abandon('FC dropping to the DFU bootloader');
      return {
        device: this.device,
        label: `pre-flash diff all → snapshot ${snapshot.id}`,
        takenAt,
        data: dump,
      };
    }

    const transport = this.options.session.requireLive();
    log('capturing diff all before the restore…');
    const snapshot = await captureSettingsSnapshot({
      ...(this.options.manifest !== undefined ? { manifest: this.options.manifest } : {}),
      transport,
      registry: this.options.registry,
      aircraftId: this.options.aircraftId,
      ...(this.options.cli !== undefined ? { cli: this.options.cli } : {}),
    });
    const dump = snapshot.settingsDump ?? '';
    if (dump.trim() === '') {
      throw new Error('the FC returned an empty diff all — refusing to treat that as a backup');
    }
    this.pending = { dump, snapshotId: snapshot.id, bootloader: false };
    // Leaving the CLI reboots the FC, so the link is gone either way.
    this.options.session.abandon('FC rebooting after the snapshot');
    return {
      device: this.device,
      label: `diff all → snapshot ${snapshot.id}`,
      takenAt,
      data: dump,
    };
  }

  async apply(context: ApplyContext): Promise<void> {
    switch (context.action.kind) {
      case 'flash':
        return this.applyFlash(context);
      case 'restore-settings':
        return this.applyRestore(context);
      default:
        throw new Error(
          `the flight controller adapter cannot run a "${context.action.kind}" action`,
        );
    }
  }

  /**
   * What the FC reports about itself, read AFTER manifestation and BEFORE the
   * restore's `save` — the last moment the link is certainly alive.
   *
   * Deliberately not a fresh read here. `save` reboots the board, so a read at
   * this point would be racing a re-enumeration, and a slow reconnect would
   * report a flash that plainly worked as a failure. Absent evidence is false,
   * never "probably fine".
   */
  async verify(expectedVersion: string): Promise<boolean> {
    if (this.flashedVersion === undefined) return false;
    if (
      this.flashedLibrarySha256 !== undefined &&
      expectedVersion.includes(this.flashedLibrarySha256.slice(0, 8))
    ) {
      // A local library image is identified by its SHA-256 rather than a
      // manifest version string: DFU read-back already verified the written
      // bytes and the FC booted back onto MSP (`this.flashedVersion` is set).
      return true;
    }
    const versionPart = expectedVersion.split(' ')[0]!;
    return this.flashedVersion === expectedVersion || this.flashedVersion === versionPart;
  }

  private async applyFlash(context: ApplyContext): Promise<void> {
    const { action } = context;
    const progress = context.onProgress ?? this.options.onProgress;
    const log = this.log;
    this.flashedVersion = undefined;
    this.flashedLibrarySha256 = undefined;

    const pending = this.pending;
    if (pending === undefined) {
      // The mass erase wipes the configuration sectors, board identity
      // included. Without the dump there is no way back, so there is no flash.
      throw new Error(
        'refusing to erase the flight controller: no pre-flash settings snapshot was captured',
      );
    }
    const image = pending.image ?? (await this.prepareImage(action));

    if (!pending.bootloader) {
      // The backup took a settings snapshot without dropping to DFU (nobody
      // told this adapter the action was a flash). The dump is still the fresh
      // one from moments ago — a reboot does not change stored configuration —
      // so drop to the bootloader now rather than flashing without one.
      await this.reacquire('reconnecting to send the FC to its bootloader');
      const transport = this.options.session.requireLive();
      const cli = await CliSession.enter(transport, this.options.cli);
      try {
        log('entering the DFU bootloader (serial link will drop)');
        await cli.rebootToBootloader();
      } catch (error) {
        cli.dispose();
        throw error;
      }
      pending.bootloader = true;
      this.options.session.abandon('FC dropping to the DFU bootloader');
    }

    const dfu = await this.options.acquireDfu(
      `flashing ${action.target ?? 'firmware'} over DFU`,
    );
    log(`mass erase + write of ${image.image.length} bytes starting…`);
    await flashImage({
      dfu,
      flat: image,
      ...(progress !== undefined
        ? {
            onProgress: (p) => {
              const fraction = p.bytesTransferred / p.totalBytes;
              const message = 'writing firmware';
              progress(fraction, message, {
                fraction,
                phase: 'writing',
                facet: 'firmware',
                deviceId: 'fc',
                message,
              });
            },
          }
        : {}),
    });
    pending.bootloader = false;
    log('write complete; leaving DFU — the FC reboots into the new firmware');

    await this.reacquire('FC flashed — waiting for it to come back on USB');
    // A manifest artifact has just been written, so the aircraft is back on
    // firmware heliup can name — clear any local-build marker. Not inferred
    // from the version changing: an operator's build can report EXACTLY the
    // version the manifest installs, so only "a verified artifact was written"
    // is evidence. Left set, every later snapshot would refuse a `baselineId`
    // it is entitled to and the tree would keep disclaiming firmware heliup chose.
    await this.options.registry.recordLocalBuild(this.options.aircraftId, undefined);
    this.flashedVersion = (await this.detect())?.version;
    this.flashedLibrarySha256 = action.artifact?.sha256;
    log(
      `FC reports ${this.flashedVersion ?? 'nothing'} after manifestation` +
        (action.target !== undefined ? ` (target ${action.target})` : ''),
    );
    // THE FLASH RECORDS ITSELF: a firmware-facet entry with cause `write`. The
    // content is a REF, not bytes — a manifest artifact is upstream-SOT, heliup
    // can always fetch it again, so the hash is the identity and the manifest
    // is the copy.
    if (action.artifact !== undefined) {
      await this.options.registry.appendJournal(this.options.aircraftId, {
        device: 'fc',
        facet: 'firmware',
        cause: 'write',
        provenance:
          'heliup wrote this verified manifest artifact over DFU and read the version the FC ' +
          'then reported',
        fingerprint: firmwareImageFingerprint({
          sha256: action.artifact.sha256,
          bytes: action.artifact.sizeBytes ?? 0,
        }),
        content: {
          kind: 'artifact',
          sha256: action.artifact.sha256,
          ...(action.artifact.url !== undefined ? { url: action.artifact.url } : {}),
        },
        ...(this.flashedVersion !== undefined
          ? { version: this.flashedVersion }
          : action.target !== undefined
            ? { version: action.target }
            : {}),
      });
    }

    // The snapshot is consumed HERE — after the erase, before the restore.
    // Earlier and a DFU device that failed to appear could not be retried
    // against the dump that is still perfectly good; later and a restore that
    // failed would leave this adapter able to erase the board a second time on
    // a dump that no longer describes it. Everything from here on works off
    // the local copy.
    let { dump } = pending;
    this.pending = undefined;
    if (pending.confirmedBoard === true || this.preparedConfirmedBoard) {
      // The config the operator confirmed now owns the board's identity.
      // Replaying the old `manufacturer_id GOOSK` over a spliced `GSKY` would
      // leave a board whose next flash keys on a config nobody pins.
      const stripped = stripBoardIdentityLines(dump);
      dump = stripped.dump;
      if (stripped.dropped.length > 0) {
        log(
          `not replaying the old board identity over the confirmed config: ${stripped.dropped.join(' · ')}`,
        );
      }
    }

    if (this.options.restoreAfterFlash === false) {
      log('leaving the settings restore to the plan');
      return;
    }
    await this.replay(dump, {
      ...(action.current !== undefined ? { fromVersion: action.current } : {}),
      ...(action.target !== undefined ? { toVersion: action.target } : {}),
      ...(progress !== undefined ? { progress } : {}),
    });
  }

  private async applyRestore(context: ApplyContext): Promise<void> {
    const { action } = context;
    const snapshotId = action.snapshotId;
    if (snapshotId === undefined) {
      throw new Error('restore-settings action carries no snapshot id');
    }
    const snapshot = this.options.registry.getSnapshot(this.options.aircraftId, snapshotId);
    const dump = snapshot.settingsDump;
    if (dump === undefined || dump.trim() === '') {
      throw new Error(`snapshot ${snapshotId} has no settings dump to restore`);
    }
    if (snapshot.origin === 'import' && snapshot.identityVerified !== true) {
      // Another airframe's servo trims and swashplate geometry. It was imported
      // behind an explicit override; say so again at the moment it goes on.
      this.log(
        'WARNING: this config was imported and its mcu_id never matched this board — check ' +
          'servo trims, travel limits and swashplate geometry before flying.',
      );
    }
    if (!this.options.session.isLive) {
      await this.reacquire('reconnecting to restore the settings');
    }
    const progress = context.onProgress ?? this.options.onProgress;
    await this.replay(dump, {
      ...(snapshot.versions.rotorflight !== undefined
        ? { fromVersion: snapshot.versions.rotorflight }
        : {}),
      ...(progress !== undefined ? { progress } : {}),
    });
  }

  /**
   * Replay a dump and commit it. Arming stays withheld — `restoreSettings`
   * holds back the BOXARM mapping until every rejected line has been settled,
   * so a restore with rejections cannot leave a flyable aircraft carrying
   * silently defaulted settings.
   */
  private async replay(
    dump: string,
    options: {
      readonly fromVersion?: string;
      readonly toVersion?: string;
      readonly progress?: ProgressFn;
    },
  ): Promise<void> {
    const { progress } = options;
    // The board this is going ONTO: its uid from the record, its firmware from
    // the action's target or, for a restore with no flash, from the FC itself.
    const stm32Uid = this.options.registry.getAircraft(this.options.aircraftId).stm32Uid;
    const firmwareVersion =
      options.toVersion ?? this.flashedVersion ?? (await this.detect())?.version;
    const report = await restoreSettings({
      transport: this.options.session.requireLive(),
      dump,
      ...(stm32Uid !== undefined && firmwareVersion !== undefined
        ? { accCalibration: { stm32Uid, firmwareVersion } }
        : {}),
      onLog: (message) => this.log(message),
      ...(this.options.cli !== undefined ? { cli: this.options.cli } : {}),
      ...(progress !== undefined
        ? {
            onProgress: (sent, total) => {
              const fraction = total === 0 ? 1 : sent / total;
              const message = 'restoring settings';
              progress(fraction, message, {
                fraction,
                phase: 'restoring',
                facet: 'settings',
                deviceId: 'fc',
                message,
              });
            },
          }
        : {}),
    });
    this.lastRestoreReport = report;
    // Drop the link BEFORE saying anything about the restore: `save` reboots
    // the FC, and a phase change replaces whatever the last message was. The
    // message that matters is the report's, so it has to come second.
    this.options.session.abandon('FC rebooting after the save');
    this.options.onRestoreReport?.(report, {
      ...(options.fromVersion !== undefined ? { fromVersion: options.fromVersion } : {}),
      ...(options.toVersion !== undefined ? { toVersion: options.toVersion } : {}),
    });
    if (!report.saved) {
      // The firmware declined to write EEPROM, so NOTHING persisted — and the
      // config sectors have just been mass-erased. This is the worst outcome
      // this flow has, and it must never read as a success.
      throw new Error(
        `the FC REFUSED to save — nothing persisted after the erase${
          report.saveWarning !== undefined ? `: ${report.saveWarning}` : ''
        }`,
      );
    }
    this.log(
      `restore committed with save (${report.errors.length} rejected, ` +
        `arming withheld: ${report.heldBack.length} line(s))`,
    );
    // The settings the FC now holds are the dump's — a settings-facet entry
    // with cause `restore`. The text pool stores the dump once however many
    // captures and restores carry it, so this costs a hash and a reference.
    await this.options.registry.appendJournal(this.options.aircraftId, {
      device: 'fc',
      facet: 'settings',
      cause: 'restore',
      provenance: 'heliup replayed this diff all over the CLI and the FC saved it',
      fingerprint: await fingerprintSettingsDump(dump),
      content: { kind: 'text', text: dump },
      ...(options.toVersion !== undefined ? { note: `restored onto ${options.toVersion}` } : {}),
    });
  }

  private async prepareImage(action: PlanAction): Promise<FlatImage> {
    const artifact = action.artifact;
    if (artifact === undefined) {
      throw new Error(
        `no rotorflight artifact resolved for ${action.target ?? 'this action'} — ` +
          'refusing to erase a flight controller with nothing to write',
      );
    }
    const label = `${action.component} ${action.target ?? ''}`.trim();
    // Unconditional for FC firmware: `prepareArtifact` refuses an image whose
    // board-configuration area is reserved and blank, and passing `undefined`
    // for the artifact is how "heliup has no config pinned for this board"
    // reaches that refusal rather than silently flashing a generic image.
    const boardConfig = this.options.boardConfigFor?.(action);
    this.preparedConfirmedBoard = boardConfig?.confirmed === true;
    const prepare =
      this.options.prepareImage ??
      ((ref: ArtifactRef, text: string) =>
        prepareArtifact(ref, {
          locate: this.options.locateArtifact,
          label: text,
          onLog: this.log,
          ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
          ...(boardConfig !== undefined ? { boardConfig } : {}),
        }));
    return prepare(artifact, label);
  }

  /** Ask the app to get the link back, and insist that it actually did. */
  private async reacquire(reason: string): Promise<void> {
    this.log(reason);
    await this.options.reacquireSerial(reason);
    if (this.options.session.transport === undefined) {
      throw new Error(`the serial link did not come back (${reason})`);
    }
  }

  private get log(): LogFn {
    return this.options.onLog ?? ((): void => undefined);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

/**
 * Does this plan restore the FC's settings as an action of its own?
 *
 * `planRollback` emits one (`fc-settings`); `planUpgrade` emits none, which is
 * exactly why the FC's flash restores by default — a DFU mass erase without a
 * restore is a wiped helicopter.
 */
export function planRestoresFcSettings(plan: {
  readonly actions: readonly PlanAction[];
}): boolean {
  return plan.actions.some(
    (action) => action.device === 'fc' && action.kind === 'restore-settings',
  );
}
