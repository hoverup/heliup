#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Vendors the artifacts a browser cannot fetch from their publisher into
 * <outDir>/artifacts/<sha256><ext>, with their source links in SOURCES.txt, downloading from the manifest URL and
 * verifying the SHA-256 on the way in. Any mismatch fails the run — this is
 * the supply-chain gate the deploy workflow runs before publishing, and it
 * is what lets the browser fetch firmware same-origin (GitHub release
 * assets do not allow cross-origin fetches).
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBrowserFetchable } from '@heliup/core';

/** `artifacts/`-relative file name: the hash itself, keeping the URL's extension. */
export function artifactFileName(ref) {
  const pathname = new URL(ref.url).pathname;
  const dot = pathname.lastIndexOf('.');
  const ext = dot === -1 ? '' : pathname.slice(dot);
  return `${ref.sha256.toLowerCase()}${ext}`;
}

/** Flatten manifest artifact entries from baselines and releases. */
export function collectArtifacts(manifest) {
  const entries = [];
  const pushGroup = (sourceLabel, component, group, version) => {
    for (const [target, ref] of Object.entries(group.targets ?? {})) {
      entries.push({
        baselineId: sourceLabel,
        component,
        target,
        ref,
        kind: 'target',
        ...(version !== undefined ? { version } : {}),
      });
    }
    // Board configurations are artifacts too, and they are the ones a flash
    // now REFUSES to proceed without — a dev server that vendored the image
    // but not the board config would fail every FC flash offline.
    //
    // Tagged, because they are a different KIND of pin. An image asset names
    // the version its baseline or release installs, and a test enforces that;
    // a board config has no version dimension at all — it is pinned to an
    // immutable commit in the URL instead, and has its own test for that.
    for (const [board, ref] of Object.entries(group.boardConfigs ?? {})) {
      entries.push({
        baselineId: sourceLabel,
        component,
        target: board,
        ref,
        kind: 'boardConfig',
        ...(version !== undefined ? { version } : {}),
      });
    }
  };
  for (const baseline of manifest.baselines) {
    for (const [component, group] of Object.entries(baseline.artifacts ?? {})) {
      pushGroup(baseline.id, component, group);
    }
  }
  for (const [component, versions] of Object.entries(manifest.releases ?? {})) {
    for (const [version, group] of Object.entries(versions ?? {})) {
      pushGroup(`release:${component}@${version}`, component, group, version);
    }
  }
  return entries;
}

/** The licence each publisher's binaries are released under. */
const LICENCES = {
  'EdgeTX/edgetx': 'GPL-2.0',
  'ExpressLRS/ExpressLRS': 'GPL-3.0',
  'am32-firmware/AM32': 'GPL-3.0',
  'rotorflight/rotorflight-firmware': 'GPL-3.0',
  'rotorflight/rotorflight-lua-scripts': 'GPL-3.0',
};

/**
 * The source a mirrored binary was built from. Throws for anything it cannot
 * name: a GPL binary must not be published without its source link.
 */
export function sourceOf(url) {
  const release = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//.exec(url);
  // ExpressLRS publishes builds under the commit they were built from.
  const elrs = /^https:\/\/artifactory\.expresslrs\.org\/ExpressLRS\/([0-9a-f]{40})\//.exec(url);
  const repo = release ? release[1] : elrs ? 'ExpressLRS/ExpressLRS' : undefined;
  const licence = repo === undefined ? undefined : LICENCES[repo];
  if (licence === undefined) throw new Error(`no known source or licence for ${url}`);
  const ref = release ? decodeURIComponent(release[2]) : elrs[1];
  return { licence, source: `https://github.com/${repo}/tree/${ref}` };
}

/** The notice published beside the mirrored binaries. */
export function sourcesNotice(refs) {
  const lines = refs.map((ref) => {
    const { licence, source } = sourceOf(ref.url);
    return `${artifactFileName(ref)}\n  from:    ${ref.url}\n  source:  ${source}\n  licence: ${licence}`;
  });
  return `These files are unmodified copies of their publishers' releases.\n\n${[...new Set(lines)].sort().join('\n\n')}\n`;
}

async function main() {
  const outDir = process.argv[2];
  if (outDir === undefined) {
    console.error('usage: vendor-artifacts.mjs <outDir>');
    process.exit(2);
  }
  const manifestPath = new URL('../data/manifest.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entries = collectArtifacts(manifest);
  mkdirSync(join(outDir, 'artifacts'), { recursive: true });
  const mirrored = [];
  let vendored = 0;
  for (const { baselineId, component, target, ref } of entries) {
    const label = `${baselineId}/${component}/${target}`;
    if (ref.redistributable !== true || ref.url === undefined) {
      console.log(`skip ${label}: not redistributable`);
      continue;
    }
    if (isBrowserFetchable(ref.url)) {
      console.log(`skip ${label}: the browser fetches it from its publisher`);
      continue;
    }
    sourceOf(ref.url);
    const response = await fetch(ref.url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`${label}: HTTP ${response.status} for ${ref.url}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== ref.sha256.toLowerCase()) {
      throw new Error(
        `${label}: sha256 mismatch — manifest pins ${ref.sha256}, download is ${digest}`,
      );
    }
    const file = artifactFileName(ref);
    writeFileSync(join(outDir, 'artifacts', file), bytes);
    mirrored.push(ref);
    vendored++;
    console.log(`vendored ${label} → artifacts/${file} (${bytes.length} bytes)`);
  }
  writeFileSync(join(outDir, 'artifacts', 'SOURCES.txt'), sourcesNotice(mirrored));
  console.log(`${vendored}/${entries.length} artifact entries vendored, all hashes verified`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
