// SPDX-License-Identifier: GPL-3.0-only

/**
 * Everything a command needs that is not the command: the manifest, the
 * registry, the home directory, and the serial link.
 *
 * All four arrive through {@link CliDeps} rather than being reached for
 * directly, which is what lets the whole command surface be tested against
 * `MockFcDevice` over a `MockSerialTransport` — the same mock the flows are
 * tested with — instead of against a flight controller. A CLI whose tests
 * require hardware is a CLI whose tests do not run.
 */

import { join } from 'node:path';
import { Registry, ResolvedManifest, errorMessage, loadManifest, sleep } from '@heliup/core';
import type { Aircraft, DfuTransport, Radio } from '@heliup/core';
import { JournalEscBackupStore, LinkSession, type AppLink, type EscBackupStore } from '@heliup/flows';
import {
  DEFAULT_BAUD_RATE,
  FileByteStore,
  FileEscBackupStore,
  JsonFileRegistryStore,
  SerialPortListError,
  dfuAvailable,
  escBackupsPath,
  listSerialPorts,
  loadSignedManifest,
  objectsPath,
  openDfuDevice,
  openSerialPort,
  resolveHome,
  waitForDfuDevice,
  type ArtifactCacheOptions,
  type HomeEnvironment,
  type ManifestSource,
  type SerialPortCandidate,
} from '@heliup/node';
import manifestJson from '@heliup/manifest/data/manifest.json' with { type: 'json' };
import { baudRate, stringOption, type ParsedArgs } from './args.js';
import { CommandError, Refusal } from './exit.js';
import type { Output } from './output.js';
import { processTerminal, type Terminal } from './tty.js';

/**
 * An open serial link, and the two ways heliup is allowed to let go of one.
 *
 * The transport is an `AppLink` — a `SerialTransport` that can also be owned by
 * a `LinkSession` — rather than a bare transport, because a WRITE is a job and a
 * job's adapters ask the session for the live link at the moment they need it.
 * Nothing in this package may hold a transport across an await.
 */
export interface LinkHandle {
  readonly transport: AppLink;
  readonly path: string;
  close(): Promise<void>;
  /**
   * Walk away without touching the device — for a flight controller that is
   * rebooting out of the Rotorflight CLI, where a close is at best pointless
   * and at worst (in the browser, provably) a wedged serial stack.
   */
  abandon(): void;
}

export interface ManifestInfo {
  readonly source: ManifestSource;
  readonly sequence: number | undefined;
  readonly updatedAt: string | undefined;
  readonly baselineCount: number;
  readonly warning: string | undefined;
}

export interface CliEnvironment extends HomeEnvironment {
  readonly HELIUP_MANIFEST_URL?: string;
  readonly HELIUP_MANIFEST_PUBKEYS?: string;
}

export interface CliDeps {
  readonly openLink?: (options: { path: string; baudRate: number }) => Promise<LinkHandle>;
  readonly listPorts?: () => Promise<readonly SerialPortCandidate[]>;
  readonly env?: CliEnvironment;
  readonly homedir?: () => string;
  /** Override the shipped compatibility data. Tests only; there is no flag for it. */
  readonly manifest?: unknown;
  /** Optional signed remote manifest URL (overrides `HELIUP_MANIFEST_URL`). */
  readonly manifestUrl?: string;
  /** Optional trusted Ed25519 public keys in PEM format (overrides `HELIUP_MANIFEST_PUBKEYS`). */
  readonly manifestPublicKeys?: readonly string[];
  /** Optional path for the cached verified remote manifest. */
  readonly manifestCachePath?: string;
  /** Optional override for Node version reported by `heliup doctor`. */
  readonly nodeVersion?: string;
  /** Optional override for OS platform reported by `heliup doctor`. */
  readonly platform?: NodeJS.Platform;
  readonly fetchImpl?: ArtifactCacheOptions['fetchImpl'];
  /** How heliup asks a question. Injected so a test needs no pseudo-terminal. */
  readonly terminal?: Terminal;
  /** How long to wait for a rebooting board to come back, in ms. */
  readonly reconnectTimeoutMs?: number;
  /**
   * How this host reaches an STM32 DFU bootloader. Injected so a test can
   * hand heliup a mock bootloader — or `'unavailable'` to model a host whose
   * libusb cannot load, which is what keeps the `NO_DFU_ON_THIS_HOST` refusal
   * testable. Absent means the real thing: probe the native module and reach
   * the bus ({@link resolveJobDfu}).
   */
  readonly acquireDfu?: ((reason: string) => Promise<DfuTransport>) | 'unavailable';
}

