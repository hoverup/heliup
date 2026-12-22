// SPDX-License-Identifier: GPL-3.0-only

/**
 * Can a web page fetch this URL itself?
 *
 * GitHub's raw file host sends `access-control-allow-origin: *`; its release
 * downloads do not. What a browser can fetch from its publisher is never
 * mirrored beside the web app, so heliup does not redistribute it. That matters
 * for `rotorflight-targets`, which publishes no licence.
 */
export function isBrowserFetchable(url: string): boolean {
  return url.startsWith('https://raw.githubusercontent.com/');
}
