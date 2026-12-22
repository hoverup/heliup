// SPDX-License-Identifier: GPL-3.0-only

// Injected at build time by the `define` block in vite.config.ts.
declare const __HELIUP_BUILD__: {
  readonly version: string;
  readonly commit: string;
  readonly date: string;
};

// Vite's `?raw` suffix, which reads a file's text at bundle time. Used so the
// shell smoke test can load the shipped index.html without pulling node
// typings into a package that is deliberately browser-only (`types: []`).
declare module '*?raw' {
  const content: string;
  export default content;
}