function manifestInfoFor(
  manifest: ResolvedManifest,
  source: ManifestSource,
  warning?: string,
): ManifestInfo {
  return {
    source,
    sequence: manifest.manifest.sequence,
    updatedAt: manifest.manifest.updatedAt,
    baselineCount: manifest.baselines.length,
    warning,
  };
}

export class Cli {
  private registry: Registry | undefined;
  readonly manifestInfo: ManifestInfo;

  constructor(
    readonly args: ParsedArgs,
    readonly out: Output,
    readonly home: string,
    readonly manifest: ResolvedManifest,
    readonly deps: CliDeps,
    readonly terminal: Terminal,
    manifestInfo?: ManifestInfo,
  ) {
    this.manifestInfo = manifestInfo ?? manifestInfoFor(manifest, 'bundled');
  }

  /**
   * The registry, opened once per command.
   *
   * Lazy on purpose: `heliup baselines` reads only the manifest, and a home
   * whose `registry.json` somebody has mangled must not stop heliup answering
   * a question that has nothing to do with it.
   */
  async openRegistry(): Promise<Registry> {
    // The manifest rides along for ONE reason: the one-time adopt shim that
    // materialises a stored `pinnedBaselineId` into per-device intents.
    this.registry ??= await Registry.open(new JsonFileRegistryStore(this.home), {
      manifest: this.manifest,
    });
    return this.registry;
  }

  /**
   * Where this host keeps the byte-exact copy of an ESC's firmware it takes
   * before writing one: journal entries in the registry, bytes in
   * `<home>/objects/` — 27 KB of binary per ESC stays out of the document a
   * `heliup fleet` loads. Backups taken by earlier builds sit in
   * `<home>/esc-backups/` and adopt themselves on first use, same ids.
   */
  escBackups(): EscBackupStore {
    const files = new FileEscBackupStore(escBackupsPath(this.home));
    return new JournalEscBackupStore({
      registry: () => this.openRegistry(),
      bytes: new FileByteStore(objectsPath(this.home)),
      // One plain-file store, worn two ways: backups taken by earlier builds
      // adopt themselves from it (`legacy`), and every new backup still lands
      // in it as `application.bin` + sidecar (`mirror`) — the copy an operator
      // whose heliup install is gone can hand to the AM32 configurator.
      legacy: files,
      mirror: files,
      onLog: (m) => {
        process.stderr.write(`heliup: ${m}\n`);
      },
    });
  }
}

function parsePublicKeysEnv(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return trimmed
    .split(',')
    .map((key) => key.replace(/\\n/g, '\n').trim())
    .filter((key) => key.length > 0);
}

/**
 * Load the compatibility manifest, using signed remote verification and local
 * caching only when `HELIUP_MANIFEST_URL` + `HELIUP_MANIFEST_PUBKEYS` (or the
 * matching `CliDeps` overrides) are configured. Unconfigured invocations make
 * zero network calls and return the bundled manifest deterministically.
 */
export async function resolveManifest(
  home: string,
  deps: CliDeps,
): Promise<{ manifest: ResolvedManifest; info: ManifestInfo }> {
  if (deps.manifest !== undefined) {
    const manifest = loadManifest(deps.manifest);
    return { manifest, info: manifestInfoFor(manifest, 'bundled') };
  }

  const env = deps.env ?? process.env;
  const remoteUrl = (deps.manifestUrl ?? env.HELIUP_MANIFEST_URL)?.trim();
  const publicKeys = deps.manifestPublicKeys ?? parsePublicKeysEnv(env.HELIUP_MANIFEST_PUBKEYS);

  if (!remoteUrl) {
    const manifest = loadManifest(manifestJson);
    return { manifest, info: manifestInfoFor(manifest, 'bundled') };
  }

  if (publicKeys.length === 0) {
    const manifest = loadManifest(manifestJson);
    return {
      manifest,
      info: manifestInfoFor(
        manifest,
        'bundled',
        'HELIUP_MANIFEST_URL is set without HELIUP_MANIFEST_PUBKEYS; using bundled manifest.',
      ),
    };
  }

  const bundledRaw = new TextEncoder().encode(JSON.stringify(manifestJson));
  const loaded = await loadSignedManifest({
    bundledRaw,
    cachePath: deps.manifestCachePath ?? join(home, 'manifest-cache.json'),
    publicKeys,
    remoteUrl,
    ...(deps.fetchImpl !== undefined ? { fetchFn: deps.fetchImpl as typeof fetch } : {}),
  });
  const manifest = new ResolvedManifest(loaded.manifest);
  return {
    manifest,
    info: manifestInfoFor(manifest, loaded.source, loaded.warning),
  };
}

