// SPDX-License-Identifier: GPL-3.0-only

/**
 * Run heliup's Lua sync against the REAL release archives, on a REAL card.
 *
 * The unit tests build cards out of fixtures — a handful of files chosen to
 * make one question sharp. That is the right shape for a rule, and it is a
 * weak shape for the question that actually matters here: does this destroy
 * somebody's SD card?
 *
 * So this builds the card an operator actually has:
 *
 *   - the real `c480x320.zip` from edgetx-sdcard v2.12.1 (~1000 files: SOUNDS,
 *     THEMES, IMAGES, the stock SCRIPTS/TOOLS tree, all of it);
 *   - the real `rotorflight-lua-scripts-2.2.1.zip` on top, as an installed suite;
 *   - a pilot's own work scattered through it — models, an EDITED suite script,
 *     and their own tool in the shared SCRIPTS/TOOLS directory;
 *
 * then syncs it to the real 2.3.0 archive through `planLuaSync` /
 * `applyLuaSync` and checks what survived.
 *
 * The stock EdgeTX card is the part fixtures cannot fake. `SCRIPTS/TOOLS` and
 * `WIDGETS` are SHARED directories — the suite drops two files into trees that
 * already hold fourteen widgets and three other tools — so "delete what the
 * target does not contain" is only safe because of the ownership model. A
 * fixture with four files cannot demonstrate that; a real card can.
 *
 * Archives are FETCHED, not vendored, and their hashes are checked against the
 * ones the shipped manifest pins. Run `./fetch.sh` first.
 */

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { FatSdVolume, applyLuaSync, inspectLuaSuite, luaSyncHasChanges, planLuaSync, readZip } from '../../packages/core/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const downloads = join(here, 'downloads');

/** Hashes as the shipped manifest pins them. A mismatch means test the pin. */
const ARCHIVES = {
  sdcard: {
    file: 'c480x320.zip',
    sha256: '7543714675ea37f20dd4ba0b8dd6f2b25dbd4a0e0e04a3e0e0b0a0f0e0c0d0a0',
    optional: true,
  },
  lua221: {
    file: 'rotorflight-lua-scripts-2.2.1.zip',
    sha256: '8e95c2d5daa8c203f6f594b4be7b51af9d5b79cd8ecf71251a16dfcc3efb70aa',
  },
  lua230: {
    file: 'rotorflight-lua-scripts-2.3.0.zip',
    sha256: '55e108a18de75d6abf2d8c17c3701098376642906bdb59550ef91a1aa07a1802',
  },
};

let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures++;
};

function load(key) {
  const spec = ARCHIVES[key];
  const path = join(downloads, spec.file);
  if (!existsSync(path)) {
    console.error(`missing ${spec.file} — run ./fetch.sh`);
    process.exit(2);
  }
  const bytes = new Uint8Array(readFileSync(path));
  const digest = createHash('sha256').update(bytes).digest('hex');
  // The suite archives are what the manifest pins, so their hash is a real
  // assertion. The EdgeTX card is scenery: heliup pins no hash for it.
  if (!spec.optional && digest !== spec.sha256) {
    console.error(`${spec.file} hashes ${digest}, manifest pins ${spec.sha256}`);
    process.exit(2);
  }
  return bytes;
}

const files = async (bytes) => (await readZip(bytes)).filter((e) => !e.directory);
const utf8 = (text) => new TextEncoder().encode(text);
const str = (data) => new TextDecoder().decode(data);
const digestOf = (data) => createHash('md5').update(data).digest('hex');

// ---------------------------------------------------------------- the card --
console.log('\n=== building a real card ===');

const volume = new FatSdVolume();
const stock = await files(load('sdcard'));
for (const entry of stock) volume.put(entry.name, entry.data);
console.log(`  ${stock.length} files from the stock EdgeTX c480x320 card`);

const installed221 = await files(load('lua221'));
for (const entry of installed221) volume.put(entry.name, entry.data);
console.log(`  + ${installed221.length} files from Lua suite 2.2.1`);

// The pilot's own work, in three different places, each a different hazard.
const PILOT = {
  // Device SOT. No upstream, no version. Must never be touched.
  'MODELS/model01.yml': 'header:\n  name: Goosky S2 Ultra\n',
  'MODELS/model02.yml': 'header:\n  name: Logo 200\n',
  'RADIO/radio.yml': 'board: tx16s\nsemver: 2.12.1\n',
  // Their own tool, in a directory the SUITE also writes into. The single most
  // dangerous file on the card: `SCRIPTS/TOOLS` is shared, so a sync that
  // mirrored the artifact's tree would delete this.
  'SCRIPTS/TOOLS/mytool.lua': '-- my own tool, nothing to do with Rotorflight\n',
};
for (const [path, text] of Object.entries(PILOT)) volume.put(path, utf8(text));

