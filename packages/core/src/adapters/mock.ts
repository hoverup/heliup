// SPDX-License-Identifier: GPL-3.0-only

import type { ComponentId, DeviceKind } from '../devices.js';
import type { ApplyContext, BackupArtifact, DetectedVersion, DeviceAdapter } from './types.js';

export interface MockAdapterOptions {
  readonly device: DeviceKind;
  readonly component: ComponentId;
  readonly version?: string;
  /** Make the named step throw, to exercise failure paths. */
  readonly failOn?: 'backup' | 'apply' | 'verify';
  readonly backupData?: string;
}

/**
 * Scriptable stand-in for a real flash adapter. Records every call so tests
 * can assert ordering guarantees (backup strictly before apply, etc.).
 */
export class MockDeviceAdapter implements DeviceAdapter {
  readonly device: DeviceKind;
  readonly component: ComponentId;
  version: string | undefined;
  readonly calls: string[] = [];
  readonly restoredSnapshots: string[] = [];
  private readonly failOn: MockAdapterOptions['failOn'];
  private readonly backupData: string;

  constructor(options: MockAdapterOptions) {
    this.device = options.device;
    this.component = options.component;
    this.version = options.version;
    this.failOn = options.failOn;
    this.backupData = options.backupData ?? `backup of ${options.device}`;
  }

  async detect(): Promise<DetectedVersion | null> {
    this.calls.push('detect');
    if (this.version === undefined) return null;
    return { component: this.component, version: this.version, source: 'mock' };
  }

  async backup(): Promise<BackupArtifact | null> {
    this.calls.push('backup');
    if (this.failOn === 'backup') throw new Error(`mock backup failure on ${this.device}`);
    return {
      device: this.device,
      label: `${this.device} backup`,
      takenAt: new Date().toISOString(),
      data: this.backupData,
    };
  }

  async apply(context: ApplyContext): Promise<void> {
    this.calls.push(`apply:${context.action.kind}`);
    if (this.failOn === 'apply') throw new Error(`mock apply failure on ${this.device}`);
    context.onProgress?.(1);
    if (context.action.kind === 'restore-settings') {
      if (context.action.snapshotId !== undefined) {
        this.restoredSnapshots.push(context.action.snapshotId);
      }
      return;
    }
    if (context.action.target !== undefined) this.version = context.action.target;
  }

  async verify(expectedVersion: string): Promise<boolean> {
    this.calls.push('verify');
    if (this.failOn === 'verify') return false;
    const versionPart = expectedVersion.split(' ')[0]!;
    return this.version === expectedVersion || this.version === versionPart;
  }
}