export function buildCli(args: ParsedArgs, out: Output, deps: CliDeps): Cli {
  const home = resolveHome(stringOption(args, 'home'), deps.env ?? process.env, deps.homedir);
  const manifest = loadManifest(deps.manifest ?? manifestJson);
  return new Cli(
    args,
    out,
    home,
    manifest,
    deps,
    deps.terminal ?? processTerminal(),
    manifestInfoFor(manifest, 'bundled'),
  );
}

export async function buildCliAsync(args: ParsedArgs, out: Output, deps: CliDeps): Promise<Cli> {
  const home = resolveHome(stringOption(args, 'home'), deps.env ?? process.env, deps.homedir);
  const { manifest, info } = await resolveManifest(home, deps);
  return new Cli(args, out, home, manifest, deps, deps.terminal ?? processTerminal(), info);
}

/**
 * Which serial port, without guessing.
 *
 * With one port present, heliup uses it and SAYS SO — an operator with one FC
 * plugged in should not have to type its path, and naming the port makes the
 * choice auditable. With several, it refuses: the ports on a bench are a flight
 * controller, a USB-serial adapter and a 3D printer, and picking the first one
 * would be writing MSP frames at somebody's printer.
 */
export async function resolvePortPath(cli: Cli): Promise<string> {
  const explicit = stringOption(cli.args, 'port');
  if (explicit !== undefined) return explicit;
  const list = cli.deps.listPorts ?? listSerialPorts;
  let ports: readonly SerialPortCandidate[];
  try {
    ports = await list();
  } catch (error) {
    if (!(error instanceof SerialPortListError)) throw error;
    // A host that cannot enumerate is not a host with nothing plugged in, and
    // the two need different sentences: this one always has a remedy, and it
    // is the same flag either way.
    throw new Refusal(error.message, 'Try again with --port /dev/ttyACM0 (or your device path).');
  }
  if (ports.length === 0) {
    throw new Refusal(
      'no serial ports are visible on this host, so there is nothing to talk to.',
      'Plug the flight controller in over USB and run this again, or name a port with --port.',
    );
  }
  const only = ports[0];
  if (ports.length === 1 && only !== undefined) {
    const path = callOutPath(only.path);
    cli.out.line(`using the only serial port on this host: ${describePort({ ...only, path })}`);
    return path;
  }
  // A laptop always has several ports (Bluetooth headphones, debug consoles),
  // so "the only port" almost never applies — but a flight controller NAMES
  // itself: Rotorflight's USB descriptor says "Rotorflight". Exactly one port
  // saying so is not a guess. Two, or none, still refuses: the printer case.
  const named = ports.filter((port) => identifiesAsFlightController(port));
  const fc = named[0];
  if (named.length === 1 && fc !== undefined) {
    const path = callOutPath(fc.path);
    cli.out.line(
      `using the one port that identifies as a flight controller: ${describePort({ ...fc, path })}`,
    );
    return path;
  }
  throw new Refusal(
    `this host has ${ports.length} serial ports and heliup will not guess which one is a ` +
      'flight controller.',
    `Name one with --port: ${ports.map((port) => describePort(port)).join(', ')}`,
  );
}

/** True when the port's own USB descriptor names flight-controller firmware. */
export function identifiesAsFlightController(port: SerialPortCandidate): boolean {
  return /\b(rotorflight|betaflight)\b/i.test(port.manufacturer ?? '');
}

/**
 * macOS lists each USB serial device twice and enumeration reports the
 * `tty.` (dial-in) node; `cu.` (call-out) is the one a host that STARTS the
 * conversation opens, and the one heliup's darwin pump was proved on
 * (`/dev/cu.usbmodem*`). Elsewhere the path is returned unchanged.
 */
export function callOutPath(path: string): string {
  return path.startsWith('/dev/tty.') ? `/dev/cu.${path.slice('/dev/tty.'.length)}` : path;
}

export function describePort(port: SerialPortCandidate): string {
  const parts = [port.manufacturer, port.serialNumber].filter(
    (part): part is string => part !== undefined,
  );
  return parts.length > 0 ? `${port.path} (${parts.join(' ')})` : port.path;
}

/**
 * Open the link, run `body`, and let go of it however `body` ends.
 *
 * `close()` on a handle `body` has already abandoned is a no-op, so a flow that
 * rebooted the FC does not have to arrange its own cleanup — it says `abandon`
 * once, at the moment it knows, and the shape of this function does the rest.
 */
