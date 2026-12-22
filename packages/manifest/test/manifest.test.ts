// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import {
  DEVICE_COMPONENT,
  isComponentId,
  loadManifest,
  type ComponentId,
  type DeviceKind,
} from '@heliup/core';
import { AM32_EEPROM_LAYOUT, am32ArtifactFor } from '@heliup/upstream';
import { collectArtifacts, type VendorEntry } from '../scripts/vendor-artifacts.mjs';
import schema from '../schema/manifest.schema.json';
import manifest from '../data/manifest.json';

/** Last path segment of an artifact URL — the release asset's own filename. */
function assetName(url: string): string {
  const path = url.split(/[?#]/)[0] ?? '';
  return decodeURIComponent(path.split('/').pop() ?? '');
}

/**
 * Every artifact entry, with its component narrowed to a real `ComponentId`
 * and its download URL resolved. The narrowing is a check in its own right:
 * an artifact filed under a component heliup does not have is data nothing
 * can ever look up.
 */
function artifactEntries(): (VendorEntry & { component: ComponentId; url: string })[] {
  return collectArtifacts(manifest).map((entry) => {
    const label = `${entry.baselineId}/${entry.component}/${entry.target}`;
    if (!isComponentId(entry.component)) throw new Error(`${label}: not a heliup component`);
    const url = entry.ref.url ?? entry.ref.fetchFromVendorUrl;
    if (url === undefined) throw new Error(`${label}: no url and no fetchFromVendorUrl`);
    return { ...entry, component: entry.component, url };
  });
}

describe('shipped manifest data', () => {
  it('validates against the JSON Schema (strict producer-side check)', () => {
    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(schema);
    const valid = validate(manifest);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });

  it('parses and resolves with the core engine (consumer-side check)', () => {
    const resolved = loadManifest(manifest);
    const stable = resolved.latest('stable');
    expect(stable?.id).toBe('rf-2.2-stable');
    // Rotorflight FIRMWARE versions on the 4.x line; the 2.2 in the baseline id
    // is the suite/Configurator generation.
    expect(stable?.anchorVersion).toBe('4.6.0');
    expect(stable?.installTarget('lua-suite')).toBe('2.3.0');
    expect(stable?.installTarget('am32')).toBe('2.20');
    // Open ranges deliberately pin no install target; heliup plans a manual step.
    expect(stable?.installTarget('edgetx')).toBeUndefined();
    expect(resolved.presetsFor('rf-2.2-stable').map((p) => p.id)).toEqual([
      'goosky-s2-ultra-official',
    ]);

    // Current / Latest / RC: Latest moves AM32 and the Lua suite forward,
    // RC adds ExpressLRS and EdgeTX release candidates on top.
    const latest = resolved.latest('latest');
    expect(latest?.id).toBe('rf-2.3');
    expect(latest?.anchorVersion).toBe('4.6.0');
    expect(latest?.installTarget('lua-suite')).toBe('2.3.0.1');
    expect(latest?.installTarget('am32')).toBe('2.22');
    expect(latest?.installTarget('edgetx')).toBe('2.12.6');

    const rc = resolved.latest('candidate');
    expect(rc?.id).toBe('rf-2.3.1');
    expect(rc?.installTarget('elrs')).toBe('4.2.0-RC1');
    expect(rc?.installTarget('edgetx')).toBe('3.0.0-rc1');
  });

  it('keeps every preset attached to a real baseline', () => {
    const resolved = loadManifest(manifest);
    for (const preset of resolved.presets) {
      expect(resolved.tryBaseline(preset.appliesTo), `${preset.id} → ${preset.appliesTo}`).toBeDefined();
    }
  });

  // The schema's `^[0-9a-fA-F]{64}$` accepts 64 zeroes, which is exactly the
  // shape a placeholder takes. An artifact entry exists to make the browser
  // refuse a firmware image nobody verified; a hash standing in for one that
  // was never taken inverts that. Entries are added only after the file has
  // actually been downloaded and hashed.
  it('pins no placeholder hashes', () => {
    for (const { baselineId, component, target, ref } of collectArtifacts(manifest)) {
      const label = `${baselineId}/${component}/${target}`;
      expect(ref.sha256, label).toMatch(/^[0-9a-f]{64}$/);
      // A real digest is not one character repeated, and is not the digest of
      // nothing at all.
      expect(new Set(ref.sha256).size, `${label} looks like a filler hash`).toBeGreaterThan(4);
      expect(ref.sha256, `${label} is the sha256 of the empty string`).not.toBe(
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
    }
  });

  // **`ResolvedBaseline.artifactFor` HAS NO VERSION DIMENSION.** It answers "this
  // baseline's image for this target", so asking a baseline for an artifact never checks
  // that the baseline installs the version you wanted — which is exactly how a
  // rollback naming 4.5.1 once resolved the 4.6.0 image in silence. The
  // planner guards the run-time half of that; this guards the DATA half, at
  // the only moment a human is looking: bump a `recommended` without swapping
  // the artifact beside it and this fails.
  //
  // The version has to appear as a delimited token, not a substring — "2.2"
  // occurs inside `AM32_..._2.20.hex` and means something else entirely.
  it('names the version its baseline installs in every artifact filename', () => {
    const resolved = loadManifest(manifest);
    const entries = artifactEntries();
    // A loop over nothing passes every assertion inside it.
    expect(entries.length).toBeGreaterThan(0);
    for (const { baselineId, component, target, url, kind, version } of entries) {
      // Board configs are excluded because they have NO version dimension to
      // check: one config describes a board's wiring, which does not change
      // when a firmware release does. Their equivalent guarantee — an
      // immutable pin — is asserted in the next test, so nothing is dropped.
      if (kind === 'boardConfig') continue;
      // ExpressLRS publishes by COMMIT, never by version (`firmware.zip` under
      // the commit a tag names), so its filename cannot name the version. Its
      // equivalent guarantee — the URL's commit IS the pinned version's tag —
      // is asserted in the ELRS test below, so nothing is dropped.
      if (component === 'elrs') continue;
      const label = `${baselineId}/${component}/${target}`;
      const installs = version ?? resolved.baseline(baselineId).installTarget(component);
      if (installs === undefined) {
        throw new Error(`${label}: an artifact for a component this baseline pins no version for`);
      }
      const token = new RegExp(`(^|[^0-9.])${installs.replace(/\./g, '\\.')}([^0-9]|$)`);
      expect(assetName(url), `${label}: asset does not name ${installs}`).toMatch(token);
    }
  });

  /**
   * EVERY PINNED BOARD CONFIG MUST SURVIVE `loadManifest`, and until 2026-08-06
   * not one of them did.
   *
   * `parseComponentArtifacts` returned `{ targets }` and dropped `boardConfigs`
   * on the floor. The field was declared on the type, present in the schema,
   * pinned for all 14 boards in this file, and read by
   * `ResolvedBaseline.boardConfigFor` — which therefore answered `undefined`
   * for every board on every manifest heliup actually loads.
   *
   * The effect was that `applyBoardConfig` refused EVERY flight-controller
   * flash, naming a board configuration pinned three lines away in this JSON.
   * That is the safe direction — it writes nothing rather than writing a
   * unified image with a blank config area — which is precisely why nothing
   * caught it: no aircraft was damaged, the flash simply could not run, and the
   * error blamed the manifest.
   *
   * Every other test in this file walks the raw JSON. That is what let the gap
   * exist: they proved the DATA was right and never asked what the RESOLVER
   * could see of it. This one goes through `loadManifest` on purpose.
   */
  it('resolves every pinned board configuration through loadManifest', () => {
    const resolved = loadManifest(manifest);
    let checked = 0;
    for (const { baselineId, component, target, kind, version } of artifactEntries()) {
      if (kind !== 'boardConfig') continue;
      const found =
        version !== undefined
          ? resolved.boardConfigForVersion(component, version, target)
          : resolved.baseline(baselineId).boardConfigFor(component, target);
      expect(found, `${baselineId}/${component}/${target}: pinned but not resolvable`).toBeDefined();
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  // A BOARD CONFIG IS NOT VERSIONED, SO IT IS PINNED BY COMMIT INSTEAD.
  //
  // Rotorflight firmware is a unified target: one image per MCU, and a
  // separate text file per BOARD carrying its motor and servo pins, gyro
  // orientation, clock and ESC telemetry. heliup flashed the image without the
  // config and produced aircraft missing all of it — invisibly, because a
  // settings restore cannot put it back either (`flash/customDefaults.ts`).
  //
  // These live in a git repo rather than a release, so there is no version in
  // the filename to check and no asset to hash a release against. The
  // guarantee that replaces it is that the URL names an immutable commit: a
  // branch or tag ref would let the bytes behind a pinned hash change, which
  // for THIS artifact means the wiring of somebody's helicopter changing under
  // a hash that still matches the day it was recorded.
  it('pins every board configuration to an immutable commit', () => {
    let checked = 0;
    for (const { baselineId, component, target, url, kind } of artifactEntries()) {
      if (kind !== 'boardConfig') continue;
      const label = `${baselineId}/${component}/${target}`;
      expect(url, `${label}: not a raw.githubusercontent URL`).toMatch(
        /^https:\/\/raw\.githubusercontent\.com\//,
      );
      // 40 hex characters between the repo and the path — a commit, not a ref.
      expect(url, `${label}: pinned to a ref rather than a commit`).toMatch(
        /raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//,
      );
      // And the key is the one `boardConfigKey` builds from a live board.
      expect(target, `${label}: not <MAKE>-<BOARD>`).toMatch(/^[A-Z0-9]+-[A-Za-z0-9_]+$/);
      checked++;
    }
    // A loop over nothing passes every assertion inside it — and an FC flash
    // now REFUSES without one of these, so zero would mean heliup cannot flash
    // any board at all.
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  // The AM32 target key is the ESC's OWN firmware name, read out of the block
  // below its settings page — not a board table and not an MCU. That is the
  // whole reason AM32 is the easy case, and `am32ArtifactFor` is the code that
  // depends on it: it builds `AM32_<name>_<version>.hex` from a scan result.
  // Pinning the two together means the manifest key cannot drift away from the
  // resolver that has to find it.
  it('keys AM32 artifacts by the name am32ArtifactFor resolves', () => {
    const resolved = loadManifest(manifest);
    let checked = 0;
    for (const { baselineId, component, target, url, kind, version: entryVersion } of artifactEntries()) {
      if (component !== 'am32' || kind !== 'target') continue;
      const version = entryVersion ?? resolved.baseline(baselineId).installTarget('am32');
      if (version === undefined) throw new Error(`${baselineId}: an am32 artifact with no am32 pin`);
      const upstream = am32ArtifactFor({ name: target, version });
      expect(url, `${baselineId}/am32/${target}`).toBe(upstream.url);
      expect(assetName(url)).toBe(upstream.fileName);
      checked++;
    }
    // Both shipped baselines pin am32 2.20, and the Goosky S2 Ultra's main and tail
    // ESCs both read GOOSKY_3S_F421 — one asset serves all four. Asserted as a
    // floor rather than a count so adding a baseline is not a test failure; what
    // must never happen is this loop checking nothing.
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  // A bundled ESC setting is applied to a motor controller inside a flash, so a
  // name heliup does not know must fail HERE, at curation time — the flash
  // would refuse it anyway, but only after somebody had plugged a heli in.
  it('names only AM32 settings heliup knows, as single bytes, in every escSettings bundle', () => {
    const resolved = loadManifest(manifest);
    let checked = 0;
    const checkTargets = (
      source: string,
      targets: Readonly<Record<string, { escSettings?: readonly { escIndex: number; fields: Readonly<Record<string, number>> }[] }>>,
    ): void => {
      for (const [target, ref] of Object.entries(targets)) {
        for (const bundle of ref.escSettings ?? []) {
          for (const [field, value] of Object.entries(bundle.fields)) {
            const spec = AM32_EEPROM_LAYOUT[field];
            expect(spec, `${source}/am32/${target} ESC ${bundle.escIndex}: ${field}`).toBeDefined();
            expect(spec?.size).toBe(1);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThanOrEqual(255);
            checked++;
          }
        }
      }
    };
    for (const baseline of resolved.baselines) {
      checkTargets(baseline.id, baseline.def.artifacts?.am32?.targets ?? {});
    }
    for (const [version, group] of Object.entries(resolved.releases.am32 ?? {})) {
      checkTargets(`release:am32@${version}`, group.targets);
    }
    // rf-2.3, rf-2.3.1, and am32 2.21 ship the main-motor coast setting; never let this loop be empty.
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  // A Lua suite is not flashed to an MCU; it is copied onto the radio's SD
  // card, and one release serves every EdgeTX board. So the target key is the
  // DEVICE the suite lives on — `radio-sd`, the same `DeviceKind` the planner
  // already emits for a `sync-files` action — rather than an invented string.
  it('keys Lua suite artifacts by the device kind that carries the suite', () => {
    const suiteDevices = (Object.keys(DEVICE_COMPONENT) as DeviceKind[]).filter(
      (device) => DEVICE_COMPONENT[device] === 'lua-suite',
    );
    expect(suiteDevices).toEqual(['radio-sd']);
    let checked = 0;
    for (const { baselineId, component, target, url } of artifactEntries()) {
      if (component !== 'lua-suite') continue;
      expect(suiteDevices, `${baselineId}/lua-suite/${target}`).toContain(target);
      // The consumer is `luaSuiteArtifactFromZip`, so the asset has to be the
      // release ZIP and not the handset-only script or a source tarball.
      expect(assetName(url), `${baselineId}/lua-suite/${target}`).toMatch(/\.zip$/);
      checked++;
    }
    // One per set today; a floor, so this cannot pass by checking nothing.
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  // ExpressLRS publishes no per-receiver binary: CI pushes one whole-fleet
  // `firmware.zip` per COMMIT to artifactory.expresslrs.org, and the bytes one
  // receiver needs are an entry inside it plus a block built from the same
  // bundle's own targets.json and hardware layouts (docs/firmware-acquisition.md
  // §3a). So the pin is the BUNDLE, keyed by the device kind that consumes it —
  // `elrs-rx`, the way one Lua suite ZIP is keyed `radio-sd` — and its URL must
  // name the commit the installed version's TAG names, because a filename that
  // cannot say "4.1.0" needs some other way to be wrong loudly.
  //
  // Tag → commit, from `https://artifactory.expresslrs.org/ExpressLRS/index.json`
  // (and `git ls-remote --tags`), checked 2026-12-19. Add a line when a pin moves.
  const ELRS_TAG_COMMITS: Readonly<Record<string, string>> = {
    '3.6.4': 'b61c9e24305b2f80046a5e0b3c4edf56c4f059a3',
    '4.0.1': 'b5a5b5fdbed0d8420d0b4f5a3c55f380557def74',
    '4.1.0': 'a9d4a9cb5b5687c4c9d7e9e7fbdf44ad93651da6',
    '4.2.0-RC1': '593b24aac31513faa7eaf452835dd6877de16800',
  };
  it('pins ELRS as the release bundle, keyed elrs-rx, at the commit its version is tagged', () => {
    const resolved = loadManifest(manifest);
    let checked = 0;
    for (const { baselineId, component, target, url, version } of artifactEntries()) {
      if (component !== 'elrs') continue;
      const label = `${baselineId}/elrs/${target}`;
      expect(target, label).toBe('elrs-rx');
      const installs = version ?? resolved.baseline(baselineId).installTarget('elrs');
      const commit = installs === undefined ? undefined : ELRS_TAG_COMMITS[installs];
      expect(commit, `${label}: no known commit for ExpressLRS ${installs}`).toBeDefined();
      expect(url, label).toBe(`https://artifactory.expresslrs.org/ExpressLRS/${commit}/firmware.zip`);
      checked++;
    }
    // Shipped baselines + releases cover 3.6.4, 4.0.1, 4.1.0, and 4.2.0-RC1.
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it('keys EdgeTX firmware release bundles by radio-fw as zip assets', () => {
    const resolved = loadManifest(manifest);
    let checked = 0;
    for (const { baselineId, component, target, url, version } of artifactEntries()) {
      if (component !== 'edgetx') continue;
      const label = `${baselineId}/edgetx/${target}`;
      expect(target, label).toBe('radio-fw');
      expect(assetName(url), label).toMatch(/\.zip$/);
      const found =
        version !== undefined
          ? resolved.artifactForVersion('edgetx', version, 'radio-fw')
          : resolved.baseline(baselineId).artifactFor('edgetx', 'radio-fw');
      expect(found, label).toBeDefined();
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it('exposes the full expanded version verticals across baselines and releases', () => {
    const resolved = loadManifest(manifest);
    expect(resolved.versionsFor('rotorflight')).toEqual(['4.6.0', '4.5.1']);
    expect(resolved.versionsFor('am32')).toEqual(['2.22', '2.21', '2.20', '2.19']);
    expect(resolved.versionsFor('elrs')).toEqual(['4.2.0-RC1', '4.1.0', '4.0.1', '3.6.4']);
    expect(resolved.versionsFor('lua-suite')).toEqual(['2.3.0.1', '2.3.0', '2.2.1']);
    expect(resolved.versionsFor('edgetx')).toEqual(['3.0.0-rc1', '2.12.6', '2.12.2', '2.11.9']);
  });
});
