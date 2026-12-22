// SPDX-License-Identifier: GPL-3.0-only

/**
 * Does the shipped manifest actually resolve to the bytes it promises?
 *
 * Every artifact entry is a URL plus a SHA-256, and until something fetches
 * them BOTH halves are assertions nobody has checked. The failure modes are
 * quiet and total:
 *
 *  - a URL that 404s means the flow dies at download, after the operator has
 *    said yes to a flash;
 *  - a hash that does not match means `fetchVerifiedArtifact` refuses AFTER
 *    spending the download, and heliup looks broken rather than careful;
 *  - a hash that matches a DIFFERENT file than the version pinned beside it is
 *    the one that gets somebody hurt, because nothing downstream re-checks.
 *
 * The manifest's own tests are offline by design — they check shape, and that
 * every pinned URL can be rebuilt from `am32ArtifactFor`, and that a filename
 * names the version its baseline installs. None of that can tell whether the file
 * on the other end exists. This can, and it is the same lesson as
 * `tools/am32-model` and `tools/lua-sync-real`: run it against the real bytes.
 *
 * Network, so it is NOT part of `pnpm run ci`. Run it when a pin changes:
 *
 *   node tools/manifest-verify/run.mjs            # fetch and check everything
 *   node tools/manifest-verify/run.mjs --cached   # only what is already local
 *
 * Downloads land in ./downloads and are reused, so a second run is free.
 *
 * A check that has never failed has not been shown to work — the same reason
 * `tools/am32-model` has `HELIUP_MODEL_FAULT`. So:
 *
 *   HELIUP_VERIFY_FAULT=flip node tools/manifest-verify/run.mjs --cached
 *
 * flips one byte of every downloaded file AFTER it is read, which must turn
 * every hash check red. If it does not, this file is decoration.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// heliup's OWN readers, not a second implementation. Reading these files any
// other way would only prove that a hand-written parser agrees with itself;
// what needs proving is that the code shipping to operators can read what the
// manifest points at. Requires a build (`pnpm run build`).
import { AM32_NAME_SIZE, parseAm32Name } from '../../packages/upstream/dist/index.js';
import { LUA_VERSION_MARKERS, flattenSegments, foldPath, parseIntelHex, readZip } from '../../packages/core/dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DOWNLOADS = join(HERE, 'downloads');
const MANIFEST = join(HERE, '..', '..', 'packages', 'manifest', 'data', 'manifest.json');
const CACHED_ONLY = process.argv.includes('--cached');
const FAULT = process.env.HELIUP_VERIFY_FAULT;

let failures = 0;
const pass = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  failures += 1;
  console.log(`  FAIL  ${msg}`);
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Every artifact in the manifest, flattened with enough context to name it. */
function artifacts(manifest) {
  const out = [];
  for (const baseline of manifest.baselines) {
    for (const [component, byTarget] of Object.entries(baseline.artifacts ?? {})) {
      for (const [target, artifact] of Object.entries(byTarget.targets ?? {})) {
        out.push({
          baselineId: baseline.id,
          component,
          target,
          // The version the baseline INSTALLS, which is `recommended` — a component
          // pin is `{compatible, recommended}` or a bare range string, and
          // only the first form names a version to fetch.
          version:
            typeof baseline.components?.[component] === 'object'
              ? baseline.components[component].recommended
              : undefined,
          ...artifact,
        });
      }
    }
  }
  return out;
}

async function bytesFor(artifact) {
  const name = decodeURIComponent(new URL(artifact.url).pathname.split('/').pop());
  const path = join(DOWNLOADS, name);
  try {
    return { bytes: await readFile(path), name, cached: true };
  } catch {
    /* not cached yet */
  }
  if (CACHED_ONLY) return { name, cached: false };
  const response = await fetch(artifact.url, { redirect: 'follow' });
  if (!response.ok) return { name, cached: false, status: response.status };
  const bytes = Buffer.from(await response.arrayBuffer());
  await writeFile(path, bytes);
  return { bytes, name, cached: false };
}