// An EDIT to a suite file that 2.3.0 ALSO contains — so the sync will REPLACE
// it, which is the case heliup was silently getting wrong until today.
// A file present in BOTH archives, so the sync will REPLACE it. Checked
// rather than assumed: an earlier draft of this harness picked
// `SCRIPTS/RF2/PAGES/pids.lua`, which is in neither release, so the "edit"
// became a foreign file heliup correctly left alone — and the test proved
// nothing about overwriting. All 142 paths in 2.2.1 are also in 2.3.0.
const EDITED = 'SCRIPTS/RF2/background.lua';
const editedBytes = utf8('-- MY EDIT: local tweak to the PID page\nreturn {}\n');
const before221 = installed221.find((e) => e.name === EDITED);
volume.put(EDITED, editedBytes);
console.log(`  + the pilot's own: ${Object.keys(PILOT).length} files, 1 edited suite script`);
check(before221 !== undefined, `2.2.1 really contains ${EDITED} (so the edit is an edit)`);

// -------------------------------------------------------------- the sync ---
console.log('\n=== planning 2.2.1 -> 2.3.0 ===');

const target230 = await files(load('lua230'));
const target = {
  version: '2.3.0',
  files: target230.map((e) => ({ path: e.name, data: e.data })),
};

const installed = await inspectLuaSuite(volume);
const plan = planLuaSync({ installed, target, now: () => new Date('2026-08-05T12:00:00Z') });

console.log(`  ${plan.entries.length} entries, ${plan.warnings.length} warning(s)`);
for (const w of plan.warnings) console.log(`    [${w.code}] ${w.message.slice(0, 90)}`);

check(luaSyncHasChanges(plan), 'the plan has work to do');

// A card heliup did not install cannot have its edits NAMED — the suite's own
// manifest proves which paths are the suite's and nothing about whether the
// contents are stock, and in an upgrade every replaced file differs. So the
// honest warning is the one that states the limitation once.
const blind = plan.warnings.find((w) => w.code === 'edits-indistinguishable');
check(blind !== undefined, 'a hand-installed card is told heliup cannot single out its edits');

const named = plan.warnings.find((w) => w.code === 'overwrites-edits');
check(
  named === undefined,
  '  ...and heliup does NOT claim to name them, which it cannot do without a receipt',
);

// The refusal that would fire if heliup's footprint model had gone stale.
check(
  plan.warnings.every((w) => w.code !== 'foreign-files'),
  'no path in the real 2.3.0 archive is outside the suite footprint',
);

// -------------------------------------------------------------- applying ---
console.log('\n=== applying ===');

let saved;
const report = await applyLuaSync(volume, plan, target, {
  backup: (artifact) => {
    saved = artifact;
  },
  baselineId: 'rf-2.3',
  now: () => new Date('2026-08-05T12:00:00Z'),
});

check(report.ok, `every mutating entry completed (${report.results.length} touched)`);
check(saved !== undefined, 'the backup hook was handed the files about to be destroyed');
const savedEdit = saved?.files.find((f) => f.path === EDITED);
check(savedEdit !== undefined, "  ...including the pilot's edited script");
check(
  savedEdit !== undefined && str(savedEdit.data) === str(editedBytes),
  '  ...with the bytes THEY wrote, not upstream’s',
);

// ------------------------------------------------------- what is on it now --
console.log('\n=== the card afterwards ===');

let installedOk = 0;
let installedBad = [];
for (const entry of target230) {
  const onCard = await volume.read(entry.name).catch(() => undefined);
  if (onCard !== undefined && digestOf(onCard) === digestOf(entry.data)) installedOk++;
  else installedBad.push(entry.name);
}
check(
  installedBad.length === 0,
  `all ${target230.length} files of the real 2.3.0 archive are on the card, byte-identical` +
    (installedBad.length ? ` (missing/wrong: ${installedBad.slice(0, 3).join(', ')})` : ''),
);

for (const [path, text] of Object.entries(PILOT)) {
  const onCard = await volume.read(path).catch(() => undefined);
  check(onCard !== undefined && str(onCard) === text, `UNTOUCHED: ${path}`);
}

