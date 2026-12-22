#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Bundle `@heliup/cmd` into a standalone publishable npm package under
 * `packages/cmd/dist-standalone/`.
 *
 * All `@heliup/*` workspace packages and the bundled manifest JSON are inlined
 * into a single `bin.mjs`, while the two native addons (`serialport`, `usb`)
 * remain external dependencies installed by npm for the user's platform.
 */

import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cmdDir = resolve(scriptDir, '..');
const repoRoot = resolve(cmdDir, '..', '..');
const outDir = join(cmdDir, 'dist-standalone');
const entryPoint = join(cmdDir, 'src', 'bin.ts');
const outFile = join(outDir, 'bin.mjs');

const cmdPkg = JSON.parse(readFileSync(join(cmdDir, 'package.json'), 'utf8'));
const nodePkg = JSON.parse(readFileSync(join(repoRoot, 'packages', 'node', 'package.json'), 'utf8'));

const serialportVersion = nodePkg.dependencies?.serialport;
const usbVersion = nodePkg.dependencies?.usb;
if (!serialportVersion || !usbVersion) {
  throw new Error('Could not resolve serialport/usb dependency ranges from packages/node/package.json');
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['serialport', 'usb'],
  logLevel: 'warning',
});

// Guarantee a single leading shebang and executable bit.
const rawBundle = readFileSync(outFile, 'utf8');
const stripped = rawBundle.replace(/^(?:#![^\n]*\n)+/, '');
writeFileSync(outFile, `#!/usr/bin/env node\n${stripped}`, 'utf8');
chmodSync(outFile, 0o755);

const standalonePkg = {
  name: 'heliup',
  version: cmdPkg.version,
  description: cmdPkg.description,
  license: 'GPL-3.0-only',
  type: 'module',
  bin: {
    heliup: './bin.mjs',
  },
  files: ['bin.mjs', 'LICENSE', 'README.md'],
  engines: {
    node: '>=20',
  },
  dependencies: {
    serialport: serialportVersion,
    usb: usbVersion,
  },
};

writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(standalonePkg, null, 2)}\n`, 'utf8');
copyFileSync(join(repoRoot, 'LICENSE'), join(outDir, 'LICENSE'));

const readme = `# heliup

Standalone CLI package for \`heliup\` — read, plan, back up, and update Rotorflight flight controllers, ESCs, ELRS receivers, and EdgeTX radios.

## Install

Requires Node.js >= 20.

\`\`\`sh
npm i -g heliup
# or from a local tarball:
npm i -g ./heliup-${cmdPkg.version}.tgz
\`\`\`

## Verify setup

Run this first to check Node version, native serial/USB modules, and device permissions:

\`\`\`sh
heliup doctor
\`\`\`

## OS USB & DFU prerequisites

- **macOS**: Works out of the box (no drivers or udev rules required).
- **Linux**: Add your user to the \`dialout\` group (or \`uucp\` on Arch) for serial access, and add udev rules for STM32 DFU (\`0483:df11\`) and VCP (\`0483:5740\`). Re-login and replug the device afterwards.
- **Windows**: Serial VCP usually works automatically; for STM32 DFU flashing, install the **WinUSB** driver for the DFU device (\`0483:df11\`) using Zadig.

## Common commands

\`\`\`sh
heliup detect
heliup snapshot capture
heliup plan
heliup run
heliup scan esc
heliup scan rx
heliup tx scan
heliup radio read
heliup --help
\`\`\`

## License

GPL-3.0-only
`;

writeFileSync(join(outDir, 'README.md'), readme, 'utf8');

const sizeBytes = statSync(outFile).size;
const sizeKb = (sizeBytes / 1024).toFixed(1);
console.log(`Built ${outFile} (${sizeKb} KiB)`);
console.log(`To create a tarball:`);
console.log(`  cd packages/cmd/dist-standalone && npm pack`);
