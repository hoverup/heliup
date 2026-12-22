#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
#
# Fetch the archives run.mjs drives heliup against. NOT vendored: these are
# upstream releases, and the point of the harness is that they are the real
# ones rather than something committed here and quietly edited.
set -eu
cd "$(dirname "$0")/downloads"

get() { [ -f "$2" ] || curl -fsSL -o "$2" "$1"; echo "  $2"; }

get https://github.com/EdgeTX/edgetx-sdcard/releases/download/v2.12.1/c480x320.zip \
    c480x320.zip
get https://github.com/rotorflight/rotorflight-lua-scripts/releases/download/release%2F2.2.1/rotorflight-lua-scripts-2.2.1.zip \
    rotorflight-lua-scripts-2.2.1.zip
get https://github.com/rotorflight/rotorflight-lua-scripts/releases/download/release%2F2.3.0/rotorflight-lua-scripts-2.3.0.zip \
    rotorflight-lua-scripts-2.3.0.zip
