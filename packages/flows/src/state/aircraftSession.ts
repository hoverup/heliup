// SPDX-License-Identifier: GPL-3.0-only

/**
 * Everything true of the aircraft on the other end of the cable RIGHT NOW,
 * held as one object that is replaced whole when the aircraft changes.
 *
 * `LinkSession` did this for the transport, because a pile of module-level
 * booleans let the status bar claim "connected" while MSP was gone. The same
 * pile regrew around the readings, and it produced the same class of bug — a
 * worse one, because it bypassed a safety gate:
 *
 *   `preFlashBattery` was set by an ESC scan and never cleared. `recallReadings`
 *   restores remembered ESC readings on detect, which is what enables the
 *   "Update firmware" button. So scan aircraft A, connect aircraft B, and B's
 *   ESC write was gated by A's pack — a healthy reading standing in for a
 *   helicopter nobody had measured.
 *
 * Replacing the object on every detect makes that impossible to write, rather
 * than a rule somebody has to remember.
 *
 * The other distinction this exists to enforce: some facts SURVIVE a session
 * and some must not. A firmware version read four days ago is evidence, and
 * the tree says so. A pack voltage read four days ago is not a pack — it is a
 * number about a battery that may not even be connected. Remembered facts can
 * be restored from storage; live facts can only be measured, and this type
 * keeps them apart.
 *
 * ## Why a live reading survives a re-detect of the SAME aircraft
 *
 * "Nothing carries over" was too strong, and it made the battery gate
 * UNPASSABLE. The ESC scan samples the pack at the last instant MSP answers,
 * stores it here — and then, three lines later, re-detects to prove the FC took
 * the link back. That re-detect began a new session, so the reading was gone
 * before anything could use it. On a real S2 Ultra every ESC write was refused
 * with "no battery reading was taken before passthrough" ten seconds after a
 * scan that took one (bench, 2026-08-05). The gate was not protecting anyone;
 * it was unreachable.
 *
 * **THE GATE NO LONGER READS FROM HERE AT ALL**, which is the real fix: an ESC
 * write takes its own reading as it enters passthrough
 * (`enterPassthroughSamplingPack`), so no lifetime rule about this class can
 * make a write refuse. What survives below is a DISPLAY concern — whether the
 * pack card may show a number as current — and the conditions stay because a
 * stale or borrowed reading is just as misleading on screen as it was in a
 * gate.
 *
 * So live readings carry forward, under two conditions that between them keep
 * the original bug unwritable:
 *
 *   1. **Same aircraft.** Carried only when the new detection's aircraft id
 *      matches — and that id is the lowercased STM32 96-bit UID, so it is the
 *      board itself, not a name or a guess. Aircraft A's pack still cannot
 *      reach aircraft B.
 *   2. **Recent.** A pack reading decays. The FC stays powered by USB after the
 *      pack is pulled, so no re-detect need fire to make the reading a lie;
 *      only age catches that. Past {@link LIVE_BATTERY_MAX_AGE_MS} it stops
 *      counting as a measurement — see {@link AircraftSession.batteryIfFresh},
 *      which is what a caller showing it as CURRENT must ask, never
 *      `live.battery` directly.
 */

import type { Aircraft, AnalogState, BatteryState, FcDiagnostics } from '@heliup/core';
import type { DetectResult } from '../detect.js';
import type { EscReading, RxReading } from '@heliup/core';

/** Facts that keep their meaning across sessions, and may be restored. */
export interface RememberedReadings {
  readonly escs?: readonly EscReading[];
  readonly rx?: RxReading;
  /**
   * Everything the FC will say about how it senses the aircraft, read whole and
   * filtered at the point of display.
   *
   * STANDING FACTS, not a live sample — how the pack is measured, which meters
   * exist — which is what keeps them apart from the telemetry the app shell polls.
   * Confusing the two is how a reading taken days ago comes to gate a write
   * happening now.
   */
  readonly diagnostics?: FcDiagnostics;
  /** When they were taken, and whether anything re-read them this session. */
  readonly capturedAt?: string;
  readonly live: boolean;
}

/**
 * Facts that mean nothing once the moment passes.
 *
 * `battery` is the one that bit: it is sampled at the last instant MSP answers
 * before passthrough, and it is only ever about the aircraft it was read from.
 * It gates NOTHING — an ESC write takes its own reading at the moment it needs
 * one — but it is still live rather than remembered, because a voltage shown
 * on screen makes the same claim about a connected pack whether or not
 * anything acts on it.
 */
export interface LiveReadings {
  readonly battery?: BatteryState;
  /** Epoch ms the pack was sampled. Always set whenever `battery` is. */
  readonly batteryAt?: number;
  readonly escCount?: number;
}

