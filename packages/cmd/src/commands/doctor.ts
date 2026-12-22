// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup doctor` — read-only preflight check for this host.
 *
 * Verifies the runtime, serial transport visibility, DFU/USB readiness,
 * compatibility manifest source/signature state, and home/registry health
 * without mutating the registry or touching any connected device.
 */

import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  SerialPortListError,
  dfuAvailable,
  listSerialPorts,
  lockPath,
  registryPath,
  type SerialPortCandidate,
} from '@heliup/node';
import { identifiesAsFlightController, type Cli } from '../context.js';
import { EXIT } from '../exit.js';
import { nullable } from '../output.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  readonly id: 'runtime' | 'serial' | 'dfu' | 'manifest' | 'home';
  readonly name: string;
  readonly status: DoctorStatus;
  readonly detail: string;
  readonly hint?: string;
}

const MIN_NODE_MAJOR = 20;

function parseNodeMajor(version: string): number | undefined {
  const match = /^v?(\d+)/.exec(version.trim());
  if (match === null) return undefined;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function serialPermissionHint(platform: NodeJS.Platform): string {
  switch (platform) {
    case 'linux':
      return 'Add your user to the dialout group (sudo usermod -aG dialout $USER) and check udev rules.';
    case 'darwin':
      return 'Ensure the USB cable carries data (not charge-only) and replug the flight controller.';
    case 'win32':
      return 'Install the STM32 Virtual COM Port driver if the flight controller does not appear as a COM port.';
    default:
      return 'Connect the flight controller with a data-capable USB cable.';
  }
}

function looksLikeUsbModem(port: SerialPortCandidate): boolean {
  return (
    identifiesAsFlightController(port) ||
    /(usbmodem|ttyACM|ttyUSB|^COM\d+$)/i.test(port.path)
  );
}

function checkRuntime(cli: Cli): DoctorCheck {
  const version = cli.deps.nodeVersion ?? process.version;
  const platform = cli.deps.platform ?? process.platform;
  const major = parseNodeMajor(version);
  const ok = major !== undefined && major >= MIN_NODE_MAJOR;
  return {
    id: 'runtime',
    name: 'Runtime',
    status: ok ? 'pass' : 'fail',
    detail: `Node ${version} on ${platform}${ok ? '' : ` (requires >= ${MIN_NODE_MAJOR})`}`,
    ...(ok ? {} : { hint: `Upgrade Node.js to version ${MIN_NODE_MAJOR} or newer.` }),
  };
}

async function checkSerial(cli: Cli): Promise<DoctorCheck> {
  const platform = cli.deps.platform ?? process.platform;
  const hint = serialPermissionHint(platform);
  const list = cli.deps.listPorts ?? listSerialPorts;

  let ports: readonly SerialPortCandidate[];
  try {
    ports = await list();
  } catch (error) {
    const message =
      error instanceof SerialPortListError || error instanceof Error
        ? error.message
        : String(error);
    return {
      id: 'serial',
      name: 'Serial transport',
      status: 'fail',
      detail: `Failed to enumerate serial ports: ${message}`,
      hint,
    };
  }

  if (ports.length === 0) {
    return {
      id: 'serial',
      name: 'Serial transport',
      status: 'warn',
      detail: '0 serial ports visible; no Rotorflight FC or USB modem detected.',
      hint,
    };
  }

  const matched = ports.filter(looksLikeUsbModem);
  if (matched.length > 0) {
    const names = matched.map((p) => p.path).join(', ');
    return {
      id: 'serial',
      name: 'Serial transport',
      status: 'pass',
      detail: `${ports.length} port(s) visible; FC/USB modem candidate(s): ${names}`,
    };
  }

  return {
    id: 'serial',
    name: 'Serial transport',
    status: 'warn',
    detail: `${ports.length} port(s) visible, but no Rotorflight FC or USB modem was recognized.`,
    hint,
  };
}

async function checkDfu(cli: Cli): Promise<DoctorCheck> {
  const platform = cli.deps.platform ?? process.platform;
  const winNote =
    platform === 'win32'
      ? 'On Windows, install the WinUSB driver for STM32 BOOTLOADER (0483:df11) using Zadig.'
      : undefined;

  const injected = cli.deps.acquireDfu;
  let available: boolean;
  if (injected === 'unavailable') {
    available = false;
  } else if (injected !== undefined) {
    available = true;
  } else {
    available = await dfuAvailable();
  }

  if (available) {
    return {
      id: 'dfu',
      name: 'DFU / USB readiness',
      status: 'pass',
      detail:
        injected !== undefined
          ? 'DFU transport is available (injected).'
          : 'libusb (usb module) loaded cleanly.',
      ...(winNote !== undefined ? { hint: winNote } : {}),
    };
  }

  return {
    id: 'dfu',
    name: 'DFU / USB readiness',
    status: 'fail',
    detail: 'Native usb (libusb) module could not load; FC DFU flashing is unavailable.',
    hint:
      winNote ??
      'Ensure node-usb / libusb is installed and accessible on this host, or use the Rotorflight Configurator for DFU flashing.',
  };
}

function checkManifest(cli: Cli): DoctorCheck {
  const info = cli.manifestInfo;
  const parts = [
    `source=${info.source}`,
    `sequence=${info.sequence ?? 'none'}`,
    `updatedAt=${info.updatedAt ?? 'none'}`,
    `baselines=${info.baselineCount}`,
  ];
  return {
    id: 'manifest',
    name: 'Manifest',
    status: info.warning !== undefined ? 'warn' : 'pass',
    detail: parts.join(', '),
    ...(info.warning !== undefined ? { hint: info.warning } : {}),
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function nearestExistingDir(target: string): Promise<string | undefined> {
  let current = resolve(target);
  for (;;) {
    if (await pathExists(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function checkHome(cli: Cli): Promise<DoctorCheck> {
  const lockFile = lockPath(cli.home);
  if (await pathExists(lockFile)) {
    return {
      id: 'home',
      name: 'Home / Registry',
      status: 'fail',
      detail: `${cli.home} is locked (${lockFile} exists).`,
      hint: 'Wait for the other heliup process to finish. If it is no longer running, remove the stale lock file.',
    };
  }

  const homeExists = await pathExists(cli.home);
  if (homeExists) {
    try {
      await access(cli.home, constants.R_OK | constants.W_OK);
    } catch (error) {
      return {
        id: 'home',
        name: 'Home / Registry',
        status: 'fail',
        detail: `${cli.home} is not readable/writable: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Check directory permissions or choose another directory with --home.',
      };
    }

    const regPath = registryPath(cli.home);
    if (await pathExists(regPath)) {
      try {
        await access(regPath, constants.R_OK | constants.W_OK);
      } catch (error) {
        return {
          id: 'home',
          name: 'Home / Registry',
          status: 'fail',
          detail: `${regPath} is not readable/writable: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'Check file permissions on registry.json.',
        };
      }
      return {
        id: 'home',
        name: 'Home / Registry',
        status: 'pass',
        detail: `${cli.home} is readable/writable, unlocked, registry.json accessible.`,
      };
    }

    return {
      id: 'home',
      name: 'Home / Registry',
      status: 'pass',
      detail: `${cli.home} is readable/writable and unlocked (registry.json not created yet).`,
    };
  }

  const parent = await nearestExistingDir(cli.home);
  if (parent === undefined) {
    return {
      id: 'home',
      name: 'Home / Registry',
      status: 'fail',
      detail: `Cannot locate a writable parent directory for ${cli.home}.`,
      hint: 'Specify an accessible directory with --home.',
    };
  }

  try {
    await access(parent, constants.R_OK | constants.W_OK);
    return {
      id: 'home',
      name: 'Home / Registry',
      status: 'pass',
      detail: `${cli.home} does not exist yet; parent ${parent} is readable/writable and unlocked.`,
    };
  } catch (error) {
    return {
      id: 'home',
      name: 'Home / Registry',
      status: 'fail',
      detail: `Parent ${parent} for ${cli.home} is not readable/writable: ${error instanceof Error ? error.message : String(error)}`,
      hint: 'Check directory permissions or choose another directory with --home.',
    };
  }
}

export async function commandDoctor(cli: Cli): Promise<number> {
  const checks: DoctorCheck[] = [
    checkRuntime(cli),
    await checkSerial(cli),
    await checkDfu(cli),
    checkManifest(cli),
    await checkHome(cli),
  ];

  const statusWidth = 4; // PASS | WARN | FAIL
  const nameWidth = Math.max(...checks.map((check) => check.name.length));

  cli.out.heading('heliup doctor');
  for (const check of checks) {
    const label = check.status.toUpperCase().padEnd(statusWidth);
    cli.out.line(`  ${label}  ${check.name.padEnd(nameWidth)}  ${check.detail}`);
    if (check.hint !== undefined) {
      cli.out.line(`  ${' '.repeat(statusWidth)}  ${' '.repeat(nameWidth)}  note: ${check.hint}`);
    }

    cli.out.record({
      type: 'doctor-check',
      id: check.id,
      name: check.name,
      status: check.status,
      detail: check.detail,
      hint: nullable(check.hint),
      ...(check.id === 'manifest'
        ? {
            source: cli.manifestInfo.source,
            sequence: nullable(cli.manifestInfo.sequence),
            updatedAt: nullable(cli.manifestInfo.updatedAt),
            baselineCount: cli.manifestInfo.baselineCount,
            warning: nullable(cli.manifestInfo.warning),
          }
        : {}),
    });
  }

  const passed = checks.filter((c) => c.status === 'pass').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const ok = failed === 0;

  cli.out.line();
  cli.out.line(`Summary: ${passed} passed, ${warned} warned, ${failed} failed.`);
  cli.out.record({
    type: 'doctor-summary',
    ok,
    passed,
    warned,
    failed,
  });

  return ok ? EXIT.ok : EXIT.error;
}