/**
 * The check that is NOT a hash check: does the file's own content agree with
 * the version the baseline says it installs?
 *
 * A correct hash only proves heliup will download what somebody pinned. It
 * says nothing about whether that is the right release — and the pinned URL
 * and the pinned version are edited by hand, separately, which is exactly how
 * `am32` came to be pinned to Rotorflight's 4.5.1. Intel HEX and ZIP are
 * different enough that this is per-component.
 */
/**
 * Does this filename name this version, as a delimited token?
 *
 * The point is to reject `4.5.10` for a pin of `4.5.1`, so the character after
 * the version may not be a digit. But it MAY be a dot, because every one of
 * these files ends in `.hex` or `.zip` — an earlier version of this excluded
 * dots on both sides and rejected all four real archives while their hashes
 * matched perfectly. What a trailing dot may not be followed by is a digit.
 */
function namesVersion(filename, version) {
  const escaped = version.replace(/\./g, '\\.');
  return new RegExp(`(^|[^0-9.])${escaped}(\\.[^0-9]|[^0-9.]|$)`).test(filename);
}

async function versionEvidence(artifact, bytes) {
  if (artifact.component === 'am32') {
    // The 32-byte name block at `eepromOffset - 32` — the same bytes
    // `readAm32Info` reads off a real ESC, and the same string the ESC reports.
    // The official build has exactly two segments, the code and that block, so
    // the block is the SHORT one. This is the check that would catch an
    // artifact filed under the wrong target key: the manifest keys `am32` on
    // the ESC's own firmware name, so the name inside the file has to be it.
    const segments = parseIntelHex(Buffer.from(bytes).toString('latin1'));
    const block = segments.find((s) => s.data.length === AM32_NAME_SIZE);
    return { kind: 'AM32 name block', value: block && parseAm32Name(block.data), segments };
  }
  if (artifact.component === 'lua-suite') {
    // The suite's own marker, read through heliup's ZIP reader — a scan of the
    // raw archive finds nothing, because the marker is inside a DEFLATE stream.
    // Upstream has shipped this wrong (release/2.2.0-RC4 carried "2.2.0-RC3"),
    // so a mismatch is reported rather than treated as fatal.
    //
    // Matched on the EXACT paths and patterns `LUA_VERSION_MARKERS` defines,
    // not on a loose `rf2.lua` — both releases carry a second file by that
    // name, the 125-byte SCRIPTS/TOOLS launcher, and it sorts first in the
    // 2.3.0 archive. A loose match reported "no marker" for an archive whose
    // marker is exactly where heliup looks for it.
    const entries = await readZip(new Uint8Array(bytes));
    const byPath = new Map(entries.map((entry) => [foldPath(entry.name), entry]));
    for (const marker of LUA_VERSION_MARKERS) {
      const entry = byPath.get(foldPath(marker.path));
      if (entry === undefined) continue;
      const found = marker.pattern.exec(new TextDecoder().decode(entry.data));
      if (found?.[1] !== undefined) {
        return { kind: 'luaVersion marker', value: found[1], from: marker.path };
      }
    }
    return { kind: 'luaVersion marker', value: undefined };
  }
  if (artifact.component === 'rotorflight') {
    // Not a version check — a CAN-HELIUP-EVEN-USE-THIS check, and it is the
    // first step of the most dangerous operation heliup performs. A mass erase
    // has already happened by the time an unflashable image is noticed.
    //
    // `flattenSegments` refuses a gap over 64 KiB, which is the guard against
    // treating a multi-region file as one application image; these have eleven
    // and twelve segments, so it is doing real work rather than passing
    // trivially. The flat length is what DFU actually writes, so it is the
    // number to compare against a bench run.
    const segments = parseIntelHex(Buffer.from(bytes).toString('latin1'));
    const flat = flattenSegments(segments);
    return { kind: 'flashable image', segments, flat };
  }
  return { kind: 'none' };
}