export async function withLink<T>(cli: Cli, body: (link: LinkHandle) => Promise<T>): Promise<T> {
  const path = await resolvePortPath(cli);
  const open = cli.deps.openLink ?? defaultOpenLink;
  const link = await open({ path, baudRate: baudRate(cli.args) ?? DEFAULT_BAUD_RATE });
  try {
    return await body(link);
  } finally {
    await link.close().catch(() => undefined);
  }
}

/** Open a named port the way {@link withLink} does, for a caller that manages its own lifetime. */
export async function openLink(
  cli: Cli,
  path: string,
  defaultBaudRate: number = DEFAULT_BAUD_RATE,
): Promise<LinkHandle> {
  const open = cli.deps.openLink ?? defaultOpenLink;
  return open({ path, baudRate: baudRate(cli.args) ?? defaultBaudRate });
}

async function defaultOpenLink(options: { path: string; baudRate: number }): Promise<LinkHandle> {
  const transport = await openSerialPort({ path: options.path, baudRate: options.baudRate });
  return {
    transport,
    path: options.path,
    close: () => transport.close(),
    abandon: () => transport.abandon(),
  };
}

/**
 * A link onto a board that may still be re-enumerating — polls the open the
 * way {@link withSession}'s `reacquire` does, because a device node that is
 * not there yet is the NORMAL state after a reboot, not a fault. Used by
 * `heliup recover`, whose board comes back from DFU manifestation and then
 * again after each restore save.
 */
export async function openLinkWhenBack(cli: Cli, reason: string): Promise<LinkHandle> {
  cli.out.line(`${reason} — waiting for the board to come back over serial…`);
  const open = cli.deps.openLink ?? defaultOpenLink;
  const rate = baudRate(cli.args) ?? DEFAULT_BAUD_RATE;
  const timeout = cli.deps.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const path = await resolvePortPath(cli);
      const link = await open({ path, baudRate: rate });
      cli.out.line(`reconnected to ${path}.`);
      return link;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new CommandError(
          `the board did not come back on serial within ${Math.round(timeout / 1000)}s ` +
            `(${errorMessage(error)}).`,
        );
      }
      await sleep(RECONNECT_POLL_MS);
    }
  }
}

/** Waiting for a rebooting flight controller to come back on USB. */
const RECONNECT_TIMEOUT_MS = 30_000;
const RECONNECT_POLL_MS = 400;

/**
 * The link, as a `LinkSession` — which is what a WRITE needs and a read does
 * not.
 *
 * A read holds one transport for its whole life; a write does not, and cannot.
 * Every path that alters a flight controller destroys its own link on purpose —
 * leaving the Rotorflight CLI reboots the board, a DFU manifestation
 * re-enumerates it, `save` reboots it again — so `LinkSession` exists to be the
 * ONE owner across those hand-overs, with `session.transport` reading as
 * `undefined` the moment the port closes precisely so a stale handle cannot be
 * acted on.
 *
 * `reacquire` is this host's half of that: re-open the same path and adopt the
 * new transport. It POLLS, because a board that has just rebooted is not there
 * yet — the device node disappears and comes back — and it reports what it is
 * waiting for, because a silent thirty-second pause reads as a hang.
 */
export interface SessionHandle {
  readonly session: LinkSession<AppLink>;
  readonly path: string;
  /** Get the link back after the device rebooted. Adopts, or throws. */
  reacquire(reason: string): Promise<void>;
}

export async function withSession<T>(
  cli: Cli,
  body: (handle: SessionHandle) => Promise<T>,
): Promise<T> {
  const path = await resolvePortPath(cli);
  const open = cli.deps.openLink ?? defaultOpenLink;
  const rate = baudRate(cli.args) ?? DEFAULT_BAUD_RATE;
  const session = new LinkSession<AppLink>();
  const timeout = cli.deps.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS;

  const first = await open({ path, baudRate: rate });
  await session.adopt(first.transport, path);

  const reacquire = async (reason: string): Promise<void> => {
    cli.out.line(`${reason} — waiting for ${path} to come back…`);
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const link = await open({ path, baudRate: rate });
        // `adopt` lets go of whatever was held first, by `abandon` when it is
        // already dead — which is exactly the state a rebooted board leaves.
        await session.adopt(link.transport, path);
        cli.out.line(`reconnected to ${path}.`);
        return;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw new CommandError(
            `the flight controller did not come back on ${path} within ` +
              `${Math.round(timeout / 1000)}s (${errorMessage(error)}). ` +
              'If it is in serial passthrough it will not come back on its own: unplug and replug ' +
              'USB AND the flight battery — the FC is powered from both, so pulling USB alone does ' +
              'not reboot it.',
          );
        }
        await sleep(RECONNECT_POLL_MS);
      }
    }
  };

  try {
    return await body({ session, path, reacquire });
  } finally {
    // Whatever the session is still holding. `release` closes a live port and
    // abandons a dead one, which is the distinction that keeps a rebooting
    // device untouched.
    await session.release().catch(() => undefined);
  }
}

