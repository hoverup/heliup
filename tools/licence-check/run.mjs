// SPDX-License-Identifier: GPL-3.0-only

/**
 * EVERY PACKAGE IS GPL-3.0-only, AND EVERY SOURCE FILE SAYS SO.
 *
 * A build has no opinion about a comment, so a file copied in with another SPDX
 * line, or started from a stale template, would be mislabelled silently. This
 * checks each package's declared licence and each file's header.
 *
 * It also holds the architecture's import direction: `@heliup/core` consumes no
 * other package, orchestration consumes no host, and hosts do not reach into
 * each other.
 *
 * A script rather than a test because it reads the source tree, and
 * `@heliup/core` deliberately has no node typings.
 *
 *   node tools/licence-check/run.mjs
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Each package, the licence it declares, and the header its sources must carry. */
const PACKAGES = [
  { dir: 'packages/core', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 50 },
  { dir: 'packages/upstream', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 30 },
  { dir: 'packages/flows', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 30 },
  { dir: 'packages/app', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 35 },
  { dir: 'packages/node', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 8 },
  { dir: 'packages/cmd', roots: ['src'], licence: 'GPL-3.0-only', minFiles: 15 },
  // No `src`: the manifest package is curated DATA plus a schema, and its only
  // code is its tests and the vendoring script.
  { dir: 'packages/manifest', roots: ['test', 'scripts'], licence: 'GPL-3.0-only', minFiles: 4 },
];

/**
 * Import direction. A flow that reaches into the browser shell is one a CLI
 * cannot run, and `@heliup/core` stays at the bottom of the graph.
 */
const MAY_NOT_IMPORT = {
  'packages/core': ['@heliup/upstream', '@heliup/flows', '@heliup/app'],
  'packages/flows': ['@heliup/app', '@heliup/node', '@heliup/cmd'],
  // A host implementation may not reach for another host's. `@heliup/node`
  // exists because `@heliup/core` deliberately has no node typings and no DOM
  // ones; importing the browser shell here would put a `navigator` behind an
  // interface a terminal implements, which is the same category error the
  // package boundary was drawn to prevent.
  'packages/node': ['@heliup/app', '@heliup/cmd'],
  'packages/cmd': ['@heliup/app'],
  'packages/app': ['@heliup/node', '@heliup/cmd'],
};

function sources(dir) {
  let out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(sources(path));
    else if (entry.isFile() && /\.(ts|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

const problems = [];

for (const pkg of PACKAGES) {
  const files = pkg.roots.flatMap((root) => sources(join(ROOT, pkg.dir, root)));

  // Guards the checker itself: a walk that returned nothing would make every
  // assertion below vacuously true, which is the one way a licence check can
  // fail silently.
  if (files.length < pkg.minFiles) {
    problems.push(`${pkg.dir}: found only ${files.length} source files — the walk is broken`);
    continue;
  }

  const declared = JSON.parse(readFileSync(join(ROOT, pkg.dir, 'package.json'), 'utf8')).license;
  if (declared !== pkg.licence) {
    problems.push(`${pkg.dir}/package.json declares "${declared}", expected "${pkg.licence}"`);
  }

  const header = `// SPDX-License-Identifier: ${pkg.licence}`;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // The SPDX line is first, EXCEPT behind one of two things that have to be
    // first themselves: vitest only reads its environment pragma on line one,
    // and a shebang is a shebang. Anything else pushing the licence down is a
    // file that has drifted, so the allowance is these two and no more.
    const lines = text.split('\n');
    const start = lines.findIndex(
      (line) => !line.startsWith('#!') && !line.startsWith('// @vitest-environment'),
    );
    if (lines[start] !== header) {
      problems.push(`${relative(ROOT, file)}: header is "${lines[start]}", expected "${header}"`);
    }
    for (const forbidden of MAY_NOT_IMPORT[pkg.dir] ?? []) {
      if (text.includes(`from '${forbidden}'`)) {
        problems.push(
          `${relative(ROOT, file)}: ${pkg.dir} may not import ${forbidden}`,
        );
      }
    }
  }
  console.log(`  ${pkg.dir.padEnd(20)} ${pkg.licence.padEnd(13)} ${files.length} files`);
}

if (problems.length > 0) {
  console.error(`\n${problems.length} licence problem(s):`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exitCode = 1;
} else {
  console.log('\nlicence headers and import boundaries intact');
}
