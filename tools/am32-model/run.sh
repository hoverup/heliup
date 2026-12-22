#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
#
# Run heliup's ESC flash command stream through AM32's OWN flash routine.
#
#   ./run.sh            fetch the upstream source, build, run every case
#
# Needs: gcc, node, and network access to raw.githubusercontent.com the first
# time (the upstream file is not vendored — see README.md).
set -euo pipefail
cd "$(dirname "$0")"

UPSTREAM="https://raw.githubusercontent.com/am32-firmware/AM32-bootloader/master/Mcu/f051/Src/eeprom.c"

if [ ! -f eeprom_real.c ]; then
  echo "fetching AM32's eeprom.c…"
  curl -fsSL "$UPSTREAM" -o eeprom_upstream.c
  # The ONLY edit: point at the host shim instead of the CMSIS-dependent header.
  sed 's|#include "eeprom.h"|#include "shim_eeprom.h"|' eeprom_upstream.c > eeprom_real.c
  if ! diff -q <(sed 's|#include "shim_eeprom.h"|#include "eeprom.h"|' eeprom_real.c) eeprom_upstream.c >/dev/null; then
    echo "refusing to run: eeprom_real.c differs from upstream by more than its include" >&2
    exit 1
  fi
fi

# The 32-bit-address casts warn on a 64-bit host; that is the point of the mapping.
gcc -std=gnu11 -O1 -Wno-int-to-pointer-cast -o model model.c
fail=0

run() { # <label> <bytes> <mode> <expect-refusal?>
  local label=$1 bytes=$2 mode=$3 expect=$4
  echo
  echo "── $label"
  if ! node emit-ops.mjs "$bytes" ops.bin "$mode" > emit.log 2>&1; then
    if [ "$expect" = refuse ]; then
      echo "  PASS  heliup refused it"
      sed 's/^/        /' emit.log
      return
    fi
    echo "  FAIL  heliup refused a case it should have accepted"; cat emit.log; fail=1; return
  fi
  if [ "$expect" = refuse ]; then echo "  FAIL  heliup accepted a case it should refuse"; fail=1; fi
  sed 's/^/        /' emit.log
  ./model ops.bin flash.bin | sed 's/^/        /'
  if python3 check.py flash.bin ops.bin.expected; then
    if [ "$expect" = damage ]; then
      echo "  FAIL  expected this to damage the settings page, and it did not"; fail=1
    fi
  else
    if [ "$expect" = damage ]; then
      echo "  PASS  damaged the settings page, as the guard exists to prevent"
    else
      fail=1
    fi
  fi
}

run "heliup, official-size image (fills the region exactly)" 27648 heliup ok
run "heliup, 256 bytes too long" 27904 heliup refuse
run "heliup BEFORE planAm32Flash existed, 256 too long" 27904 legacy damage

# The replay above covers writes only. This runs heliup's WHOLE update against
# the model as a live device, so its reads go through AM32's read_flash_bin too.
echo
echo "── full round trip: heliup's update flow vs AM32's read AND write"
node roundtrip.mjs | sed 's/^/  /' || fail=1

# heliup retries every 4-way command in a flash, so after a lost ACK AM32's own
# save_flash_nolib runs a second time over cells it has already programmed.
# Write 2 is mid-page (no erase, so the retry reprograms in place); write 5 is
# page-aligned (the retry erases and rewrites). Both must come out identical.
for n in 2 5; do
  echo
  echo "── the same flash, with write $n reissued the way a lost ACK makes heliup reissue it"
  HELIUP_MODEL_RETRY=$n node roundtrip.mjs | sed 's/^/  /' || fail=1
done

# A check that cannot go red is worth nothing, so show it going red.
for f in drop=50 flip=7; do
  echo
  echo "── same, with an injected fault ($f) — expected to be caught"
  if HELIUP_MODEL_FAULT=$f node roundtrip.mjs > fault.log 2>&1; then
    echo "  FAIL  the fault was NOT detected"; fail=1
  else
    echo "  PASS  detected by heliup's own verifyAm32"
    grep FAIL fault.log | sed 's/^/  /'
  fi
done

# The settings page is the one write that changes how a MOTOR behaves rather
# than what code runs, and its whole design rests on a claim about the implicit
# erase. Prove it against AM32's own routine, both ways round.
echo
echo "── settings restore: a whole page, and the same restore done wrong"
node settings.mjs | sed 's/^/  /' || fail=1

echo
if [ "$fail" -ne 0 ]; then echo "FAILURES"; exit 1; fi
echo "all cases behaved as expected"
