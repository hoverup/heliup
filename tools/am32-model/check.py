#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Compare the modelled flash against what the image should have produced."""
import sys
FLASH_START, SIZE = 0x08000000, 64 * 1024
BOOT_END, EEPROM = 0x1000, 0x7c00
flash = open(sys.argv[1], 'rb').read()
want = open(sys.argv[2], 'rb').read()
marker = bytes((0xA5 ^ (i & 0xff)) for i in range(SIZE))
app_hi = BOOT_END + len(want)
ok = True
def check(label, cond):
    global ok
    ok = ok and cond
    print(f'  {"PASS" if cond else "FAIL"}  {label}')
check('bootloader 0x0000..0x1000 byte-identical', flash[:BOOT_END] == marker[:BOOT_END])
check(f'application 0x1000..0x{app_hi:x} equals the image', flash[BOOT_END:app_hi] == want)
check('settings page 0x7c00 byte-identical', flash[EEPROM:EEPROM+0xb8] == marker[EEPROM:EEPROM+0xb8])
check('nothing at or above 0x7c00 changed', flash[EEPROM:] == marker[EEPROM:])
sys.exit(0 if ok else 1)
