#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only

/**
 * The `heliup` binary: process plumbing and nothing else.
 *
 * Everything that could be wrong is in {@link run}, which returns an exit code
 * instead of calling `process.exit` — so the tests exercise the real command
 * surface without spawning anything.
 *
 * The explicit exit is not decoration. A serial port heliup deliberately
 * ABANDONED rather than closed (an FC rebooting out of the Rotorflight CLI)
 * leaves a file descriptor open, and an open descriptor can hold node's event
 * loop past the last thing the operator asked for. Waiting for stdout to drain
 * and then exiting is what makes `heliup snapshot capture | head` return
 * promptly with its output intact rather than either hanging or truncating.
 */

import { run } from './run.js';

const code = await run({
  argv: process.argv.slice(2),
  sinks: {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  },
});

// The callback fires once the write queue has drained, which is what a piped
// stdout needs before an explicit exit can be safe.
await new Promise<void>((resolve) => {
  process.stdout.write('', () => resolve());
});
process.exit(code);
