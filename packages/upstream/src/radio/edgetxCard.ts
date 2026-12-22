// SPDX-License-Identifier: GPL-3.0-only

// ---------------------------------------------------------------------------
// EdgeTX SD card layout
//
// Directory names, file names and board flavours established by reading
// EdgeTX's `radio/src/sdcard.h` and the edgetx-sdcard distribution. EdgeTX is
// GPL-2.0-only, so record facts here and never copy its code.
// ---------------------------------------------------------------------------

/**
 * Root directories EdgeTX defines. Transcribed from `radio/src/sdcard.h`
 * (`MODELS_PATH`, `RADIO_PATH`, …), cross-checked against the real
 * `c480x320.zip` from edgetx-sdcard v2.12.1, whose root holds exactly:
 * FIRMWARE IMAGES LOGS MODELS RADIO SCREENSHOTS SCRIPTS SOUNDS TEMPLATES
 * THEMES WIDGETS and `edgetx.sdcard.version`.
 *
 * heliup lists these to recognise a radio card. It reads none of them except
 * RADIO/radio.yml and writes into none of them except SCRIPTS and WIDGETS:
 * MODELS, LOGS and SOUNDS are the pilot's own work.
 */
export const EDGETX_ROOT_DIRS = [
  'BACKUP',
  'FIRMWARE',
  'IMAGES',
  'LAYOUTS',
  'LOGS',
  'MODELS',
  'RADIO',
  'SCREENSHOTS',
  'SCRIPTS',
  'SOUNDS',
  'TEMPLATES',
  'THEMES',
  'WIDGETS',
] as const;

/**
 * Root directories that only exist on a colour radio. `IMAGES` is
 * `BITMAPS_PATH`, and THEMES/LAYOUTS/WIDGETS are the colour-LCD widget
 * system; the b&w variants in edgetx-sdcard (e.g. `bw128x64`) ship none of
 * them. This is weak evidence — a pilot can create a directory — so it is
 * reported as a hint and never as an identity.
 */
export const EDGETX_COLOR_ONLY_DIRS = ['IMAGES', 'LAYOUTS', 'THEMES', 'WIDGETS'] as const;

/**
 * The SD *content* version marker, at the root of the card.
 *
 * Written by the edgetx-sdcard distribution: `sdcard/global/edgetx.sdcard.version`
 * is rsynced into every variant's root by `generate.sh`. Confirmed present at
 * the root of the real `c480x320.zip` (v2.12.1), containing `2.12.1\n`.
 *
 * It is NOT read by the firmware — `edgetx.sdcard.version` appears nowhere in
 * the EdgeTX C++ sources — so nothing enforces it and nothing updates it when
 * the radio is reflashed. It says which SD-card package was unpacked, and
 * that is all heliup may claim from it.
 *
 * Observed contents by tag, which is why heliup treats it as a generation and
 * not as a version:
 *
 *   v2.4.0-rc1  "2.4V0037"  (legacy OpenTX `<ver>V<build>` form, no newline)
 *   v2.5.0      "2.5"       v2.7.0 "2.7"   v2.8.0 "2.8"   (no newline)
 *   v2.9.0      "2.9\n"
 *   v2.10.0     "2.10\n"    v2.10.5 "2.10\n"   <- NOT bumped for the patch
 *   v2.11.0     "2.11\n"    v2.11.5 "2.11.5\n"
 *   v2.12.0     "2.12\n"    v2.12.1 "2.12.1\n"
 */
export const EDGETX_SDCARD_VERSION_FILE = 'edgetx.sdcard.version';

/**
 * Radio settings, written by the firmware itself.
 *
 * `RADIO_SETTINGS_YAML_PATH` in `radio/src/sdcard.h`. `struct_RadioData`
 * (e.g. `radio/src/storage/yaml/yaml_datastructs_tx15.cpp:377`) begins with
 * two write-only custom attributes:
 *
 *   YAML_CUSTOM("semver", nullptr, w_semver)   -> the `VERSION` macro,
 *       `${VERSION_MAJOR}.${VERSION_MINOR}.${VERSION_REVISION}` (CMakeLists.txt:33)
 *   YAML_CUSTOM("board",  nullptr, w_board)    -> the `FLAVOUR` macro,
 *       `-DFLAVOUR="${FLAVOUR}"` (radio/src/CMakeLists.txt:208)
 *
 * The reader function is `nullptr` for both: the firmware writes them and
 * never reads them back. So they describe the build that last SAVED radio
 * settings, which is the closest thing an SD card holds to "what EdgeTX is
 * this" — but it lags a reflash until the pilot next changes a setting, and
 * heliup must say so rather than present it as the running version.
 */
export const EDGETX_RADIO_SETTINGS_FILE = 'RADIO/radio.yml';

/**
 * `FLAVOUR` values heliup can name. The list is deliberately short and
 * additive: an unknown flavour is reported verbatim, never guessed at.
 * From `radio/src/targets/<board>/CMakeLists.txt` (`set(FLAVOUR …)`) matched
 * to the marketing names in `edgetx-sdcard/sdcard.json`. (Written with a
 * placeholder rather than a glob on purpose: a `*` before the `/` would close
 * this comment.)
 */
export const EDGETX_BOARD_NAMES: Readonly<Record<string, string>> = {
  tx15: 'RadioMaster TX15',
  tx16s: 'RadioMaster TX16S',
  tx16smk3: 'RadioMaster TX16S MK3',
  tx12mk2: 'RadioMaster TX12 MK2',
  boxer: 'RadioMaster Boxer',
  pocket: 'RadioMaster Pocket',
  zorro: 'RadioMaster Zorro',
  mt12: 'RadioMaster MT12',
  gx12: 'RadioMaster GX12',
  t15: 'Jumper T15',
  t15pro: 'Jumper T15 Pro',
  t16: 'Jumper T16',
  t18: 'Jumper T18',
  t20: 'Jumper T20',
  x10: 'FrSky Horus X10',
  x10express: 'FrSky Horus X10 Express',
  x12s: 'FrSky Horus X12s',
  x9e: 'FrSky X9E',
  x9dp2019: 'FrSky X9D Plus 2019',
};
