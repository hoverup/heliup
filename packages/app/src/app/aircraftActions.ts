// SPDX-License-Identifier: GPL-3.0-only

import {
  CliSession,
  MSP,
  MspClient,
  MspTimeoutError,
  deviceComponentOf,
  decodeFirmwareImage,
  escIndexOf,
  intentFor,
  isIntelHexBytes,
  sha256Hex,
  type Aircraft,
  type DeviceId,
  type FlatImage,
  type LibraryEntry,
  type ResolvedBaseline,
  type RxReading,
} from '@heliup/core';
import {
  EdgeTxSerialSdVolume,
  HELIUP_RADIO_MARKER_DIR,
  RecoveryCancelledError,
  applyBoardConfig,
  autoScanEscsIfPowered,
  autoScanRxIfCompatible,
  boardConfigSourceFor,
  createJobRunner,
  detectAircraftSession,
  escReadingsFrom,
  fcBuildFingerprint,
  installedFirmwareSha256Map,
  isSelfReboot,
  mountRadio,
  prepareArtifact,
  probeBatteryState,
  probeEdgeTxCli,
  probeEdgeTxFileAccess,
  readEdgeTxRadioMarker,
  recoverBoardInDfu,
  recoveryBoardConfigSource,
  resolveCrsfVersion,
  resolvePinnedEscImage,
  rxReadingFrom,
  scanAircraftEscs,
  scanAircraftRx,
  startAircraftJob,
  supportsPassthroughDtrReboot,
  type AircraftSession,
  type EscDiscoveryStatus,
  type RadioMount,
  type UsbRebootTiming,
  type RecoveryImage,
  type RecoverySnapshotOffer,
} from '@heliup/flows';
import {
  flashElrsReceiverController,
  resolveElrsBundle,
  resolveElrsFlashBinding,
} from '../controllers/elrsController.js';
import { vendoredArtifactPath } from '../flash/artifacts.js';
import { acquireDfuTransport } from '../transport/acquireDfu.js';
import { WebSerialTransport, getAuthorizedPort } from '../transport/webserial.js';
import { pickFile } from '../ui/files.js';
import type { ActionContext, NoticeTone } from './actions.js';
import { chooseDialog, confirmDialog, elrsFlashDialog } from './dialog.js';
import { errorMessage, hasSerialApi, openMenuPopover, sleep, type PopoverMenuItem } from './dom.js';
import {
  ActivityPhase,
  IDLE_BUSY,
  actionableChanges,
  activityFromProgress,
  activityLabel,
  baselineForElrsAircraft,
  deviceLabel,
  effectiveAircraftBaseline,
  findManifestVersionBySha256,
  firmwareFamilyLabel,
  isDevicePinned,
  manifestVersionsForComponent,
  newestSnapshot,
  withTargetIntents,
} from './state.js';

/**
 * Upstream Rotorflight PR fixing the BLHELI32/AM32 ESC telemetry stall after
 * 71m 35s uptime (`uint32_t` microsecond wrap in `blSensorProcess`).
 *
 * Workaround: when `MSP_BATTERY_STATE` reports 0V on a disarmed FC during
 * Refresh (`onRedetect`), rebooting the FC via CLI `exit` resets `currentTimeUs`
 * to 0 and restarts BLHELI32 DShot telemetry polling.
 */
const ROTORFLIGHT_ESC_TELEMETRY_WRAP_PR =
  'https://github.com/rotorflight/rotorflight-firmware/pull/641';

export interface AircraftActions {
  detectOnPort(port: SerialPort): Promise<void>;
  onRedetect(): Promise<void>;
  onConnect(options?: { readonly pickNew?: boolean }): Promise<void>;
  onDisconnect(): Promise<void>;
  reconnectAfterReboot(reason: string): Promise<void>;
  onApplyAircraftTemplate(aircraftId: string, chosen: string | undefined): Promise<void>;
  onRenameAircraft(aircraftId: string, name: string): Promise<void>;
  onConfigureDeviceTarget(
    aircraft: Aircraft,
    deviceId: DeviceId,
    anchor: HTMLElement,
  ): Promise<void>;
  onUnpinDevice(aircraft: Aircraft, deviceId: DeviceId): Promise<void>;
  onScanEscs(): Promise<void>;
  onScanRx(): Promise<void>;
  /** True when the receiver was written. */
  onFlashRx(aircraft: Aircraft): Promise<boolean>;
  onRequestAircraftUpdate(aircraft: Aircraft, targetBaseline?: ResolvedBaseline): Promise<void>;
  executeAircraftUpdate(aircraft: Aircraft, targetBaseline?: ResolvedBaseline): Promise<void>;
  onRecoverDfu(): Promise<void>;
}

export interface AircraftActionDeps {
  readonly onEdgeTxConnected?: () => Promise<void>;
}