async function main() {
  await mkdir(DOWNLOADS, { recursive: true });
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  const all = artifacts(manifest);
  console.log(`=== ${all.length} artifact(s) in the shipped manifest ===\n`);

  for (const artifact of all) {
    const label = `${artifact.baselineId} ${artifact.component}/${artifact.target} (${artifact.version})`;
    console.log(label);

    if (typeof artifact.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(artifact.sha256)) {
      fail(`${label}: sha256 is not 64 hex characters — placeholders must never ship`);
      continue;
    }

    const got = await bytesFor(artifact);
    if (got.bytes === undefined) {
      if (CACHED_ONLY) {
        console.log(`  SKIP  ${got.name} not cached`);
        continue;
      }
      fail(`${label}: ${artifact.url} did not download (HTTP ${got.status ?? 'error'})`);
      continue;
    }

    // Corrupt AFTER caching, so the fault run does not poison ./downloads for
    // the next honest one.
    if (FAULT === 'flip') {
      got.bytes = Buffer.from(got.bytes);
      got.bytes[Math.floor(got.bytes.length / 2)] ^= 0xff;
    }

    const digest = sha256(got.bytes);
    if (digest === artifact.sha256) {
      pass(`${got.name} — ${got.bytes.length} bytes, sha256 matches`);
    } else {
      fail(`${label}: sha256 MISMATCH\n          pinned ${artifact.sha256}\n          actual ${digest}`);
      continue;
    }

    // The filename has to name the version, as a delimited token — the same
    // rule the manifest's offline test enforces, re-checked here against the
    // file that actually arrived rather than against the URL string.
    if (artifact.version === undefined) {
      fail(`${label}: the baseline ships this artifact but pins no version to install`);
    } else if (namesVersion(got.name, artifact.version)) {
      pass(`  ...and its filename names ${artifact.version}`);
    } else {
      fail(`${label}: "${got.name}" does not name version ${artifact.version}`);
    }

    const evidence = await versionEvidence(artifact, got.bytes).catch((error) => ({
      kind: 'unreadable',
      error,
    }));
    if (evidence.kind === 'unreadable') {
      fail(`${label}: heliup's own readers could not parse it — ${evidence.error.message}`);
    } else if (evidence.kind === 'flashable image') {
      const { flat, segments } = evidence;
      if (flat.startAddress !== 0x08000000) {
        fail(`${label}: image starts at 0x${flat.startAddress.toString(16)}, not the STM32 base`);
      } else {
        pass(
          `  ...and heliup flattens its ${segments.length} segments into ` +
            `${(flat.image.length / 1024).toFixed(1)} KiB from 0x08000000 — what DFU writes`,
        );
      }
    } else if (evidence.kind === 'AM32 name block') {
      // The target key IS the name — `am32ArtifactFor` builds the filename from
      // it, and a real ESC reports it. If the block inside disagrees, the
      // manifest is offering one ESC's firmware to another, which is the kind
      // of mistake that ends at a solder station.
      if (evidence.value === artifact.target) {
        pass(`  ...and the name block inside reads ${evidence.value}, matching the target key`);
      } else {
        fail(
          `${label}: the name block inside reads ${evidence.value ?? 'NOTHING'}, but this ` +
            `artifact is filed under target ${artifact.target}`,
        );
      }
      // The two-segment shape the flash planner depends on. A third segment
      // would mean the footprint `planAm32Flash` computes is not the whole
      // image — worth seeing, not worth failing on.
      if (evidence.segments.length !== 2) {
        console.log(
          `  NOTE  ${evidence.segments.length} hex segments, not the expected 2 (code + name block)`,
        );
      }
    } else if (evidence.kind === 'luaVersion marker') {
      if (evidence.value === artifact.version) {
        pass(`  ...and ${evidence.from} inside reads luaVersion = ${evidence.value}`);
      } else {
        // Not a failure: upstream shipped release/2.2.0-RC4 carrying
        // "2.2.0-RC3", which is precisely why planLuaSync warns rather than
        // refusing. But it must be SEEN when a pin is bumped.
        console.log(
          `  NOTE  the ${evidence.kind} inside reads ${evidence.value ?? 'NOTHING'}, not ` +
            `${artifact.version} — heliup will warn artifact-marker-mismatch after installing`,
        );
      }
    }
  }

  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

await main();
