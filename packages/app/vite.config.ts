// SPDX-License-Identifier: GPL-3.0-only

import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';

function commit(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'local';
  }
}

export default defineConfig({
  // Relative base so the built app works from any static path.
  base: './',
  build: {
    target: 'es2022',
  },
  define: {
    __HELIUP_BUILD__: JSON.stringify({
      version: process.env.npm_package_version ?? '0.0.0',
      commit: commit(),
      date: new Date().toISOString().slice(0, 10),
    }),
  },
});