/**
 * How a JOB reaches a DFU bootloader on this host, or undefined when it
 * cannot — which `createJobRunner` turns into the `NO_DFU_ON_THIS_HOST`
 * blocker BEFORE step 1.
 *
 * The job path WAITS: `snapshotAndEnterBootloader` has just rebooted the FC
 * out of its serial identity, and 0483:df11 enumerates a moment later. No
 * chooser and no gesture — libusb needs neither, which is the one way a
 * terminal is simpler than the browser here. The native module is probed
 * FIRST so a host without a working libusb refuses up front instead of
 * throwing at the one moment the aircraft is erased and unreachable.
 */
export async function resolveJobDfu(
  cli: Cli,
): Promise<((reason: string) => Promise<DfuTransport>) | undefined> {
  const injected = cli.deps.acquireDfu;
  if (injected === 'unavailable') return undefined;
  if (injected !== undefined) return injected;
  if (!(await dfuAvailable())) return undefined;
  return async (reason: string) => {
    cli.out.line(`${reason} — waiting for the STM32 bootloader (0483:df11)…`);
    return waitForDfuDevice({ onLog: (message) => cli.out.line(`  ${message}`) });
  };
}

/**
 * How `heliup recover` reaches a board that is ALREADY in DFU — the same
 * injection point as {@link resolveJobDfu}, different semantics on purpose:
 * no waiting, because either the bootloader is on the bus or the operator has
 * a physical step (BOOT0, battery off) to do first, and polling would only
 * delay the sentence that says which.
 */
export async function resolveRecoverDfu(cli: Cli): Promise<(reason: string) => Promise<DfuTransport>> {
  const injected = cli.deps.acquireDfu;
  if (injected === 'unavailable') {
    throw new Refusal(
      'this host has no way to talk to an STM32 DFU bootloader — the native usb module did ' +
        'not load.',
      'Recover the board with the Rotorflight Configurator instead.',
    );
  }
  if (injected !== undefined) return injected;
  if (!(await dfuAvailable())) {
    throw new Refusal(
      'this host has no way to talk to an STM32 DFU bootloader — the native usb module did ' +
        'not load.',
      'Recover the board with the Rotorflight Configurator instead.',
    );
  }
  return async () => openDfuDevice({ onLog: (message) => cli.out.line(`  ${message}`) });
}

/**
 * Which aircraft a registry-only command is about.
 *
 * One in the fleet and heliup uses it; several and it refuses rather than
 * picking. A selector matches an id exactly, then a name exactly, then an id
 * prefix — and an ambiguous prefix is a refusal, because the alternative is
 * exporting one helicopter's swashplate geometry under another's name.
 */
export function resolveAircraft(
  aircraft: readonly Aircraft[],
  selector: string | undefined,
): Aircraft {
  return resolveEntity(aircraft, selector, 'aircraft', '--aircraft');
}

export function resolveRadio(radios: readonly Radio[], selector: string | undefined): Radio {
  return resolveEntity(radios, selector, 'transmitter', '--transmitter');
}

function resolveEntity<T extends { id: string; name: string }>(
  entities: readonly T[],
  selector: string | undefined,
  noun: string,
  flagName: string,
): T {
  if (selector === undefined) {
    if (entities.length === 1) return entities[0]!;
    if (entities.length === 0) {
      throw new CommandError(
        `heliup has never met a ${noun}. Run \`heliup detect\` with one connected first.`,
      );
    }
    throw new Refusal(
      `heliup knows ${entities.length} ${noun}s and will not guess which one you mean.`,
      `Say which with ${flagName}: ${entities.map((entity) => entity.id).join(', ')}`,
    );
  }
  const byId = entities.find((entity) => entity.id === selector);
  if (byId !== undefined) return byId;
  const byName = entities.filter((entity) => entity.name === selector);
  if (byName.length === 1) return byName[0]!;
  const byPrefix = entities.filter((entity) => entity.id.startsWith(selector));
  if (byPrefix.length === 1) return byPrefix[0]!;
  if (byPrefix.length > 1 || byName.length > 1) {
    throw new Refusal(
      `"${selector}" matches ${byPrefix.length + byName.length} of heliup's ${noun}s.`,
      `Use a full id: ${[...byName, ...byPrefix].map((entity) => entity.id).join(', ')}`,
    );
  }
  throw new CommandError(`heliup knows no ${noun} called "${selector}".`);
}
