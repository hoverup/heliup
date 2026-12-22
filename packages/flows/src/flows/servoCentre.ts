// SPDX-License-Identifier: GPL-3.0-only

/**
 * Setting servo centres: hold every servo at its centre, move one servo's
 * centre until its arm sits at 90°, save — with the holds ALWAYS released and
 * unsaved centres ALWAYS put back.
 *
 * On a stock Goosky S2 this is the whole of swash levelling: the factory swash
 * trims are zero, so the swash is level when each servo arm is at 90° and the
 * links are equal. Trims are a fine correction after that and not needed here.
 *
 * Platform-free like every flow: `heliup swash` drives it with keys. The rules
 * it holds are physical — a hold left in place pins the servos, and a centre
 * changed but not saved is level until the next reboot — so the host supplies
 * keys and words and nothing else. Holds are RAM-only and the firmware ignores
 * them while armed (`flight/servos.c`).
 */

import {
  MSP_SERVO,
  SERVO_CENTER_MAX,
  SERVO_CENTER_MIN,
  SERVO_OVERRIDE_OFF,
  encodeServoCenter,
  encodeServoOverride,
  parseServoConfigurations,
  type MspClient,
} from '@heliup/core';

/**
 * How far one session may move a centre from where it started, in µs. A real
 * correction is a few tens of µs; more than this means an arm on the wrong
 * spline tooth or a link out of length, and walking a servo further only
 * drives it toward its mechanical stop.
 */
export const SERVO_CENTRE_WINDOW_US = 200;

export interface ServoCentreState {
  readonly mids: readonly number[];
  readonly savedMids: readonly number[];
}

export class ServoCentreSession {
  private mids: number[];
  private saved: number[];
  private readonly start: readonly number[];
  private released = false;

  private constructor(
    private readonly client: MspClient,
    mids: readonly number[],
    private readonly log: (message: string) => void,
  ) {
    this.mids = [...mids];
    this.saved = [...mids];
    this.start = [...mids];
  }

  /** Read every servo's centre and hold each one there. */
  static async begin(
    client: MspClient,
    log: (message: string) => void = () => undefined,
  ): Promise<ServoCentreSession> {
    const servos = parseServoConfigurations(await client.request(MSP_SERVO.SERVO_CONFIGURATIONS));
    if (servos.length === 0) throw new Error('the flight controller reports no servos');
    const session = new ServoCentreSession(
      client,
      servos.map((servo) => servo.mid),
      log,
    );
    try {
      for (let index = 0; index < servos.length; index++) {
        // Override 0 → output = mid: the servo sits exactly at its centre.
        await client.request(MSP_SERVO.SET_SERVO_OVERRIDE, encodeServoOverride(index, 0));
      }
    } catch (error) {
      await session.release();
      throw error;
    }
    return session;
  }

  get state(): ServoCentreState {
    return { mids: [...this.mids], savedMids: [...this.saved] };
  }

  get count(): number {
    return this.mids.length;
  }

  /** Move one servo's centre by `delta` µs. Applied immediately, NOT saved. */
  async nudge(index: number, delta: number): Promise<number> {
    if (this.released) throw new Error('the servo session has been released');
    if (!Number.isInteger(index) || index < 0 || index >= this.mids.length) {
      throw new Error(`there is no servo ${index + 1}`);
    }
    const origin = this.start[index]!;
    const wanted = Math.max(
      Math.max(SERVO_CENTER_MIN, origin - SERVO_CENTRE_WINDOW_US),
      Math.min(Math.min(SERVO_CENTER_MAX, origin + SERVO_CENTRE_WINDOW_US), this.mids[index]! + delta),
    );
    if (wanted === this.mids[index]) return wanted;
    await this.client.request(MSP_SERVO.SET_SERVO_CENTER, encodeServoCenter(index, wanted));
    this.mids[index] = wanted;
    return wanted;
  }

  /** Persist (MSP_EEPROM_WRITE), then READ BACK — believed only if the FC serves the new centres. */
  async save(): Promise<readonly number[]> {
    if (this.released) throw new Error('the servo session has been released');
    await this.client.request(MSP_SERVO.EEPROM_WRITE);
    const after = parseServoConfigurations(
      await this.client.request(MSP_SERVO.SERVO_CONFIGURATIONS),
    ).map((servo) => servo.mid);
    if (after.length !== this.mids.length || after.some((mid, index) => mid !== this.mids[index])) {
      throw new Error(
        `the save did not hold: the FC reports centres ${after.join(', ')} after writing ` +
          this.mids.join(', '),
      );
    }
    this.saved = [...after];
    this.log(`saved servo centres ${after.join(', ')} µs`);
    return after;
  }

  /**
   * Let go: every hold back to OFF, and any centre changed since the last save
   * put back. Idempotent and never throws — each step is tried even if an
   * earlier one failed, because the caller is usually already on an error path.
   */
  async release(): Promise<{ readonly clean: boolean }> {
    if (this.released) return { clean: true };
    this.released = true;
    let clean = true;
    for (let index = 0; index < this.mids.length; index++) {
      if (this.mids[index] !== this.saved[index]) {
        try {
          await this.client.request(
            MSP_SERVO.SET_SERVO_CENTER,
            encodeServoCenter(index, this.saved[index]!),
          );
          this.log(`servo ${index + 1}: unsaved centre discarded, back to ${this.saved[index]} µs`);
        } catch (error) {
          clean = false;
          this.log(`could not put servo ${index + 1}'s centre back: ${String(error)}`);
        }
      }
      try {
        await this.client.request(
          MSP_SERVO.SET_SERVO_OVERRIDE,
          encodeServoOverride(index, SERVO_OVERRIDE_OFF),
        );
      } catch (error) {
        clean = false;
        this.log(`could not release servo ${index + 1}: ${String(error)}`);
      }
    }
    if (!clean) this.log('power-cycle the flight controller: holds and unsaved centres live only in RAM');
    return { clean };
  }
}