export function createAircraftActions(
  ctx: ActionContext,
  deps: AircraftActionDeps = {},
): AircraftActions {
  const { manifest, migrationRules, registryPromise, readingsStore, byteStore, escBackups, session, log } = ctx;

  function syncLiveAircraft(updated: Aircraft): void {
    const live = ctx.getLiveSession();
    if (live?.aircraftId === updated.id) {
      ctx.setLiveSession(live.withAircraft(updated));
    }
  }

  function decodeStoredImage(bytes: Uint8Array, entry?: LibraryEntry): FlatImage {
    const decoded = decodeFirmwareImage(bytes, {
      fallbackStartAddress: entry?.startAddress ?? 0x08000000,
    });
    return { startAddress: decoded.startAddress, image: decoded.image };
  }

  async function detectOnPort(
    port: SerialPort,
    existingTransport?: WebSerialTransport,
    options?: { readonly waitForBatterySettle?: boolean },
  ): Promise<void> {
    const reg = await registryPromise;
    ctx.setRegistry(reg);
    let transport =
      session.transport?.serialPort === port
        ? session.transport
        : existingTransport?.serialPort === port
          ? existingTransport
          : undefined;
    let openedHere: WebSerialTransport | undefined;
    if (transport === undefined) {
      transport = openedHere = new WebSerialTransport(port);
      await transport.open();
    }
    const previous = ctx.getLiveSession();
    let opened: AircraftSession;
    try {
      opened = await detectAircraftSession({
        transport,
        registry: reg,
        readings: readingsStore,
        previous,
        onLog: (m) => log('link', m),
      });
    } catch (error) {
      // Nothing else holds a transport made here, and waitForReconnect retries
      // with a new one: left open, this one keeps the port claimed.
      await openedHere?.close().catch(() => undefined);
      throw error;
    }
    ctx.clearDeviceLive('rf');
    await session.adopt(
      transport,
      `${opened.detect.identity.variant} ${opened.detect.identity.fcVersion}`,
    );
    ctx.setLiveSession(opened);
    ctx.setSelection({ kind: 'aircraft', id: opened.aircraftId });
    ctx.renderAll();

    // Optional live pack reading for the header chip.
    const msp = new MspClient(transport, { timeoutMs: 800 });
    try {
      await msp.open();
      try {
        const battery = await probeBatteryState(msp, {
          ...(options?.waitForBatterySettle === true
            ? { maxAttempts: 8, waitOnZeroVoltageAttempts: 7, intervalMs: 500 }
            : { maxAttempts: 0 }),
          onLog: (m) => log('fc', `battery: ${m}`),
        });
        if (battery !== undefined) {
          log('fc', `battery: ${battery.voltage.toFixed(2)}V (${battery.cellCount}S)`);
          opened.observeBattery(battery);
          opened.observeTelemetry({ battery });
          ctx.setLiveSession(opened);
          ctx.renderMain();
        } else {
          log('fc', 'battery: no reading');
        }
      } finally {
        msp.detach();
      }
    } catch (error) {
      log('fc', `battery: open failed: ${errorMessage(error)}`);
    }
  }

  async function onRedetect(): Promise<void> {
    const port = session.transport?.serialPort;
    const ac = ctx.getLiveSession();
    if (port === undefined || ac === undefined) return;
    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: ac.aircraftId, deviceId: 'fc', phase: ActivityPhase.Refreshing },
    });
    try {
      await detectOnPort(port);
      const { rxRebooted, escStatus } = await discoverInUiOrder();
      const liveTransport = session.transport;
      // A receiver scan has already rebooted the FC; a second reboot wakes nothing new.
      if (escStatus === 'needs-battery' && !rxRebooted && liveTransport !== undefined) {
        // Workaround for Rotorflight BLHELI32 71.5-min microsecond wrap stall
        // (https://github.com/rotorflight/rotorflight-firmware/pull/641):
        // rebooting the disarmed FC via CLI `exit` resets `currentTimeUs` to 0
        // and wakes ESC telemetry without physically cycling the pack.
        log(
          'fc',
          `waking stalled BLHELI32 ESC telemetry via ${deviceLabel('fc')} reboot (workaround for ${ROTORFLIGHT_ESC_TELEMETRY_WRAP_PR})`,
        );
        const cli = await CliSession.enter(liveTransport);
        try {
          await cli.exit().catch(() => undefined);
        } finally {
          cli.dispose();
        }
        await reconnectAfterReboot('Waking ESC telemetry…');
        const wokenPort = session.transport?.serialPort;
        if (wokenPort !== undefined) {
          await detectOnPort(wokenPort, undefined, { waitForBatterySettle: true });
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      log('link', `refresh failed: ${message}`, 'error');
      ctx.setNotice(`Refresh failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onConnect(options?: { readonly pickNew?: boolean }): Promise<void> {
    if (!hasSerialApi()) {
      ctx.setNotice('Web Serial is unavailable in this browser.', 'error');
      return;
    }
    const pickNew = options?.pickNew === true;
    let port: SerialPort;
    if (pickNew) {
      try {
        port = await navigator.serial.requestPort();
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
          const message = errorMessage(error);
          log('link', `connect failed: ${message}`, 'error');
          ctx.setNotice(message, 'error');
        }
        return;
      }
      const live = ctx.getLiveSession();
      if (session.isLive && session.transport?.serialPort === port) {
        ctx.setNotice(`Already connected to ${live?.detect.aircraft.name ?? 'this aircraft'}.`, 'info');
        return;
      }
    } else {
      const remembered = await getAuthorizedPort();
      if (remembered !== undefined) {
        port = remembered;
      } else {
        try {
          port = await navigator.serial.requestPort();
        } catch (error) {
          if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
            const message = errorMessage(error);
            log('link', `connect failed: ${message}`, 'error');
            ctx.setNotice(message, 'error');
          }
          return;
        }
      }
    }

    ctx.setBusyState({ kind: 'global', label: 'Connecting…' });
    session.beginConnect();
    ctx.renderChrome();
    let probeTransport: WebSerialTransport | undefined;
    let detected = false;
    try {
      if (session.transport?.serialPort === port) {
        probeTransport = session.transport;
      } else {
        probeTransport = new WebSerialTransport(port);
        await probeTransport.open();
      }
      await detectOnPort(port, probeTransport);
      detected = true;
      ctx.clearNotice();
      const activeSession = ctx.getLiveSession();
      log(
        'link',
        activeSession !== undefined
          ? `connected to ${activeSession.detect.aircraft.name} (${activeSession.detect.identity.variant} ${activeSession.detect.identity.fcVersion})`
          : 'connected to aircraft',
      );
      const { rxRebooted, escStatus } = await discoverInUiOrder();
      if (escStatus === 'needs-battery' && !rxRebooted) {
        log(
          'esc',
          `if a flight pack is connected, Rotorflight BLHELI32 ESC telemetry can stall after 71.5 min uptime (${ROTORFLIGHT_ESC_TELEMETRY_WRAP_PR}) — click Refresh on ${deviceLabel('fc')} to wake it`,
          'warn',
        );
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') {
        if (probeTransport !== undefined && probeTransport !== session.transport) {
          await probeTransport.close().catch(() => undefined);
        }
        session.abandon('cancelled');
      } else {
        const originalMessage = errorMessage(error);
        const activeProbe =
          session.transport?.serialPort === port ? session.transport : probeTransport;
        const isEdgeTx =
          !detected && activeProbe !== undefined && activeProbe.isOpen
            ? await probeEdgeTxCli(activeProbe, { timeoutMs: 800, onLog: (m) => log('sd', m) })
            : false;
        if (isEdgeTx && activeProbe !== undefined) {
          const markerId = await readEdgeTxRadioMarker(activeProbe, {
            timeoutMs: 500,
            onLog: (m) => log('sd', m),
          });
          const reg = await registryPromise;
          ctx.setRegistry(reg);
          const radios = reg.listRadios();
          const matched = markerId !== undefined ? radios.find((r) => r.id === markerId) : undefined;
          let mounted: RadioMount | undefined;
          const hasFileAccess = await probeEdgeTxFileAccess(activeProbe, {
            timeoutMs: 500,
            onLog: (m) => log('sd', m),
          });
          if (hasFileAccess) {
            log('sd', 'EdgeTX CLI_FILE_ACCESS detected — reading EdgeTX and Lua versions over USB Serial');
            const cliVolume = new EdgeTxSerialSdVolume(activeProbe, { onLog: (m) => log('sd', m) });
            try {
              mounted = await mountRadio({
                volume: cliVolume,
                registry: reg,
                ...(matched?.sdId !== undefined ? { newCardId: () => matched.sdId! } : {}),
                onLog: (m) => log('sd', `${m}`),
              });
              ctx.setDeviceLive(mounted.radio.id, 'fw', true);
              ctx.setDeviceLive(mounted.radio.id, 'sd', true);
            } catch (mountError) {
              log('sd', `EdgeTX CLI_FILE_ACCESS read failed: ${errorMessage(mountError)}`, 'warn');
            }
          }
          await activeProbe.close().catch(() => undefined);
          await session.release();
          const radio =
            mounted !== undefined
              ? reg.getRadio(mounted.radio.id)
              : matched ?? radios[0] ?? (await reg.upsertRadio({ name: 'EdgeTX Radio' }));
          ctx.setSelection({ kind: 'radio', id: radio.id });
          ctx.setRadioMode('rf');
          ctx.selectRadioTab('overview');
          if (markerId !== undefined && matched === undefined) {
            log('sd', `EdgeTX marker ${markerId} not found in registry`);
          }
          log(
            'sd',
            matched !== undefined
              ? `EdgeTX transmitter detected (${radio.name}, matched via /${HELIUP_RADIO_MARKER_DIR}/${markerId})`
              : `EdgeTX transmitter detected (${radio.name})`,
          );
          ctx.setBusyState(IDLE_BUSY);
          ctx.renderAll();
          if (deps.onEdgeTxConnected !== undefined) {
            await deps.onEdgeTxConnected();
          } else {
            ctx.setNotice(
              'EdgeTX transmitter detected — click Scan on Internal RF Module to read ExpressLRS.',
              'info',
            );
          }
          return;
        }
        if (!detected && probeTransport !== undefined && probeTransport !== session.transport) {
          await probeTransport.close().catch(() => undefined);
        }
        const message =
          !detected && error instanceof MspTimeoutError && error.command === MSP.API_VERSION
            ? 'No Rotorflight flight controller or EdgeTX transmitter answered on this serial port.'
            : originalMessage;
        session.fail(message);
        log('link', `connect failed: ${message}`, 'error');
        ctx.setNotice(message, 'error');
      }
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  /**
   * The connect-time reads, in the order the rows are drawn: FC (already
   * detected) → ELRS receiver → ESCs. The receiver goes first because it is
   * quick and its FC reboot restarts the uptime clock, which wakes BLHELI32
   * telemetry stalled by the 71.5-minute wrap (ROTORFLIGHT_ESC_TELEMETRY_WRAP_PR)
   * before the ESCs are asked for. It is read only on an FC that leaves
   * passthrough by itself on DTR drop (`autoScanRxIfCompatible`).
   */
  async function discoverInUiOrder(): Promise<{
    readonly rxRebooted: boolean;
    readonly escStatus: EscDiscoveryStatus | undefined;
  }> {
    const rxRebooted = await discoverRx();
    // Read the port afresh: the reboot replaced the transport.
    const port = session.transport?.serialPort;
    const escStatus = port !== undefined ? await discoverEscs(port) : undefined;
    return { rxRebooted, escStatus };
  }

  /** Pack-gated ESC auto-scan on the live link; `undefined` when there is no live aircraft. */
  async function discoverEscs(port: SerialPort): Promise<EscDiscoveryStatus | undefined> {
    const live = ctx.getLiveSession();
    const transport = session.transport;
    if (live === undefined || transport === undefined) return undefined;
    const discovery = await autoScanEscsIfPowered({
      transport,
      registry: await registryPromise,
      session: live,
      readings: readingsStore,
      onStart: () => {
        ctx.setBusyState({
          kind: 'device',
          activity: { targetId: live.aircraftId, deviceId: 'esc', phase: ActivityPhase.Scanning },
        });
      },
      onLog: (m) => log('fc', m),
    });
    ctx.setEscDiscoveryStatus(discovery.status);
    if (discovery.status === 'scanned') {
      await redetectAfterEscScan(port);
    }
    return discovery.status;
  }

  /** Automatic receiver read on a compatible FC; true when the FC rebooted and came back. */
  async function discoverRx(): Promise<boolean> {
    const live = ctx.getLiveSession();
    const transport = session.transport;
    if (live === undefined || transport === undefined) return false;
    const auto = await autoScanRxIfCompatible({
      transport,
      registry: await registryPromise,
      session: live,
      readings: readingsStore,
      onStart: () => {
        ctx.setBusyState({
          kind: 'device',
          activity: { targetId: live.aircraftId, deviceId: 'rx', phase: ActivityPhase.Scanning },
        });
      },
      onLog: (m) => log('rx', m),
    });
    if (!auto.linkConsumed) return false;
    const version = auto.outcome?.recordedVersion;
    const failed = auto.status === 'failed';
    return settleAfterRxPassthrough(live, {
      hasDtrReboot: true,
      ...(auto.status === 'scanned' && auto.outcome !== undefined
        ? { scannedRx: rxReadingFrom(auto.outcome.result) }
        : {}),
      message: failed
        ? `${deviceLabel('rx')} scan failed: ${auto.reason ?? 'unknown error'}`
        : version !== undefined
          ? `${deviceLabel('rx')}: ${firmwareFamilyLabel('rx')} ${version}`
          : `${deviceLabel('rx')} scan finished`,
      tone: failed ? 'error' : version !== undefined ? 'ok' : 'info',
    });
  }

  /**
   * Time the FC's departure from and return to the USB bus. A browser that
   * raises no events leaves both unset, which teaches heliup nothing.
   */
  function watchUsbReboot(port: SerialPort | undefined): { stop(): UsbRebootTiming } {
    const serial = (globalThis.navigator as Navigator | undefined)?.serial;
    const startedAt = performance.now();
    let disconnectedAfterMs: number | undefined;
    let reconnectedAfterMs: number | undefined;
    const elapsed = (): number => Math.round(performance.now() - startedAt);
    const onGone = (event: Event): void => {
      if (event.target === port) disconnectedAfterMs ??= elapsed();
    };
    const onBack = (): void => {
      if (disconnectedAfterMs !== undefined) reconnectedAfterMs ??= elapsed();
    };
    serial?.addEventListener?.('disconnect', onGone);
    serial?.addEventListener?.('connect', onBack);
    return {
      stop: () => {
        serial?.removeEventListener?.('disconnect', onGone);
        serial?.removeEventListener?.('connect', onBack);
        return {
          ...(disconnectedAfterMs !== undefined ? { disconnectedAfterMs } : {}),
          ...(reconnectedAfterMs !== undefined ? { reconnectedAfterMs } : {}),
        };
      },
    };
  }

  /**
   * After any receiver passthrough: close the port (on a DTR-fixed build that
   * reboots the FC), wait for it, and put what was read on the session.
   * Returns true when the same aircraft came back on the link.
   */
  async function settleAfterRxPassthrough(
    ac: AircraftSession,
    options: {
      readonly hasDtrReboot: boolean;
      readonly scannedRx?: RxReading;
      readonly message: string;
      readonly tone: NoticeTone;
    },
  ): Promise<boolean> {
    const msg = options.message;
    // Close the port cleanly (do not abandon): on Rotorflight builds with the
    // DTR passthrough fix (PR #639), closing drops DTR and triggers a clean
    // FC reboot so we can auto-reconnect without a physical USB replug.
    const usb = watchUsbReboot(session.transport?.serialPort);
    await session.release().catch(() => {
      session.abandon(msg, false);
    });
    ctx.setBusyState(IDLE_BUSY);
    // Always logged: a notice is replaced by the next one, and a failure that
    // only ever reached the banner cannot be read back afterwards.
    log('rx', msg, options.tone === 'error' ? 'error' : 'info');
    if (options.tone === 'error') {
      ctx.setNotice(`${msg} — replug USB and battery if it does not reconnect`, 'error');
    }
    await waitForReconnect({
      reason: 'waiting for Flight Controller after receiver passthrough',
      aircraftId: ac.aircraftId,
      // A build that reboots itself is worth waiting for; one that needs a
      // replug is not, and the notice already says what to do.
      timeoutMs: options.hasDtrReboot ? 15_000 : 5_000,
      throwOnTimeout: false,
    });
    const timing = usb.stop();
    const reconnected = ctx.getLiveSession();
    if (session.isLive && reconnected?.aircraftId === ac.aircraftId) {
      if (!options.hasDtrReboot) {
        log(
          'link',
          `USB after closing the port: gone ${timing.disconnectedAfterMs ?? '—'} ms, back ${timing.reconnectedAfterMs ?? '—'} ms`,
        );
      }
      if (!options.hasDtrReboot && isSelfReboot(timing)) {
        await readingsStore
          .merge(ac.aircraftId, {
            passthroughSelfRebootBuild: fcBuildFingerprint(ac.detect.identity),
          })
          .catch(() => undefined);
        log('fc', `recorded DTR passthrough reboot support for this ${deviceLabel('fc')} build`);
      }
      if (options.scannedRx !== undefined) {
        reconnected.observe({ rx: options.scannedRx }, new Date().toISOString());
        ctx.setLiveSession(reconnected);
        ctx.renderAll();
      }
      return true;
    }
    if (!session.isLive) {
      session.abandon(msg, false);
      ctx.renderAll();
    }
    return false;
  }

  async function onDisconnect(): Promise<void> {
    if (session.transport === undefined) return;
    const activeAircraftId = ctx.getLiveSession()?.aircraftId;
    ctx.setBusyState({ kind: 'global', label: 'Disconnecting…' });
    try {
      await session.release();
      ctx.setLiveSession(undefined);
      ctx.setEscDiscoveryStatus(undefined);
      if (activeAircraftId !== undefined) ctx.clearMachineLiveDevices(activeAircraftId);
      ctx.clearDeviceLive('rf');
      log('link', 'disconnected');
    } catch (error) {
      log('link', `disconnect: ${errorMessage(error)}`);
      session.abandon('disconnected');
      ctx.setLiveSession(undefined);
      ctx.setEscDiscoveryStatus(undefined);
      if (activeAircraftId !== undefined) ctx.clearMachineLiveDevices(activeAircraftId);
      ctx.clearDeviceLive('rf');
    } finally {
      ctx.setPendingEscUpdate(undefined);
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function waitForReconnect(options: {
    readonly reason: string;
    readonly aircraftId?: string;
    readonly abandonFirst?: boolean;
    readonly timeoutMs?: number;
    readonly throwOnTimeout?: boolean;
  }): Promise<void> {
    const targetId = options.aircraftId ?? ctx.getLiveSession()?.aircraftId;
    if (options.abandonFirst === true) {
      session.abandon(options.reason);
    }
    log('link', `reconnecting: ${options.reason}`);
    if (targetId !== undefined) {
      ctx.setBusyState({
        kind: 'device',
        activity: {
          targetId,
          deviceId: 'fc',
          phase: ActivityPhase.Reconnecting,
        },
      });
    } else {
      ctx.setBusyState({ kind: 'global', label: 'Reconnecting…' });
    }
    try {
      await sleep(1500);
      const deadline = Date.now() + (options.timeoutMs ?? 15_000);
      let lastError: unknown;
      while (Date.now() < deadline) {
        const port = await getAuthorizedPort();
        if (port !== undefined) {
          try {
            await detectOnPort(port, undefined, { waitForBatterySettle: true });
            const live = ctx.getLiveSession();
            log(
              'link',
              live !== undefined ? `reconnected to ${live.detect.aircraft.name}` : 'reconnected',
            );
            return;
          } catch (error) {
            lastError = error;
            log('link', `reconnect retry: ${errorMessage(error)}`);
          }
        }
        await sleep(500);
      }
      if (options.throwOnTimeout === true) {
        throw new Error(
          lastError !== undefined
            ? `Flight Controller did not come back on USB (${errorMessage(lastError)}) — replug USB to reconnect.`
            : 'Flight Controller did not come back on USB — replug USB to reconnect.',
        );
      }
      log('link', 'reconnect timed out — reconnect when ready');
    } finally {
      if (options.throwOnTimeout !== true) {
        ctx.setBusyState(IDLE_BUSY);
        ctx.renderAll();
      }
    }
  }

  async function reconnectAfterReboot(reason: string): Promise<void> {
    await waitForReconnect({
      reason,
      abandonFirst: true,
      timeoutMs: 15_000,
      throwOnTimeout: false,
    });
  }

  async function onApplyAircraftTemplate(
    aircraftId: string,
    chosen: string | undefined,
  ): Promise<void> {
    const reg = await registryPromise;
    const template = chosen !== undefined ? manifest.tryBaseline(chosen) : undefined;
    if (chosen !== undefined && template === undefined) {
      ctx.setNotice(`Unknown template ${chosen}`, 'error');
      return;
    }
    const updated = await reg.applyAircraftTemplate(aircraftId, template);
    syncLiveAircraft(updated);
    log('app', template !== undefined ? `template ${template.id} applied` : 'template cleared');
    ctx.renderAll();
  }

  async function onRenameAircraft(aircraftId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (trimmed === '') return;
    const reg = await registryPromise;
    const updated = await reg.renameAircraft(aircraftId, trimmed);
    syncLiveAircraft(updated);
    log('app', `renamed aircraft to ${updated.name}`);
    ctx.renderAll();
  }

  type DeviceTargetChoice =
    | { readonly kind: 'unpin' }
    | { readonly kind: 'pin'; readonly version: string }
    | { readonly kind: 'local-hex' };

  async function onUnpinDevice(aircraft: Aircraft, deviceId: DeviceId): Promise<void> {
    const reg = await registryPromise;
    const exactKind = aircraft.intents?.[deviceId]?.kind;
    const collectiveKind = escIndexOf(deviceId) !== undefined ? aircraft.intents?.esc?.kind : undefined;
    const releaseId: DeviceId =
      exactKind === 'pinned' || exactKind === 'library'
        ? deviceId
        : collectiveKind === 'pinned' || collectiveKind === 'library'
          ? 'esc'
          : deviceId;
    const updated = await reg.pinAircraftDevice(aircraft.id, releaseId, undefined);
    syncLiveAircraft(updated);
    log(releaseId, `${deviceLabel(releaseId)} following Target release`);
    ctx.renderAll();
  }

  async function onConfigureDeviceTarget(
    aircraft: Aircraft,
    deviceId: DeviceId,
    anchor: HTMLElement,
  ): Promise<void> {
    const component = deviceComponentOf(deviceId);
    const currentIntent = intentFor(aircraft.intents, deviceId);
    const pinned = isDevicePinned(aircraft, deviceId);
    const pinnedVersion = currentIntent?.kind === 'pinned' ? currentIntent.version : undefined;
    const versions = manifestVersionsForComponent(manifest, component);
    const items: PopoverMenuItem<DeviceTargetChoice>[] = [
      {
        label: 'Follow Target release',
        value: { kind: 'unpin' },
        active: !pinned,
      },
      ...versions.map((version, idx) => ({
        label: version,
        value: { kind: 'pin', version } as const,
        active: pinnedVersion === version,
        mono: true,
        separatorBefore: idx === 0,
      })),
      {
        label: 'Local .hex file…',
        value: { kind: 'local-hex' },
        active: currentIntent?.kind === 'library',
        separatorBefore: true,
      },
    ];

    const choice = await openMenuPopover<DeviceTargetChoice>(anchor, items);
    if (choice === undefined) return;

    const reg = await registryPromise;

    if (choice.kind === 'unpin') {
      await onUnpinDevice(aircraft, deviceId);
      return;
    }

    if (choice.kind === 'pin') {
      const updated = await reg.pinAircraftDevice(aircraft.id, deviceId, choice.version);
      syncLiveAircraft(updated);
      log(deviceId, `${deviceLabel(deviceId)} pinned to ${choice.version}`);
      ctx.renderAll();
      return;
    }

    const file = await pickFile('.hex');
    if (file === undefined) return;
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    let flat: FlatImage;
    try {
      if (!isIntelHexBytes(rawBytes)) {
        throw new Error('missing ":" record mark');
      }
      const decoded = decodeFirmwareImage(rawBytes);
      flat = { startAddress: decoded.startAddress, image: decoded.image };
    } catch (error) {
      ctx.setNotice(`Invalid Intel HEX file "${file.name}": ${errorMessage(error)}`, 'error');
      return;
    }
    const sha256 = await byteStore.put(rawBytes);
    // Hash first: if this .hex is byte-identical to a signed manifest artifact,
    // treat it as that official manifest version rather than an unverified local
    // image (and unpin cleanly if the current Target release already matches it).
    const manifestVersion = findManifestVersionBySha256(manifest, component, sha256);
    if (manifestVersion !== undefined) {
      const releaseTarget = effectiveAircraftBaseline(aircraft, manifest)?.installTarget(component);
      if (releaseTarget === manifestVersion) {
        await onUnpinDevice(aircraft, deviceId);
        log(deviceId, `${file.name} matches official ${manifestVersion} (already in Target release)`);
      } else {
        const updated = await reg.pinAircraftDevice(aircraft.id, deviceId, manifestVersion);
        syncLiveAircraft(updated);
        log(deviceId, `${file.name} matches official ${manifestVersion} — pinned ${deviceLabel(deviceId)}`);
        ctx.renderAll();
      }
      return;
    }
    const deviceClass =
      deviceId === 'fc'
        ? { component: 'rotorflight' as const, targetKey: aircraft.hardwareTarget ?? 'custom' }
        : {
            component: 'am32' as const,
            targetKey:
              aircraft.devices[deviceId]?.firmwareName ??
              aircraft.devices.esc?.firmwareName ??
              'custom',
          };
    // Never guess a version number from the filename — identify unmanifested
    // local images honestly by filename + SHA-256.
    const { entry } = await reg.addLibraryEntry({
      deviceClass,
      sha256,
      bytes: rawBytes.length,
      startAddress: flat.startAddress,
      label: file.name,
      provenance: { kind: 'operator-file', fileName: file.name },
    });
    const updated = await reg.pinAircraftDeviceToLibrary(aircraft.id, deviceId, entry);
    syncLiveAircraft(updated);
    log(deviceId, `${deviceLabel(deviceId)} pinned to local file ${file.name} (${sha256.slice(0, 6)})`);
    ctx.renderAll();
  }

  async function onScanEscs(): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined) return;
    const port = transport.serialPort;
    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: ac.aircraftId, deviceId: 'esc', phase: ActivityPhase.Scanning },
    });
    try {
      const reg = await registryPromise;
      const outcome = await scanAircraftEscs({
        transport,
        registry: reg,
        aircraftId: ac.aircraftId,
        onLog: (m) => log('esc', `scan: ${m}`),
      });
      const scanned = escReadingsFrom(outcome.result);
      if (outcome.result.battery !== undefined) {
        ac.observeBattery(outcome.result.battery, outcome.result.escCount);
        ac.observeTelemetry({ battery: outcome.result.battery });
      }
      await readingsStore.merge(ac.aircraftId, { escs: scanned });
      const hasBattery = outcome.result.battery !== undefined && outcome.result.battery.voltage > 0;
      ctx.setEscDiscoveryStatus(
        outcome.recordedVersion !== undefined
          ? 'scanned'
          : hasBattery
            ? 'scanned'
            : 'needs-battery',
      );
      const label =
        outcome.recordedVersion !== undefined
          ? `${deviceLabel('esc')}: ${firmwareFamilyLabel('esc')} ${outcome.recordedVersion}${outcome.mixed ? ' (mixed)' : ''}`
          : hasBattery
            ? 'No ESC identified — check wiring.'
            : 'No ESC identified — check flight battery.';
      log('esc', label);
      if (outcome.recordedVersion === undefined) {
        ctx.setNotice(
          hasBattery
            ? 'No ESCs responded — check ESC signal wiring.'
            : 'No ESCs responded — connect a flight battery and try again.',
          'info',
        );
      }
    } catch (error) {
      const message = errorMessage(error);
      log('esc', `scan failed: ${message}`, 'error');
      ctx.setNotice(`ESC scan failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
    }

    await redetectAfterEscScan(port);
  }

  /**
   * Prove the FC took the MSP link back after 4-way passthrough. It is not
   * always listening straight away, so one miss is waited out and retried
   * rather than reported.
   */
  async function redetectAfterEscScan(port: SerialPort): Promise<void> {
    await sleep(350);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await detectOnPort(port, undefined, { waitForBatterySettle: true });
        return;
      } catch (error) {
        if (attempt === 0) {
          log('link', `post-scan re-detect retry: ${errorMessage(error)}`);
          await sleep(600);
          continue;
        }
        log('link', `post-scan re-detect failed: ${errorMessage(error)}`);
        session.abandon('waiting for Flight Controller');
        ctx.renderAll();
      }
    }
  }

  async function onScanRx(): Promise<void> {
    const transport = session.transport;
    const ac = ctx.getLiveSession();
    if (transport === undefined || ac === undefined) return;
    const stored = await readingsStore.get(ac.aircraftId);
    const hasDtrReboot = supportsPassthroughDtrReboot(
      ac.detect.identity,
      stored?.passthroughSelfRebootBuild,
    );
    if (!hasDtrReboot) {
      const confirmed = await confirmDialog({
        title: 'Scan ELRS Receiver',
        warning:
          'This will block further communication with the flight controller until you replug USB (and the flight battery, if connected). Do you want to continue?',
        confirmLabel: 'Continue',
      });
      if (!confirmed) return;
    }

    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: ac.aircraftId, deviceId: 'rx', phase: ActivityPhase.Scanning },
    });
    let msg = `${deviceLabel('rx')} scan finished`;
    let tone: NoticeTone = 'info';
    let scannedRx: RxReading | undefined;
    try {
      const reg = await registryPromise;
      const outcome = await scanAircraftRx({
        transport,
        registry: reg,
        aircraftId: ac.aircraftId,
        onLog: (m) => log('rx', `scan: ${m}`),
      });
      const rx = rxReadingFrom(outcome.result);
      await readingsStore.merge(ac.aircraftId, { rx });
      if (outcome.recordedVersion !== undefined || outcome.result.info !== undefined) {
        scannedRx = rx;
      }
      if (outcome.recordedVersion !== undefined) {
        msg = `${deviceLabel('rx')}: ${firmwareFamilyLabel('rx')} ${outcome.recordedVersion}`;
        tone = 'ok';
      }
    } catch (error) {
      msg = `${deviceLabel('rx')} scan failed: ${errorMessage(error)}`;
      tone = 'error';
      log('rx', msg, 'error');
    } finally {
      await settleAfterRxPassthrough(ac, {
        hasDtrReboot,
        ...(scannedRx !== undefined ? { scannedRx } : {}),
        message: msg,
        tone,
      });
    }
  }

  /** Everything the operator decides about a receiver flash. Asking writes nothing. */
  async function askRxFlash(aircraft: Aircraft) {
    const live = ctx.getLiveSession();
    if (live === undefined) return undefined;
    const baseline = baselineForElrsAircraft(aircraft, manifest);
    const bundle = resolveElrsBundle(baseline);
    if (bundle === undefined) {
      ctx.setNotice(`No pinned ${firmwareFamilyLabel('rx')} bundle in manifest.`, 'error');
      return undefined;
    }
    const reg = await registryPromise;
    const saved = reg.elrsDefaults();
    const stored = await readingsStore.get(live.aircraftId);
    const hasDtrReboot = supportsPassthroughDtrReboot(
      live.detect.identity,
      stored?.passthroughSelfRebootBuild,
    );
    const chosen = await elrsFlashDialog({
      title: `Flash ${deviceLabel('rx')}`,
      version: bundle.version,
      ...(saved !== undefined ? { defaultDomain: saved.domain } : {}),
      ...(saved?.uid !== undefined ? { savedUid: saved.uid } : {}),
      warning: hasDtrReboot
        ? 'The receiver cannot be backed up first.'
        : 'The receiver cannot be backed up first, and you will need to replug USB and the flight battery afterwards.',
    });
    return chosen === undefined ? undefined : { bundle, chosen };
  }

  async function onFlashRx(aircraft: Aircraft): Promise<boolean> {
    const asked = await askRxFlash(aircraft);
    return asked !== undefined && writeRxFlash(aircraft, asked);
  }

  /** Why the last receiver flash did not happen, for the stage that was waiting on it. */
  let lastRxFailure: string | undefined;

  async function writeRxFlash(
    aircraft: Aircraft,
    { bundle, chosen }: NonNullable<Awaited<ReturnType<typeof askRxFlash>>>,
  ): Promise<boolean> {
    const transport = session.transport;
    const live = ctx.getLiveSession();
    if (transport === undefined || live === undefined) return false;
    lastRxFailure = undefined;
    const reg = await registryPromise;
    const stored = await readingsStore.get(live.aircraftId);
    const hasDtrReboot = supportsPassthroughDtrReboot(
      live.detect.identity,
      stored?.passthroughSelfRebootBuild,
    );
    const binding = resolveElrsFlashBinding(chosen);
    await reg.setElrsDefaults({
      domain: chosen.domain,
      ...(binding.uid !== undefined ? { uid: binding.uid } : {}),
    });
    const regulatoryDomain = chosen.domain === 'lbt' ? 'LBT' : 'FCC';
    ctx.setBusyState({
      kind: 'device',
      activity: { targetId: aircraft.id, deviceId: 'rx', phase: ActivityPhase.FlashingFirmware },
    });
    try {
      const result = await flashElrsReceiverController({
        transport,
        registry: reg,
        aircraftId: aircraft.id,
        bundle,
        domain: regulatoryDomain,
        ...(binding.phrase !== undefined ? { phrase: binding.phrase } : {}),
        dialogs: {
          chooseDomain: async () => regulatoryDomain,
          chooseBindingMode: async () => binding.bindingMode,
          promptBindingPhrase: async () => binding.phrase,
          confirmScanTx: async () => true,
          confirmFlashRx: async () => true,
          confirmFlashTx: async () => true,
        },
        onLog: (m) => log('rx', `flash: ${m}`),
        onProgress: (written, total) => {
          if (total > 0) {
            ctx.setBusyState({
              kind: 'device',
              activity: {
                targetId: aircraft.id,
                deviceId: 'rx',
                phase: ActivityPhase.FlashingFirmware,
                percent: Math.round((written / total) * 100),
              },
            });
          }
        },
      });
      if (result.status === 'cancelled') return false;
      const msg =
        result.status === 'flashed'
          ? `${deviceLabel('rx')} flashed to ${result.outcome.facts.targetVersion}`
          : `${deviceLabel('rx')} flash ${result.status}: ${result.message}`;
      if (result.status !== 'flashed') lastRxFailure = msg;
      if (!result.linkConsumed) {
        log('rx', msg, 'error');
        ctx.setNotice(msg, 'error');
        return false;
      }
      let scannedRx: RxReading | undefined;
      if (result.status === 'flashed') {
        const { readBack, facts } = result.outcome;
        if (readBack?.version !== undefined) {
          const version = resolveCrsfVersion(readBack.version, reg, aircraft.id, 'rx');
          await reg.recordAircraftDetection(aircraft.id, [
            { device: 'rx', version, source: 'msp' },
          ]);
          scannedRx = rxReadingFrom({ ...readBack, version });
        } else {
          // Never leave the pre-flash reading standing: it names the old firmware.
          scannedRx = {
            version: facts.targetVersion,
            isElrs: true,
            notes: [`${facts.name} ${facts.targetVersion}`, 'Written, not read back.'],
          };
        }
        await readingsStore.merge(aircraft.id, { rx: scannedRx });
      }
      const backOnLink = await settleAfterRxPassthrough(live, {
        hasDtrReboot,
        ...(scannedRx !== undefined ? { scannedRx } : {}),
        message: msg,
        tone: result.status === 'flashed' ? 'ok' : 'error',
      });
      // The new firmware did not answer in time: ask again now the FC is back.
      if (backOnLink && result.status === 'flashed' && result.outcome.readBack === undefined) {
        await discoverRx();
      }
      return result.status === 'flashed';
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  /**
   * An update can only include a receiver it has a version for. Read an unknown
   * one first, wherever that is safe (`autoScanRxIfCompatible` holds the gates:
   * an FC that reboots itself, disarmed).
   */
  async function scanRxIfUnknown(aircraftId: string): Promise<void> {
    if (ctx.getLiveSession()?.aircraftId !== aircraftId || !session.isLive) return;
    const reg = await registryPromise;
    if (reg.getAircraft(aircraftId).devices.rx?.version !== undefined) return;
    await discoverRx();
  }

  async function prepareAircraftUpdate(
    aircraft: Aircraft,
    targetBaseline?: ResolvedBaseline,
  ) {
    await scanRxIfUnknown(aircraft.id);
    const ac = ctx.getLiveSession();
    if (ac === undefined || !session.isLive) return undefined;
    const reg = await registryPromise;
    const sessionIdentity = ac.detect.identity;
    const activeAircraft = reg.getAircraft(ac.aircraftId);
    const effectiveTarget = targetBaseline ?? effectiveAircraftBaseline(activeAircraft, manifest);
    const needsApply =
      effectiveTarget !== undefined &&
      effectiveTarget.id !== activeAircraft.appliedTemplate?.templateId;
    const previewAircraft = needsApply
      ? withTargetIntents(activeAircraft, effectiveTarget)
      : activeAircraft;

    const previewJob = startAircraftJob({
      aircraft: ac.withAircraft(previewAircraft),
      manifest,
      library: reg.libraryEntries(),
      installedSha256: installedFirmwareSha256Map(reg, ac.aircraftId),
    });
    if (previewJob.kind !== 'planned') return undefined;
    const previewActions = actionableChanges(previewJob.job.plan);
    if (previewActions.length === 0) return undefined;

    const touchesRx = previewActions.some((a) => a.device === 'elrs-rx');
    const batchActions = previewActions.filter((a) => a.device !== 'elrs-rx');
    if (batchActions.length === 0) {
      return {
        kind: 'rx-only' as const,
        reg,
        ac,
        activeAircraft,
        effectiveTarget,
        needsApply,
        previewActions,
      };
    }

    /** The device a running job is on, for its log lines. */
    let jobSource: DeviceId = 'fc';
    const runner = createJobRunner<WebSerialTransport>({
      session,
      registry: reg,
      manifest,
      escBackups,
      locateArtifact: vendoredArtifactPath,
      migrationRules,
      acquireDfu: (reason) => acquireDfuTransport(reason, (m) => log('fc', `DFU: ${m}`)),
      reacquireSerial: (reason) =>
        waitForReconnect({
          reason,
          aircraftId: activeAircraft.id,
          timeoutMs: 15_000,
          throwOnTimeout: true,
        }),
      // Already confirmed via instant start (FC-only) or inline ESC safety bar.
      confirm: async () => true,
      confirmEsc: async () => true,
      confirmPulledIn: (_lines, pulledIn) =>
        confirmDialog({
          title: 'Additional Steps',
          rows: pulledIn.map(
            (a) => [deviceLabel(a.id), `${a.current ?? '—'} → ${a.target ?? a.kind}`] as const,
          ),
          note: 'These additional steps are required to complete the update.',
          confirmLabel: 'Include Steps',
          tone: 'primary',
        }),
      confirmUnmeasuredPack: (reason) =>
        confirmDialog({
          title: 'Battery Not Measured',
          warning: reason,
          attest: 'I confirm the flight battery is connected.',
          confirmLabel: 'Continue',
          tone: 'danger',
        }),
      chooseEscImage: async (action) => {
        const intent = intentFor(activeAircraft.intents, action.id as DeviceId);
        const librarySha256 =
          intent?.kind === 'library'
            ? intent.sha256
            : action.artifact !== undefined && reg.libraryEntry(action.artifact.sha256) !== undefined
              ? action.artifact.sha256
              : undefined;
        if (librarySha256 !== undefined) {
          const entry = reg.libraryEntry(librarySha256);
          const stored = await byteStore.get(librarySha256);
          if (stored === undefined) {
            ctx.setNotice(
              `Local firmware file "${entry?.label ?? librarySha256.slice(0, 8)}" is missing. Pick the .hex file again.`,
              'error',
            );
            return undefined;
          }
          try {
            const flat = decodeStoredImage(stored, entry);
            return {
              escIndex: action.escIndex ?? 0,
              image: flat.image,
              startAddress: flat.startAddress,
              ...(action.target !== undefined ? { version: action.target } : {}),
            };
          } catch (error) {
            ctx.setNotice(`Invalid local firmware file: ${errorMessage(error)}`, 'error');
            return undefined;
          }
        }
        const resolved = await resolvePinnedEscImage({
          action,
          aircraft: activeAircraft,
          manifest,
          locateArtifact: vendoredArtifactPath,
          onLog: (m) => log('fc', m),
        });
        if (!resolved.ok) {
          ctx.setNotice(resolved.reason, 'error');
          return undefined;
        }
        return resolved.image;
      },
      prepareImage: async (artifact, label) => {
        const board =
          effectiveTarget ??
          effectiveAircraftBaseline(activeAircraft, manifest) ??
          manifest.latest('stable');
        const boardConfig =
          board !== undefined ? boardConfigSourceFor(sessionIdentity, board) : undefined;
        const entry = reg.libraryEntry(artifact.sha256);
        if (entry !== undefined) {
          const stored = await byteStore.get(artifact.sha256);
          if (stored === undefined) {
            throw new Error(
              `Local firmware file "${entry.label}" is missing. Pick the .hex file again.`,
            );
          }
          const flat = decodeStoredImage(stored, entry);
          return boardConfig !== undefined
            ? applyBoardConfig(flat, boardConfig, { locate: vendoredArtifactPath, onLog: (m) => log('fc', m) })
            : flat;
        }
        return prepareArtifact(artifact, {
          locate: vendoredArtifactPath,
          label,
          onLog: (m) => log('fc', m),
          ...(boardConfig !== undefined ? { boardConfig } : {}),
        });
      },
      boardConfigFor: () => {
        const b =
          effectiveTarget ??
          effectiveAircraftBaseline(activeAircraft, manifest) ??
          manifest.latest('stable');
        if (b === undefined) return undefined;
        return boardConfigSourceFor(sessionIdentity, b);
      },
      onLog: (m) => log(jobSource, m),
      onProgress: (_fraction, _step, event) => {
        const parsed = activityFromProgress(event);
        if (parsed.deviceId !== undefined) jobSource = parsed.deviceId;
        if (parsed.deviceId !== undefined) {
          ctx.setBusyState({
            kind: 'device',
            activity: {
              targetId: aircraft.id,
              deviceId: parsed.deviceId,
              phase: parsed.phase,
              ...(parsed.percent !== undefined ? { percent: parsed.percent } : {}),
            },
          });
        } else {
          ctx.setBusyState({
            kind: 'global',
            label: activityLabel(parsed.phase),
            ...(parsed.percent !== undefined ? { percent: parsed.percent } : {}),
          });
        }
      },
    });

    const batchPlan = {
      ...previewJob.job.plan,
      actions: previewJob.job.plan.actions.filter((a) => a.device !== 'elrs-rx'),
    };
    const blockers = runner.blockers(batchPlan);
    if (blockers.length > 0) {
      ctx.setNotice(blockers.map((b) => b.message).join(' '), 'error');
      return undefined;
    }

    return {
      kind: 'batch' as const,
      reg,
      ac,
      activeAircraft,
      effectiveTarget,
      needsApply,
      previewActions,
      batchActions,
      touchesRx,
      runner,
    };
  }

  type PreparedAircraftUpdate = NonNullable<Awaited<ReturnType<typeof prepareAircraftUpdate>>>;

  /** True when an until-now unknown receiver could be read and is off its intent. */
  async function rxNeedsFlashAfterReading(aircraftId: string): Promise<boolean> {
    const reg = await registryPromise;
    if (reg.getAircraft(aircraftId).devices.rx?.version !== undefined) return false;
    await scanRxIfUnknown(aircraftId);
    const after = reg.getAircraft(aircraftId);
    const have = after.devices.rx?.version;
    const want = intentFor(after.intents, 'rx')?.version;
    return session.isLive && have !== undefined && want !== undefined && have !== want;
  }

  /**
   * Run an update in the order the rows are drawn: FC, then receiver, then
   * ESCs. The receiver flash reboots the FC, so it cannot live inside the job;
   * whatever follows it is planned again against the FC that came back.
   */
  async function executePreparedUpdate(
    prepared: PreparedAircraftUpdate,
    options?: { readonly rxDone: true },
  ): Promise<void> {
    let { ac, activeAircraft } = prepared;
    const { reg, effectiveTarget, needsApply } = prepared;
    const rxDone = options?.rxDone === true;

    if (prepared.kind === 'rx-only') {
      if (needsApply && effectiveTarget !== undefined) {
        activeAircraft = await reg.applyAircraftTemplate(activeAircraft.id, effectiveTarget);
        syncLiveAircraft(activeAircraft);
        log('app', `target ${effectiveTarget.id} saved`);
      }
      if (!rxDone) await onFlashRx(activeAircraft);
      return;
    }

    const { runner, batchActions } = prepared;
    const touchesRx = prepared.touchesRx && !rxDone;
    const fcActions = batchActions.filter((a) => a.device === 'fc');
    // This job: the FC if it moves, nothing if the receiver is due first, else the lot.
    const now = fcActions.length > 0 ? fcActions : touchesRx ? [] : batchActions;
    const later = batchActions.filter((a) => !now.includes(a));
    const first = now[0];
    const firstDeviceId: DeviceId =
      first === undefined
        ? 'rx'
        : first.device === 'esc'
          ? first.escIndex !== undefined
            ? `esc-${first.escIndex}`
            : 'esc'
          : 'fc';
    ctx.setBusyState({
      kind: 'device',
      activity: {
        targetId: activeAircraft.id,
        deviceId: firstDeviceId,
        phase: ActivityPhase.PreparingUpdate,
      },
    });
    /** Said when an earlier stage leaves a later one undone. */
    const stop = (undone: DeviceId, why: string): void => {
      ctx.setNotice(
        `${deviceLabel(undone)} not updated: ${why}. Apply again to finish.`,
        'error',
      );
    };
    try {
      if (needsApply && effectiveTarget !== undefined) {
        activeAircraft = await reg.applyAircraftTemplate(activeAircraft.id, effectiveTarget);
        syncLiveAircraft(activeAircraft);
        ac = ctx.getLiveSession() ?? ac.withAircraft(activeAircraft);
        log('app', `target ${effectiveTarget.id} saved`);
      }
      // Asked before the first write, so no question interrupts a flash and a
      // cancel here leaves the aircraft untouched.
      const asked = touchesRx ? await askRxFlash(activeAircraft) : undefined;
      if (touchesRx && asked === undefined) return;
      if (now.length > 0) {
        runner.plan(ac);
        const outcome = await runner.start(
          later.length > 0 || prepared.touchesRx ? now.map((a) => a.id) : undefined,
        );
        const refreshed = reg.listAircraft().find((a) => a.id === activeAircraft.id);
        if (refreshed !== undefined) {
          activeAircraft = refreshed;
          syncLiveAircraft(refreshed);
        }
        if (outcome.kind !== 'finished') return;
        // The last step can leave the FC rebooting (a settings `save`), and
        // nothing else would bring the link back.
        if (!session.isLive) {
          await reconnectAfterReboot('Flight Controller rebooting after the update');
        }
        const failures = outcome.report.results.filter((r) => r.status === 'failed');
        for (const f of failures) {
          log(f.actionId as DeviceId, `${deviceLabel(f.actionId)} failed: ${f.error ?? 'unknown error'}`, 'error');
        }
        const failed = failures[0];
        if (failed !== undefined) {
          const detail = failed.error !== undefined ? `: ${failed.error}` : '';
          ctx.setNotice(`${deviceLabel(failed.actionId)} failed${detail}`, 'error');
          return;
        }
      }

      // A new FC build may read a receiver the old one could not.
      const rxDue = touchesRx || (!rxDone && (await rxNeedsFlashAfterReading(activeAircraft.id)));
      if (rxDue) {
        if (!session.isLive) return stop('rx', 'the Flight Controller is not connected');
        activeAircraft = reg.getAircraft(activeAircraft.id);
        const flashed =
          asked !== undefined
            ? await writeRxFlash(activeAircraft, asked)
            : await onFlashRx(activeAircraft);
        if (!flashed) {
          if (later.length > 0) stop('esc', lastRxFailure ?? `the ${deviceLabel('rx')} was not flashed`);
          return;
        }
      }

      if (later.length > 0) {
        if (!session.isLive) return stop('esc', 'the Flight Controller is not connected');
        const next = await prepareAircraftUpdate(
          reg.getAircraft(activeAircraft.id),
          effectiveTarget,
        );
        if (next !== undefined) {
          await executePreparedUpdate(next, { rxDone: true });
          return;
        }
      }
      log('app', `updated ${activeAircraft.name}`);
      ctx.setNotice(`Updated ${activeAircraft.name}`, 'ok');
    } catch (error) {
      const message = errorMessage(error);
      log('app', `update failed: ${message}`, 'error');
      ctx.setNotice(`Update failed: ${message}`, 'error');
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  async function onRequestAircraftUpdate(
    aircraft: Aircraft,
    targetBaseline?: ResolvedBaseline,
  ): Promise<void> {
    const prepared = await prepareAircraftUpdate(aircraft, targetBaseline);
    if (prepared === undefined) return;
    const touchesEsc = prepared.previewActions.some((a) => a.device === 'esc');
    if (!touchesEsc) {
      ctx.setPendingEscUpdate(undefined);
      await executePreparedUpdate(prepared);
      return;
    }
    if (prepared.effectiveTarget === undefined) return;
    const freshBattery = prepared.ac.batteryIfFresh();
    const batterySensed = freshBattery !== undefined && freshBattery.voltage > 0;
    const warning = batterySensed
      ? 'Remove the main and tail blades before flashing ESCs.'
      : 'Make sure the flight battery is connected and the main and tail blades are removed.';
    ctx.setPendingEscUpdate({
      aircraftId: aircraft.id,
      targetBaseline: prepared.effectiveTarget,
      warning,
    });
  }

  async function executeAircraftUpdate(
    aircraft: Aircraft,
    targetBaseline?: ResolvedBaseline,
  ): Promise<void> {
    ctx.setPendingEscUpdate(undefined);
    const prepared = await prepareAircraftUpdate(aircraft, targetBaseline);
    if (prepared === undefined) return;
    await executePreparedUpdate(prepared);
  }

  async function onRecoverDfu(): Promise<void> {
    const dfuPromise = acquireDfuTransport('adopting a board in DFU', (m) => log('fc', `recovery: ${m}`));
    let dfu;
    try {
      dfu = await dfuPromise;
    } catch (error) {
      ctx.setNotice(`DFU not started: ${errorMessage(error)}`, 'error');
      return;
    }
    ctx.setBusyState({ kind: 'global', label: 'Recovering DFU…' });
    /** Recovery progress belongs on the chosen aircraft's FC row once there is one. */
    let recovering: string | undefined;
    const showRecovery = (phase: ActivityPhase, percent?: number): void => {
      const shown = percent !== undefined ? { percent } : {};
      ctx.setBusyState(
        recovering !== undefined
          ? { kind: 'device', activity: { targetId: recovering, deviceId: 'fc', phase, ...shown } }
          : { kind: 'global', label: activityLabel(phase), ...shown },
      );
    };
    try {
      const reg = await registryPromise;
      const fleet = reg.listAircraft();
      let chosen: Aircraft | undefined;
      if (fleet.length > 0) {
        chosen = await chooseDialog<Aircraft>({
          title: 'Select aircraft to recover',
          options: fleet.map((a) => ({
            label: `${a.name}${a.hardwareTarget !== undefined ? ` · ${a.hardwareTarget}` : ''}`,
            value: a,
          })),
        });
        if (chosen === undefined) return;
        recovering = chosen.id;
        ctx.setSelection({ kind: 'aircraft', id: chosen.id });
        showRecovery(ActivityPhase.RestoringFirmware);
        ctx.renderAll();
      }

      const baseline =
        (chosen?.appliedTemplate !== undefined
          ? manifest.tryBaseline(chosen.appliedTemplate.templateId)
          : undefined) ?? manifest.latest('stable');
      const artifact =
        chosen?.hardwareTarget !== undefined && baseline !== undefined
          ? baseline.artifactFor('rotorflight', chosen.hardwareTarget)
          : undefined;

      let source: 'artifact' | 'file' | undefined = 'file';
      if (artifact !== undefined && baseline !== undefined) {
        source = await chooseDialog<'artifact' | 'file'>({
          title: 'Select recovery image',
          options: [
            { label: `${baseline.id} · ${chosen?.hardwareTarget ?? 'target'}`, value: 'artifact' },
            { label: 'Local .hex / .bin file…', value: 'file', secondary: true },
          ],
        });
        if (source === undefined) return;
      }

      let image: RecoveryImage;
      let boardConfig: ReturnType<typeof recoveryBoardConfigSource> | undefined;
      let snapshot: RecoverySnapshotOffer | undefined;

      if (source === 'artifact' && artifact !== undefined && baseline !== undefined) {
        const flat = await prepareArtifact(artifact, {
          locate: vendoredArtifactPath,
          onLog: (m: string) => log('fc', `recovery: ${m}`),
        });
        image = {
          startAddress: flat.startAddress,
          image: flat.image,
          label: `${baseline.id} ${chosen?.hardwareTarget ?? ''}`.trim(),
          sha256: artifact.sha256,
        };
        if (chosen !== undefined) {
          boardConfig = recoveryBoardConfigSource(chosen, baseline);
          const newestSnap = newestSnapshot(chosen);
          if (newestSnap !== undefined) {
            snapshot = {
              id: newestSnap.id,
              takenAt: newestSnap.takenAt,
              ...(newestSnap.versions.rotorflight !== undefined
                ? { rotorflightVersion: newestSnap.versions.rotorflight }
                : {}),
            };
          }
        }
      } else {
        const file = await pickFile('.hex,.bin');
        if (file === undefined) return;
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        const flat = decodeStoredImage(rawBytes);
        image = {
          ...flat,
          label: file.name,
          sha256: await sha256Hex(rawBytes),
        };
      }

      await recoverBoardInDfu({
        image,
        ...(chosen !== undefined ? { aircraftName: chosen.name } : {}),
        ...(boardConfig !== undefined ? { boardConfig } : {}),
        ...(snapshot !== undefined ? { snapshot } : {}),
        locate: vendoredArtifactPath,
        acquireDfu: async () => dfu,
        confirm: () =>
          confirmDialog({
            title: 'Flash DFU Board',
            rows: [
              ['Image', image.label],
              ...(chosen !== undefined ? ([['Aircraft', chosen.name]] as const) : []),
              ['Size', `${Math.round(image.image.length / 1024)} KiB`],
            ],
            warning: 'This will erase the flight controller and write the selected firmware.',
            confirmLabel: 'Flash Board',
            tone: 'danger',
          }),
        onLog: (m) => log('fc', `recovery: ${m}`),
        onProgress: (_fraction, _step, event) => {
          const parsed = activityFromProgress(event);
          showRecovery(parsed.phase, parsed.percent);
        },
      });
      log('fc', 'DFU recovery complete — replug USB');
    } catch (error) {
      if (!(error instanceof RecoveryCancelledError)) {
        const message = errorMessage(error);
        log('fc', `recovery failed: ${message}`, 'error');
        ctx.setNotice(`Recovery failed: ${message}`, 'error');
      }
    } finally {
      ctx.setBusyState(IDLE_BUSY);
      ctx.renderAll();
    }
  }

  return {
    detectOnPort,
    onRedetect,
    onConnect,
    onDisconnect,
    reconnectAfterReboot,
    onApplyAircraftTemplate,
    onRenameAircraft,
    onConfigureDeviceTarget,
    onUnpinDevice,
    onScanEscs,
    onScanRx,
    onFlashRx,
    onRequestAircraftUpdate,
    executeAircraftUpdate,
    onRecoverDfu,
  };
}
