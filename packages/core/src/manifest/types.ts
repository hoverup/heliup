// SPDX-License-Identifier: GPL-3.0-only

import type { ComponentId } from '../devices.js';

/**
 * Normalized in-memory form of the compatibility manifest. The JSON wire
 * format additionally allows a bare string as a component spec ("2.2.1",
 * "2.2.x"); parsing normalizes it into a {@link VersionSpec}.
 */

export interface VersionSpec {
  /** Range of versions this baseline is known-good with (era semantics for partials). */
  readonly compatible: string;
  /** Exact version heliup installs when the detected version falls outside `compatible`. */
  readonly recommended?: string;
}

export interface ArtifactRef {
  readonly sha256: string;
  readonly redistributable: boolean;
  /** Direct download URL; present when the artifact is redistributable. */
  readonly url?: string;
  /** Vendor page the user must fetch from when the artifact is not redistributable. */
  readonly fetchFromVendorUrl?: string;
  readonly sizeBytes?: number;
  /**
   * AM32 ONLY: settings that were bench-tested WITH this image and go on with
   * it, per ESC index. They change how a motor behaves, so they are named
   * field by field and applied inside the flash — after the image verifies —
   * by `updateEscFirmware`, which shows them in the confirmation and refuses a
   * field it does not know. Core keeps the names as data; the AM32 layout that
   * gives them meaning is in `@heliup/upstream`, and a manifest test checks
   * every name against it.
   */
  readonly escSettings?: readonly EscSettingsBundle[];
}

/** Settings for ONE ESC position that go with an AM32 image. */
export interface EscSettingsBundle {
  /** The motor output (0-based) — on a Rotorflight heli 0 is the main motor. */
  readonly escIndex: number;
  /** `AM32_EEPROM_LAYOUT` name → byte value. */
  readonly fields: Readonly<Record<string, number>>;
  /** Why, in one line, for the confirmation — what goes wrong without it. */
  readonly reason: string;
}

export interface ComponentArtifacts {
  /** Keyed by hardware target, e.g. "GOOSKY_S2". */
  readonly targets: Readonly<Record<string, ArtifactRef>>;
  /**
   * BOARD CONFIGURATION, keyed by `<manufacturerId>-<boardName>`.
   *
   * A second artifact dimension for the same component, and it exists because
   * Rotorflight firmware is a UNIFIED target: `targets` holds one image per
   * MCU (`STM32F405`), generic across every board using that chip, and this
   * holds the text that makes it a particular helicopter — motor and servo
   * pins, gyro orientation, clock, ESC telemetry. The Configurator splices it
   * into the image before flashing; heliup did not, and produced aircraft
   * missing all of it (see `flash/customDefaults.ts`).
   *
   * Keyed by BOARD because that is what it varies with, where the image varies
   * with the MCU. Both keys come off the same `MSP_BOARD_INFO` payload and
   * neither substitutes for the other.
   */
  readonly boardConfigs?: Readonly<Record<string, ArtifactRef>>;
}

/**
 * `candidate` is a template being QUALIFIED: shipped so it can be applied by
 * name and run on a bench aircraft, never offered on its own. Nothing picks
 * one automatically — `latest()` is always asked for `stable` or `latest`, so
 * a first run cannot land on firmware nobody has flown — and when it ties
 * with a released template over which baseline a snapshot describes, it loses
 * (`baselineDescribing`). Promoting it is changing this one word.
 */
export type Channel = 'stable' | 'latest' | 'candidate';

export interface Baseline {
  readonly id: string;
  readonly channel: Channel;
  readonly notes?: string;
  readonly components: Readonly<Partial<Record<ComponentId, VersionSpec>>> & {
    readonly rotorflight: VersionSpec;
  };
  readonly artifacts?: Readonly<Partial<Record<ComponentId, ComponentArtifacts>>>;
}

export interface Preset {
  readonly id: string;
  /** Id of the baseline this preset is tuned against. */
  readonly appliesTo: string;
  readonly description: string;
  readonly notes?: string;
}

/** Per-version artifact catalog for one component outside the 3 channels. */
export type ComponentReleases = Readonly<Record<string, ComponentArtifacts>>;

/** Optional per-component version vertical catalog shipped alongside baselines. */
export type ManifestReleases = Readonly<Partial<Record<ComponentId, ComponentReleases>>>;

export interface Manifest {
  readonly schemaVersion: 1;
  readonly sequence?: number;
  readonly updatedAt?: string;
  readonly baselines: readonly Baseline[];
  readonly presets: readonly Preset[];
  readonly releases?: ManifestReleases;
}
