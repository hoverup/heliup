// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { Am32ArtifactError, am32ArtifactFor } from './am32Artifact.js';

describe('am32ArtifactFor', () => {
  it('names the asset an ESC actually asks for', () => {
    // Read off a real Goosky S2 Ultra; the resulting file was downloaded and
    // hashed identical to the ESC's own application region.
    const ref = am32ArtifactFor({ name: 'GOOSKY_3S_F421', version: '2.20' });
    expect(ref.fileName).toBe('AM32_GOOSKY_3S_F421_2.20.hex');
    expect(ref.tag).toBe('v2.20');
    expect(ref.url).toBe(
      'https://github.com/am32-firmware/AM32/releases/download/v2.20/AM32_GOOSKY_3S_F421_2.20.hex',
    );
  });

  it('refuses a name that did not come from a programmed name block', () => {
    // parseAm32Name already rejects unprogrammed flash; this is the second
    // gate, because a half-recognised name must never become a URL.
    for (const name of ['', 'GOOSKY 3S', '../../etc/passwd', 'GOOSKY-3S']) {
      expect(() => am32ArtifactFor({ name, version: '2.20' })).toThrowError(Am32ArtifactError);
    }
  });

  it('refuses a version that is not AM32-shaped', () => {
    // AM32 versions are MAJOR.MINOR — a three-part version means heliup has
    // read the wrong bytes, which is exactly what it used to do.
    for (const version of ['2', '2.20.1', 'v2.20', '']) {
      expect(() => am32ArtifactFor({ name: 'AM32_F051_16', version })).toThrowError(
        Am32ArtifactError,
      );
    }
  });
});
