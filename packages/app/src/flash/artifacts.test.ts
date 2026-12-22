// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { vendoredArtifactPath } from './artifacts.js';

describe('vendoredArtifactPath', () => {
  it('derives the vendored path from the hash and the URL extension', () => {
    expect(
      vendoredArtifactPath({
        sha256: 'AB'.repeat(32),
        redistributable: true,
        url: 'https://github.com/rotorflight/rotorflight-firmware/releases/download/release%2F4.6.0/fw_GOOSKY_F4MINI.hex',
      }),
    ).toBe(`artifacts/${'ab'.repeat(32)}.hex`);
  });

  it('fetches a board configuration from its publisher', () => {
    const url = 'https://raw.githubusercontent.com/rotorflight/rotorflight-targets/abc/configs/X.config';
    expect(vendoredArtifactPath({ sha256: 'a'.repeat(64), redistributable: true, url })).toBe(url);
  });

  it('has no path for something that is not redistributable', () => {
    expect(
      vendoredArtifactPath({ sha256: 'ab'.repeat(32), redistributable: false }),
    ).toBeUndefined();
  });
});

describe('the browser’s remedy for a missing artifact', () => {
  it('names the build step nobody ran, because only this host can', () => {
    // `@heliup/flows` used to carry this sentence, which made it wrong in the
    // CLI — `pnpm --filter @heliup/app run vendor` is not what an empty
    // `<home>/artifacts` needs. It belongs to whoever chose where the bytes
    // live, which is this locator.
    expect(vendoredArtifactPath.missingRemedy).toMatch(/run vendor/);
    expect(vendoredArtifactPath.missingRemedy).toMatch(/bench/);
  });
});
