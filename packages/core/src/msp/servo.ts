// SPDX-License-Identifier: GPL-3.0-only

/**
 * Servo centres, as Rotorflight 4.6.0 serves them.
 *
 * Read off the firmware that serves them (`src/main/msp/msp.c`,
 * `src/main/flight/servos.{c,h}`, `msp_protocol.h` at release/4.6.0):
 *
 *  - MSP_SERVO_CONFIGURATIONS (120): `u8 count`, then per servo eight u16 —
 *    mid, min, max, rneg, rpos, rate, speed, flags. (min/max are signed offsets
 *    from mid; read as int16.)
 *  - MSP_SET_SERVO_OVERRIDE (193): `u8 index, u16 value`. The servo's output is
 *    `mid + scale × value/1000`, so an override of 0 HOLDS IT EXACTLY AT ITS
 *    CENTRE — which is what levelling an arm needs. `SERVO_OVERRIDE_OFF` (2001)
 *    lets it follow the mixer again. Honoured only while DISARMED
 *    (`servoUpdate`: `if (!ARMING_FLAG(ARMED) && hasServoOverride(i))`), and
 *    RAM-only: a reboot clears it.
 *  - MSP_SET_SERVO_CENTER (213): `u8 index, u16 mid` — sets the centre and
 *    NOTHING else, and the next `servoUpdate` uses it, so the arm moves
 *    immediately. The firmware then constrains mid to 50..2500 µs.
 *  - MSP_EEPROM_WRITE (250) persists it.
 *
 * Using the dedicated set-centre command rather than rewriting a servo's whole
 * configuration means no other servo setting can be touched by a mistake here.
 */

export const MSP_SERVO = {
  SERVO_CONFIGURATIONS: 120,
  SET_SERVO_OVERRIDE: 193,
  SET_SERVO_CENTER: 213,
  EEPROM_WRITE: 250,
} as const;

/** `SERVO_OVERRIDE_MAX + 1`: the servo follows the mixer again. */
export const SERVO_OVERRIDE_OFF = 2001;
/** The firmware clamps a PWM servo's centre to this range (`rx/rx.h`). */
export const SERVO_CENTER_MIN = 50;
export const SERVO_CENTER_MAX = 2500;

export interface ServoConfig {
  /** Centre, µs. */
  readonly mid: number;
  readonly min: number;
  readonly max: number;
  readonly flags: number;
}

export class ServoConfigError extends Error {
  constructor(detail: string) {
    super(`servo: ${detail}`);
    this.name = 'ServoConfigError';
  }
}

export function parseServoConfigurations(payload: Uint8Array): ServoConfig[] {
  if (payload.length < 1) throw new ServoConfigError('empty MSP_SERVO_CONFIGURATIONS');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint8(0);
  if (payload.length < 1 + count * 16) {
    throw new ServoConfigError(`${count} servos announced, ${payload.length} bytes received`);
  }
  return Array.from({ length: count }, (_, index) => {
    const at = 1 + index * 16;
    return {
      mid: view.getUint16(at, true),
      min: view.getInt16(at + 2, true),
      max: view.getInt16(at + 4, true),
      flags: view.getUint16(at + 14, true),
    };
  });
}

export function encodeServoOverride(index: number, value: number): Uint8Array {
  const out = new Uint8Array(3);
  const view = new DataView(out.buffer);
  view.setUint8(0, index);
  view.setInt16(1, value, true);
  return out;
}

export function encodeServoCenter(index: number, mid: number): Uint8Array {
  if (!Number.isInteger(mid) || mid < SERVO_CENTER_MIN || mid > SERVO_CENTER_MAX) {
    throw new ServoConfigError(`a centre of ${mid} µs is outside ${SERVO_CENTER_MIN}..${SERVO_CENTER_MAX}`);
  }
  const out = new Uint8Array(3);
  const view = new DataView(out.buffer);
  view.setUint8(0, index);
  view.setUint16(1, mid, true);
  return out;
}