/**
 * How long a pack reading stands for the pack.
 *
 * Long enough for the real bench sequence — scan the ESCs, read the plan,
 * pick a file, confirm two dialogs — and short enough that a pack pulled in
 * the meantime does not go unnoticed. The FC keeps running on USB power with
 * the pack out, so nothing else in heliup can detect that; only age can.
 */
export const LIVE_BATTERY_MAX_AGE_MS = 5 * 60_000;

/**
 * FACTS THAT ONLY EVER REACH A SCREEN.
 *
 * These were three module-level variables in the app shell — a `telemetry`
 * object and two timestamps — and one of them was flatly wrong: `telemetry` was
 * never cleared on detect, so a pack voltage read off helicopter A stayed on
 * the pack card while helicopter B was on the cable. Held here they inherit the
 * one rule that makes that unwritable: a session belongs to one board, and only
 * a session for THE SAME board carries anything forward.
 *
 * **NOTHING HERE GATES A WRITE, and nothing may be made to.** The ESC write
 * gate reads the pack on the wire, in `enterPassthroughSamplingPack`, at the
 * instant it enters passthrough — the last moment MSP answers. Routing a
 * refusal back through a remembered number is exactly the cache that was wrong
 * on real hardware twice.
 */
export interface PackDisplay {
  /** What the FC said when it was last asked directly. For the pack card. */
  readonly telemetry?: {
    readonly battery?: BatteryState;
    readonly analog?: AnalogState;
  };
  /** ISO timestamp of that ask — when the FC was last ASKED, read-only and cheap. */
  readonly sampledAt?: string;
  /**
   * When the operator last told heliup a pack was charged that heliup could
   * not measure. Never a measurement, and never shown as one.
   *
   * ## IT IS A RECORD, NOT A PERMISSION, and that is why it needs no expiry
   *
   * The reasoning here used to be "an attestation is a statement rather than a
   * reading, and heliup has no way to know when it stopped being true". That is
   * an argument FOR expiry, not against one: it is the same thing that is true
   * of a measurement, which is exactly why {@link LIVE_BATTERY_MAX_AGE_MS}
   * exists — and a statement nobody checked ages worse than a number somebody
   * read, not better. Left standing, that sentence invites a future change to
   * treat this as standing consent because it "cannot go stale".
   *
   * The real reason is structural: NOTHING READS THIS AS CONSENT. Every write
   * that cannot measure the pack calls `confirmUnmeasuredPack` and puts the
   * dialog up again, so authorisation is always freshly given for the operation
   * it authorises, and this field only ever renders one row on the pack card —
   * which already names its own age and disclaims the measurement.
   *
   * So there is nothing to expire, and a `spendAttestation()` hook every write
   * path had to remember to call would be the discipline-not-enforcement
   * pattern this codebase keeps paying for. If anything ever starts reading
   * this to SKIP the dialog, that change needs an expiry and this comment is
   * wrong — a test pins the property meanwhile.
   */
  readonly attestedAt?: string;
}

export class AircraftSession {
  private constructor(
    readonly detect: DetectResult,
    private rememberedState: RememberedReadings,
    private liveState: LiveReadings,
    private displayState: PackDisplay,
  ) {}

  /**
   * Begin a session for a freshly detected aircraft.
   *
   * Remembered readings never carry over — they are reloaded from the store,
   * where they belong. Live readings carry over only from a session for THE
   * SAME aircraft, matched on the STM32 UID; pass the outgoing session as
   * `previous` when a re-detect is continuing work on the aircraft that is
   * already on the cable (an ESC scan proving MSP came back, a reconnect after
   * a reboot). Omit it and nothing is carried, which is the safe default and
   * what a first detection wants.
   *
   * A different aircraft's session is accepted and ignored rather than
   * refused: the caller genuinely does not know whether the board that just
   * re-enumerated is the same one, and comparing here is the whole point.
   */
  static begin(detect: DetectResult, previous?: AircraftSession): AircraftSession {
    const same = previous !== undefined && previous.aircraftId === detect.aircraft.id;
    const carried: LiveReadings = same ? previous.liveState : {};
    // The display facts follow the same rule for the same reason: a pack
    // voltage on screen makes a claim about the helicopter on the cable
    // whether or not anything acts on it.
    const shown: PackDisplay = same ? previous.displayState : {};
    return new AircraftSession(detect, { live: false }, carried, shown);
  }

  get aircraftId(): string {
    return this.detect.aircraft.id;
  }