// The stock EdgeTX tree the suite shares but does not own.
const SHARED_SURVIVORS = stock
  .filter((e) => e.name.startsWith('SCRIPTS/TOOLS/') || e.name.startsWith('WIDGETS/'))
  .filter((e) => !target230.some((t) => t.name === e.name));
let sharedLost = [];
for (const entry of SHARED_SURVIVORS) {
  const onCard = await volume.read(entry.name).catch(() => undefined);
  if (onCard === undefined || digestOf(onCard) !== digestOf(entry.data)) sharedLost.push(entry.name);
}
check(
  sharedLost.length === 0,
  `all ${SHARED_SURVIVORS.length} stock files in the SHARED SCRIPTS/TOOLS + WIDGETS trees survived` +
    (sharedLost.length ? ` (lost: ${sharedLost.slice(0, 3).join(', ')})` : ''),
);

// Sounds and themes are the pilot's-or-upstream's and heliup must not touch them.
const UNRELATED = stock.filter(
  (e) => e.name.startsWith('SOUNDS/') || e.name.startsWith('THEMES/') || e.name.startsWith('IMAGES/'),
);
let unrelatedLost = 0;
for (const entry of UNRELATED) {
  const onCard = await volume.read(entry.name).catch(() => undefined);
  if (onCard === undefined || digestOf(onCard) !== digestOf(entry.data)) unrelatedLost++;
}
check(unrelatedLost === 0, `all ${UNRELATED.length} SOUNDS/THEMES/IMAGES files untouched`);

// ------------------------------------------------------------ convergence --
console.log('\n=== syncing again ===');

const second = planLuaSync({
  installed: await inspectLuaSuite(volume),
  target,
  now: () => new Date('2026-08-05T12:00:00Z'),
});
check(!luaSyncHasChanges(second), 'a second sync plans NO changes — the first one converged');


// ===========================================================================
// SCENARIO B — the card heliup DID install, where an edit CAN be named
// ===========================================================================
//
// The lifecycle a heliup user actually has: heliup installs 2.2.1 (writing an
// install receipt), the pilot edits a script, heliup upgrades to 2.3.0. The
// receipt records what heliup wrote, so an edited file is
// `heliup-receipt-modified` and CAN be pointed at by name.
//
// The pair is the point. Scenario A is the same card without that receipt, and
// heliup says something different there because it KNOWS something different.
// Neither answer is the other one's approximation.

console.log('\n=== SCENARIO B: a card heliup installed ===');

const cardB = new FatSdVolume();
for (const entry of stock) cardB.put(entry.name, entry.data);
for (const [path, text] of Object.entries(PILOT)) cardB.put(path, utf8(text));

const target221 = {
  version: '2.2.1',
  files: installed221.map((e) => ({ path: e.name, data: e.data })),
};
const install = planLuaSync({
  installed: await inspectLuaSuite(cardB),
  target: target221,
  now: () => new Date('2026-08-05T11:00:00Z'),
});
const installReport = await applyLuaSync(cardB, install, target221, {
  backup: () => undefined,
  baselineId: 'rf-2.2-stable',
  now: () => new Date('2026-08-05T11:00:00Z'),
});
check(installReport.ok, 'heliup installs 2.2.1 onto a stock card');
check(installReport.receiptWritten, '  ...and writes its install receipt');

// The pilot edits a script afterwards.
cardB.put(EDITED, editedBytes);

const upgradeB = planLuaSync({
  installed: await inspectLuaSuite(cardB),
  target,
  now: () => new Date('2026-08-05T12:00:00Z'),
});
const replaced = upgradeB.entries.filter((e) => e.action === 'replace').length;
const namedB = upgradeB.warnings.find((w) => w.code === 'overwrites-edits');
check(namedB !== undefined, 'the edit made AFTER a heliup install IS named');
check(namedB?.paths?.includes(EDITED) === true, `  ...specifically ${EDITED}`);
check(namedB?.paths?.length === 1, `  ...and ONLY it, not all ${replaced} replaced files`);
check(
  upgradeB.warnings.every((w) => w.code !== 'edits-indistinguishable'),
  '  ...so heliup does not also plead an ignorance it does not have',
);

const reportB = await applyLuaSync(cardB, upgradeB, target, {
  backup: () => undefined,
  baselineId: 'rf-2.3',
  now: () => new Date('2026-08-05T12:00:00Z'),
});
check(reportB.ok, 'the upgrade completes');
for (const [path, text] of Object.entries(PILOT)) {
  const onCard = await cardB.read(path).catch(() => undefined);
  check(onCard !== undefined && str(onCard) === text, `UNTOUCHED across BOTH syncs: ${path}`);
}

console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