  /**
   * The same session, with an updated record for the SAME aircraft.
   *
   * heliup held the detection twice — as `lastDetect` and inside the session —
   * and the two could disagree: renaming rebuilt `lastDetect` around the
   * updated `Aircraft` and never touched the session, so afterwards
   * `session.detect.aircraft.name` was the old name. One fact, one place.
   *
   * **It REFUSES a different aircraft**, which is what stops it becoming a way
   * to launder a pack reading onto another board. `begin` may quietly ignore a
   * mismatched `previous` because its caller genuinely does not know whether
   * the board that re-enumerated is the same one; a caller here is holding a
   * record it believes belongs to this session, and if it does not, that is a
   * mistake worth hearing about rather than a state worth constructing.
   */
  withAircraft(aircraft: Aircraft): AircraftSession {
    if (aircraft.id !== this.aircraftId) {
      throw new Error(
        `aircraft ${aircraft.id} is not the aircraft this session is for (${this.aircraftId})`,
      );
    }
    return new AircraftSession(
      { ...this.detect, aircraft },
      this.rememberedState,
      this.liveState,
      this.displayState,
    );
  }

  get remembered(): RememberedReadings {
    return this.rememberedState;
  }

  get live(): LiveReadings {
    return this.liveState;
  }

  /** What the pack card shows. Display only — see {@link PackDisplay}. */
  get display(): PackDisplay {
    return this.displayState;
  }

  /**
   * Record what the FC said when it was asked directly, and when it was asked.
   *
   * Merged rather than replaced: the ESC scan contributes a battery reading
   * alone, at the last instant MSP answers, and it must not blank the analog
   * figures a full telemetry poll already put on the card.
   */
  observeTelemetry(
    telemetry: { battery?: BatteryState; analog?: AnalogState },
    at = new Date().toISOString(),
  ): void {
    this.displayState = {
      ...this.displayState,
      telemetry: { ...this.displayState.telemetry, ...telemetry },
      sampledAt: at,
    };
  }

  /**
   * The operator vouching for a pack heliup cannot read.
   *
   * Scoped to this aircraft by construction, which is the whole reason it moved
   * here: an attestation belongs to the helicopter it was made about, and one
   * standing in for another is the exact bug this class exists to make
   * unwritable.
   */
  attestPack(at = new Date().toISOString()): void {
    this.displayState = { ...this.displayState, attestedAt: at };
  }

  /** True once this session has actually read the hardware. */
  get isLive(): boolean {
    return this.rememberedState.live;
  }

  /**
   * Restore what heliup last saw on this aircraft. Marked NOT live, so
   * everything it brings back renders as remembered.
   *
   * Takes only remembered facts by construction — there is no parameter here
   * through which a stale pack reading could arrive.
   */
  recall(readings: Omit<RememberedReadings, 'live'>): void {
    // A measurement always beats a memory, so a session that has already read
    // the hardware ignores the cache entirely rather than merging into it.
    if (this.rememberedState.live) return;
    this.rememberedState = { ...readings, live: false };
  }

  /** Record a fresh reading, which makes the session live. */
  observe(readings: Partial<Omit<RememberedReadings, 'live' | 'capturedAt'>>, at: string): void {
    this.rememberedState = {
      ...this.rememberedState,
      ...readings,
      capturedAt: at,
      live: true,
    };
  }

  /**
   * The pack, sampled at the last moment MSP answers before passthrough.
   *
   * Scoped to this aircraft and reachable from no other, which is the fix for
   * the gate bypass described at the top of this file.
   */
  observeBattery(battery: BatteryState | undefined, escCount?: number, at = Date.now()): void {
    this.liveState = {
      ...this.liveState,
      ...(battery !== undefined ? { battery, batteryAt: at } : {}),
      ...(escCount !== undefined ? { escCount } : {}),
    };
  }

  /**
   * The pack reading, if it is still recent enough to stand for the pack.
   *
   * **This is a DISPLAY question now, and no ESC write is gated on it.** The
   * raw field says a reading was once taken; this says one was taken recently
   * enough to mean anything now, which is what decides whether the pack card
   * shows a voltage or says the reading has aged out.
   *
   * It used to be the gate, and that was the whole mistake: the gate is
   * answered on the wire, by `enterPassthroughSamplingPack` (`app/src/esc.ts`),
   * at the instant it enters passthrough. Nothing here can go stale between
   * that reading and the write because there is no interval between them.
   * Never route a write's refusal back through this method.
   */
  batteryIfFresh(now = Date.now()): BatteryState | undefined {
    const { battery, batteryAt } = this.liveState;
    if (battery === undefined || batteryAt === undefined) return undefined;
    return now - batteryAt <= LIVE_BATTERY_MAX_AGE_MS ? battery : undefined;
  }

  /** How old the pack reading is, for a message that explains a refusal. */
  batteryAgeMs(now = Date.now()): number | undefined {
    const at = this.liveState.batteryAt;
    return at === undefined ? undefined : now - at;
  }
}
