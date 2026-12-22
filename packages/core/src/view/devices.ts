// SPDX-License-Identifier: GPL-3.0-only

/**
 * The aircraft as a tree of devices, built once from whatever heliup has
 * detected so far and rendered without further thought.
 *
 * The old UI had a section per capability — a matrix, an ESC block, a
 * receiver block — which meant the same aircraft appeared four times and no
 * screen ever said what the machine as a whole was running. A tree says it
 * once, in the shape of the hardware.
 *
 * Pure: no DOM, no transport. Everything here is derived from detection
 * results, so it can be tested against the real readings from the bench.
 */

import type { ComponentId } from '../devices.js';
import type { DeviceIntent, DeviceIntents, DevicePin } from '../registry/types.js';
import { appliedIntentOf, intentFor } from '../registry/types.js';
import type { FcDiagnostics } from '../msp/diagnostics.js';
import { explainPackSensing } from '../msp/diagnostics.js';
import { tryParseVersion } from '../version/version.js';
import { versionDirection } from '../plan/direction.js';
import { DEVICE_SUMMARY_MAX } from './fault.js';
import type { Am32Info, CrsfDeviceInfo } from './readings.js';
import {
  FINGERPRINT_EVIDENCE_TEXT,
  FINGERPRINT_SUBJECT_LABEL,
  escApplicationFingerprint,
  type Fingerprint,
} from '../fingerprint/index.js';

/**
 * Every kind of node the one tree renderer draws. The radio's devices are in
 * here because a radio gets the SAME tree as an aircraft: two renderers for
 * two kinds of hardware is how two surfaces come to describe the same thing
 * differently, which is the bug class this UI keeps producing.
 */
export type DeviceKind =
  | 'aircraft'
  | 'fc'
  | 'esc'
  | 'rx'
  | 'radio-root'
  | 'radio'
  | 'radio-sd'
  | 'elrs-tx';

/**
 * How a device compares with the target baseline.
 *
 * `unknown` used to carry four unrelated facts at once — nobody looked, the
 * manifest has nothing to say, the device answered with a version heliup
 * cannot parse, and the baseline expects a component nothing ever detected — and it
 * rendered as "not scanned" for all four. An operator cannot act on a word
 * that means four things, and three of those readings were lies. Each fact now
 * has its own name:
 *
 * - `ok`              read, judged, current.
 * - `update`          read, judged, behind the baseline.
 * - `downgrade`       read, judged, AHEAD of the baseline and outside what it
 *                     tolerates — so the baseline would move this device
 *                     BACKWARDS. A first-class verdict rather than a shade of
 *                     `update`, because the two ask opposite things of the
 *                     operator: one is routine maintenance, the other is
 *                     "either this pin is wrong or you meant to revert". They
 *                     shared a word until 2026-08-07, and on the bench aircraft
 *                     that word put `4.6.0 → 4.5.1` behind an amber dot and a
 *                     `Stage 4.5.1` control indistinguishable from an upgrade.
 *                     NOT a refusal: pinning an older baseline and moving a
 *                     helicopter onto it is exactly what a baseline is for, and
 *                     the rollback path depends on writing older versions.
 * - `unscanned`       heliup has not looked at this yet. Absence of evidence,
 *                     not evidence of a fault.
 * - `no-target`       the baseline has no spec for this component: a gap in
 *                     heliup's own manifest, NOT a property of the aircraft.
 *                     The fix is a heliup update, never a flash.
 * - `missing`         the baseline expects this component and nothing detected it
 *                     (`ComponentEvaluation` 'not-detected').
 * - `unreadable`      heliup asked and the device did not answer. The only
 *                     state here that is a fault rather than a silence.
 * - `unknown-version` heliup holds a reading it cannot judge — no version at
 *                     all, or one `tryParseVersion` refuses. Deliberately NOT
 *                     `update`: `satisfies` returns false for anything it
 *                     cannot parse, so calling it stale invites a flash off a
 *                     reading heliup never understood.
 */
export type DeviceStatus =
  | 'ok'
  | 'update'
  | 'downgrade'
  | 'unscanned'
  | 'no-target'
  | 'missing'
  | 'unreadable'
  | 'unknown-version';

/**
 * What each status says to the operator, in words that are true of that state
 * and no other. `unknown` used to render as "not scanned" whatever it actually
 * meant, so a component the manifest has no spec for, a device that answered
 * with a version heliup could not parse, and a bus nobody had touched all made
 * the same claim — and it was only true of the third.
 *
 * Lives here rather than in `ui/render.ts` because there are now TWO surfaces
 * that colour a device — the card and the rail row beside it — and this
 * codebase's recurring bug is two surfaces describing one helicopter
 * differently. One table, read twice.
 */
export const STATUS_TEXT: Record<DeviceStatus, string> = {
  ok: 'current',
  update: 'update available',
  // NOT "update available". The device is AHEAD of the baseline it is pinned
  // to, so what heliup would install is older than what is fitted — and an
  // operator who reads "update" and stages it gets a full-chip erase that moves
  // the aircraft backwards. The word has to say which way.
  downgrade: 'newer than this baseline — it would go back',
  unscanned: 'not scanned yet',
  'no-target': 'no target version',
  missing: 'expected but not detected',
  unreadable: 'did not answer',
  'unknown-version': 'version not understood',
};

/** The colours `style.css` actually defines: `.dot-*` and `.note-*`. */
export type DotSeverity = 'ok' | 'update' | 'unknown' | 'error';

/**
 * There are more states than colours, so each state maps to a severity and the
 * exact state is carried by the tooltip. Minting a colour per state would be
 * four greys nobody can tell apart at 8px.
 *
 * The load-bearing row is `unknown-version` → `unknown`: a reading heliup
 * cannot parse must never borrow the amber of "update available", because a
 * dot that reads "out of date" invites a flash off a version nobody
 * understood. `no-target` is grey for the mirror-image reason — a gap in
 * heliup's manifest is not a fault of the aircraft, and a healthy heli must
 * not be coloured faulty by it.
 */
export const STATUS_SEVERITY: Record<DeviceStatus, DotSeverity> = {
  ok: 'ok',
  update: 'update',
  // AMBER, LIKE AN UPDATE, AND THE DIRECTION IS CARRIED ELSEWHERE.
  //
  // Two things were considered and rejected. Red would be a claim that
  // something is WRONG with the aircraft, and nothing is: a device ahead of its
  // baseline is a healthy device beside a pin that is behind it. Green would say
  // there is nothing to decide, and there is — either the pin is wrong or a
  // revert was meant. So the dot keeps its monopoly on SEVERITY, says "there is
  // something here", and the DIRECTION is carried by three channels that are not
  // the dot: the arrow glyph on the row (`↓`, never `→`), the word beside it
  // (`older`), and the queue item's own `DOWNGRADE` tag. `STATUS_TEXT` is the
  // dot's tooltip and it names the direction too.
  //
  // This is the same argument that forbids the device icons from having an
  // opinion — one severity channel, and a second one is how two surfaces come to
  // disagree about one helicopter.
  downgrade: 'update',
  unreadable: 'error',
  // Not red: a component the baseline expects and nothing detected is usually one
  // heliup has no way to see, not one that has fallen off the aircraft.
  missing: 'unknown',
  'unknown-version': 'unknown',
  unscanned: 'unknown',
  'no-target': 'unknown',
};

/**
 * How loudly each state speaks for the aircraft as a whole; bigger is louder.
 * `worstStatus` takes the maximum, so this table IS the aircraft's dot.
 *
 * The two ends carry the decisions:
 *
 * - `unreadable` is top because it is the only state that reports a FAULT
 *   rather than an absence of information. A device that was asked and said
 *   nothing might be anything, including broken, and it takes whatever it
 *   would have reported down with it.
 * - `no-target` is bottom because it says nothing about the aircraft at all:
 *   the shipped manifest has no spec for that component. A healthy heli must
 *   never be coloured faulty because heliup's own data has a hole in it — its
 *   severity is the neutral grey, not the amber of `update`. It still outranks
 *   `ok`, because "everything heliup could judge is current" is a smaller
 *   claim than "the aircraft is current", and heliup does not make claims it
 *   has not checked.
 *
 * In between, `update` sits ABOVE the three no-verdict states: it is the one
 * an operator can act on, and burying a real flash recommendation behind a bus
 * nobody has scanned is how it gets missed.
 *
 * Exhaustive by construction — a new `DeviceStatus` will not compile until it
 * is ranked here, so one can never default into "everything's fine".
 */
const STATUS_URGENCY: Record<DeviceStatus, number> = {
  unreadable: 7,
  // ABOVE `update`, deliberately. A routine update is the expected state of a
  // fleet and an operator learns to skim it; a helicopter whose firmware is
  // NEWER than the baseline it is pinned to is the unusual one, and it is the
  // one where staging without reading does harm. The aircraft's own dot is the
  // maximum of its children, so this decides which fact the fleet row reports
  // when a machine has both.
  downgrade: 6,
  update: 5,
  'unknown-version': 4,
  missing: 3,
  unscanned: 2,
  'no-target': 1,
  ok: 0,
};

/** A status plus, when it needs saying, why it is what it is. */
export interface DeviceVerdict {
  readonly status: DeviceStatus;
  readonly statusNote?: string;
}

export interface DeviceDetail {
  readonly label: string;
  readonly value: string;
  /** Renders in a monospace column when true (ids, hashes, versions). */
  readonly mono?: boolean;
  /**
   * True for a value that belongs on the all-fields page and NOT on the device
   * card: the 3.3 V rail, per-meter splits, every AM32 timing and PWM setting.
   *
   * A tier rather than a second list. Both audiences are served from the ONE
   * `details` array, so a field cannot be shown on one surface and forgotten on
   * the other — which is this codebase's recurring bug in its purest form.
   * Nothing is deleted by marking it: the all-fields page shows everything, and
   * the card stops being a dump that nobody can skim.
   *
   * The test is what the value is FOR. Identity and status answer "what is this
   * and is it healthy" — that is the card. Everything else is evidence for when
   * a reading is in doubt, and evidence belongs where it can be compared
   * against raw bytes.
   */
  readonly diagnostic?: boolean;
}

/**
 * One fingerprint as a detail row — WITH ITS CLAIM ATTACHED.
 *
 * The hash never travels alone. Sixty-four hex characters beside a device name
 * read as "this is what is on it", and for three of the four subjects that is
 * not true: an FC's fingerprints are metadata about a build, or text the
 * firmware printed about its own settings, because heliup cannot read
 * flight-controller flash at all. So the value carries the covers sentence and
 * the evidence sentence, which is the whole of rules 1 and 2 in
 * `fingerprint/types.ts`.
 *
 * `diagnostic`, because a fingerprint is EVIDENCE rather than identity: it is
 * for comparing two readings, which is what the all-fields page is for. Nothing
 * about a hash tells an operator what a device is or whether it is well.
 */
/**
 * Is this row one {@link fingerprintDetail} built?
 *
 * A predicate beside the constructor, so a surface that renders fingerprints as
 * IDENTITY MARKS (`view/identity.ts` — the short form, on the row) can drop the
 * prose copy rather than printing one hash twice on one card. Matched on the
 * label table both sides share, so adding a subject cannot leave a duplicate
 * behind.
 */
const FINGERPRINT_LABELS = new Set<string>(Object.values(FINGERPRINT_SUBJECT_LABEL));

export function isFingerprintDetail(detail: DeviceDetail): boolean {
  return FINGERPRINT_LABELS.has(detail.label);
}

export function fingerprintDetail(fingerprint: Fingerprint): DeviceDetail {
  return {
    label: FINGERPRINT_SUBJECT_LABEL[fingerprint.subject],
    value:
      `${fingerprint.hex}\ncovers ${fingerprint.covers} — ` +
      `${FINGERPRINT_EVIDENCE_TEXT[fingerprint.evidence]}`,
    mono: true,
    diagnostic: true,
  };
}

export interface DeviceNode {
  readonly id: string;
  readonly kind: DeviceKind;
  readonly name: string;
  /** One-line summary shown next to the name. */
  readonly summary: string;
  readonly status: DeviceStatus;
  /** Why the status is what it is, when it needs saying. */
  readonly statusNote?: string;
  readonly details: readonly DeviceDetail[];
  readonly children: readonly DeviceNode[];
  /**
   * The project whose version line this device runs on.
   *
   * Carried so a caller can ask the target baseline what it INTENDS to install here
   * (`ResolvedBaseline.installTarget`) without a second table mapping node kinds to
   * components. Absent on the aircraft/radio containers, which run nothing.
   */
  readonly component?: ComponentId;
  /**
   * The version heliup actually READ off this device, verbatim.
   *
   * Deliberately separate from `summary`, which is prose (`GOOSKY_3S_F421
   * 2.20`). A caller that needs the version to compare it with an intent must
   * not have to parse heliup's own sentence back apart — that is a second
   * implementation of "what is running", free to drift from the first.
   * Absent means heliup holds no reading, which is not the same as `''`.
   */
  readonly version?: string;
  /**
   * THE INTENT THIS NODE WAS JUDGED AGAINST — the applied one
   * ({@link appliedIntentOf}), set here, in the one function that judges.
   *
   * This is what SUPERSEDED `targetBaselineId` and the one-row-one-baseline
   * throw in `buildRail`. That guard existed because the verdict and the
   * intended column came from two independently-passed baselines that nothing
   * joined; both now read this ONE field, written once beside the `status` it
   * produced, so a row whose dot and whose intended column answer to different
   * targets is not a pairing anything can assemble — the guarantee the throw
   * carried is re-established structurally, at the intent level.
   */
  readonly intent?: DeviceIntent;
  /**
   * THE SOURCE REVISION, WHICH IS THE ONE FIELD A VERSION CANNOT FAKE.
   *
   * `MSP_BUILD_INFO`'s `gitRevision`. A local build reports whatever its source
   * tree says, so a fork of 4.6.0 announces itself as `4.6.0` and is
   * indistinguishable from the release BY VERSION — and distinguishable by this.
   * It is already inside the `Build` detail as prose; carried separately so a
   * surface that wants the identity does not have to parse heliup's own
   * sentence back apart, which is a second implementation of "what is running".
   *
   * Flight controllers only. Nothing else heliup reads reports one.
   */
  readonly revision?: string;
  /**
   * WHAT IS ACTUALLY ON THIS DEVICE, as hashes rather than as a version string.
   *
   * `version` is what the device SAYS it runs, and it is the one field that can
   * lie — a local build reports whatever its source tree says, so a fork of
   * 4.6.0 is indistinguishable from the release by version alone. These are the
   * facts a version cannot fake. An absent or empty list means heliup has
   * fingerprinted nothing here, which is the ordinary state for a device nobody
   * has scanned.
   *
   * The same fingerprints are ALSO in `details`, through
   * {@link fingerprintDetail}, so a surface reading one cannot describe this
   * device differently from a surface reading the other. This array exists
   * because a caller that wants to COMPARE two readings needs the values rather
   * than heliup's sentence about them.
   */
  readonly fingerprints?: readonly Fingerprint[];
  /**
   * THE OPERATOR'S PIN ON THIS DEVICE, as recorded — matching or not.
   *
   * Carried on the node rather than looked up again by every surface, so the
   * JOIN between "what the operator decided" and "what this device reads now"
   * happens exactly once, here, where both are in hand. A second join is how a
   * row comes to draw a pin the planner is ignoring.
   *
   * Present with a version that DISAGREES with {@link version} is a real and
   * important state, not a bug: the device may have been flashed by another
   * tool or replaced, and an AM32 ESC has no serial number to tell those apart.
   * The pin then does not apply — `judge` was not given it, the planner ignores
   * it — and the row says so with both numbers.
   */
  readonly pin?: DevicePin;
}

/**
 * The pin to JUDGE and PLAN with — which is only ever one that still matches.
 *
 * The one place the "does this pin still apply" question is answered, so the
 * verdict, the plan and the row cannot disagree about it. A pin whose version
 * has moved on is deliberately NOT returned: heliup cannot tell a re-flash from
 * a swapped ESC, and honouring a decision over hardware that may be new is
 * inventing consent.
 */
export function appliedPin(pin: DevicePin | undefined, version: string | undefined): DevicePin | undefined {
  return pin !== undefined && version !== undefined && pin.version === version ? pin : undefined;
}

/*
 * `STATUS_FROM_EVALUATION`, `statusOf` AND `recommendationFor` WERE HERE AND
 * ARE GONE, because they were the second implementation of `judge`.
 *
 * They mapped `evaluateBaseline`'s per-component verdict onto a `DeviceStatus`,
 * and that verdict is `satisfies(compatible)` and nothing else — so a flight
 * controller BEHIND `recommended` but inside `compatible` came back `ok` (the
 * bug `compatible` IS NOT `current` was fixed for in `judge` and never here),
 * and a flight controller AHEAD of the baseline came back `mismatch`, which
 * rendered as "update available" over a step that would erase it backwards.
 * The FC was the only device on the aircraft still going through this path; the
 * ESC and the receiver have used `judge` since it was extracted for the radio.
 *
 * One function answers "how does this device compare with its baseline" now.
 * Everything this pair could say, `judge` says — a missing spec is `no-target`
 * either way, and `missing` cannot arise for a node built from a reading heliup
 * is holding.
 */

/** The one sentence an update verdict carries; `restatesIntendedColumn` matches it. */
export function intendedText(version: string): string {
  return `intended version is ${version}`;
}

/**
 * WHAT A FAILED SCAN IS ALLOWED TO PUT ON A DEVICE — the enforcement point for
 * `view/fault.ts`, in the one function that builds every node.
 *
 * A verdict's own note wins: "may not be an ExpressLRS device" says more than
 * an ack code. Otherwise the scan's fault becomes the note, and only if it is
 * short enough to be one — a fault heliup cannot say in {@link
 * DEVICE_SUMMARY_MAX} characters is DROPPED here rather than truncated, because
 * an ellipsis mid-word is the defect this exists to remove, and the full text is
 * in the activity log where the scan wrote it.
 *
 * Returns a spreadable fragment rather than a string so the common case — no
 * verdict note, no fault — adds no key at all, which is what the exactOptional
 * shape of `DeviceNode` wants.
 */
function faultNote(
  verdictNote: string | undefined,
  fault: string | undefined,
): { statusNote: string } | undefined {
  // THE LENGTH GUARD IS THE FAULT'S ALONE. A verdict note is heliup's own
  // sentence, written to be read on a row, and clipping it here would silently
  // delete a finding — an early draft did exactly that to *"serial number is
  // not \"ELRS\" — may not be an ExpressLRS device"*, which is sixty-one
  // characters and the most important thing heliup can say about a receiver.
  // A FAULT is somebody else's text arriving from a device, and that is what
  // this file exists to keep off a row.
  if (verdictNote !== undefined) return { statusNote: verdictNote };
  if (fault === undefined || fault.length > DEVICE_SUMMARY_MAX) return undefined;
  return { statusNote: fault };
}

/**
 * The fault as a FIELD, so it reaches the selected device's detail and the
 * all-fields page even when it was too long to be a note.
 *
 * `diagnostic` deliberately: an ack code is what an operator checks when a scan
 * goes wrong, and that is the everything-page's job. The row already says `did
 * not answer` behind a red dot, which is the part that has to be legible at
 * arm's length.
 */
function faultDetails(fault: string | undefined): readonly DeviceDetail[] {
  return fault === undefined ? [] : [{ label: 'Last scan', value: fault, diagnostic: true }];
}

/**
 * Judge ONE device from (reading, intent) — the whole verdict, and the only
 * implementation of it.
 *
 * The intent is the APPLIED one ({@link appliedIntentOf}): a pinned intent
 * whose version has moved on was filtered out before this is called, so the
 * verdict, the plan and the row cannot disagree about whether a pin applies.
 * A heli carries more than one ESC and each node is judged from its own
 * reading against its own intent — the tail cannot hide behind the main.
 *
 * **A PINNED DEVICE READS `ok`, AND IT IS THE FIRST THING ASKED.** A pin moves
 * that device's source of truth from upstream to the device itself
 * ({@link DevicePin}), and `CLAUDE.md`'s corollary is that something whose
 * source of truth is the device can never be out of date: there is nothing
 * upstream for it to be behind. The pin outranks every comparison below —
 * INCLUDING `downgrade`, which is the same question asked from the other side
 * (*is this version the operator's choice or heliup's?*) and now has an
 * answer. The pin applies only while the device still READS the pinned
 * version; a pin that does not apply arrives here already reduced to the
 * desire it displaced, and the row says so with both numbers.
 *
 * **NO INTENT MEANS NO VERDICT.** `no-target` used to mean "the baseline has
 * no spec for this component"; it now means the strictly wider "nobody has
 * said what this device should be" — a template with nothing concrete for the
 * component, or no template applied at all. Either way there is nothing to
 * judge against and the reading is beside the point.
 *
 * The manifest's `compatible` ranges are NOT consulted here: they are
 * KNOWLEDGE, never a verdict, and surface as plan-time warnings
 * (`outside-compatible-range`). The old compatible-is-not-current rule and the
 * ahead-of-baseline rule both collapse into the one comparison below, because
 * a desired intent IS the install target: behind it is `update`, ahead of it
 * is `downgrade`, on it is `ok`.
 */
export function judge(
  intent: DeviceIntent | undefined,
  version: string | undefined,
): DeviceVerdict {
  if (intent?.kind === 'pinned' && version !== undefined && intent.version === version) {
    return { status: 'ok', statusNote: `pinned to ${version} by you` };
  }
  // No intent is checked first: with nothing to judge against, the reading is
  // beside the point.
  if (intent === undefined) return { status: 'no-target' };
  // A device that answered without saying what it runs leaves heliup with a
  // device and no verdict, which is the same hole as an unparseable version.
  if (version === undefined) {
    return { status: 'unknown-version', statusNote: 'reported no version' };
  }
  if (tryParseVersion(version) === null) {
    // A version heliup cannot parse must never read as `update`: that invites
    // a flash off a reading nobody understood. `tryParseVersion` returns null,
    // NOT undefined — a `=== undefined` guard here would silently never fire.
    return { status: 'unknown-version', statusNote: `cannot compare version "${version}"` };
  }
  if (version === intent.version) return { status: 'ok' };
  // THE ONE COMPARISON. Direction is `plan/direction.ts`'s — the same function
  // the planner's reason, the row's arrow and the queue's tag ask — so a
  // verdict here cannot call something an update while the queue beside it
  // calls it a downgrade.
  switch (versionDirection(version, intent.version)) {
    case 'forward':
      return { status: 'update', statusNote: intendedText(intent.version) };
    case 'backward':
      // Not refused — writing older versions is what rollback and deliberate
      // holds depend on — but NAMED, so a step that erases an aircraft
      // backwards never renders like routine maintenance.
      return {
        status: 'downgrade',
        statusNote: `the intended ${intent.version} is older than what is fitted`,
      };
    case 'unknown':
      // The reading parses (checked above), so this is an intent heliup cannot
      // compare with it — refuse the comparison rather than claim a direction.
      return {
        status: 'unknown-version',
        statusNote: `cannot compare ${version} with the intended ${intent.version}`,
      };
  }
}

export interface EscReading {
  readonly index: number;
  readonly info?: Am32Info;
  readonly error?: string;
  /** Extra rows the caller has decoded (settings, firmware hash). */
  readonly details?: readonly DeviceDetail[];
  /** Set once the application region has been read back and fingerprinted. */
  readonly firmware?: {
    readonly sha256: string;
    readonly bytes: number;
    /** Where the read started, for the fingerprint's `covers`. */
    readonly startAddress?: number;
  };
  /**
   * The settings page at `eepromOffset`, hashed.
   *
   * The bytes are already read — `Am32Info.raw` carries them, and `flashAm32`
   * reads the page before and after every write to report `settingsIntact`.
   * Hashing them is what turns "the settings did not change during that flash"
   * into something checkable against a reading taken on another day, by
   * something other than the flash checking its own work.
   */
  readonly settingsFingerprint?: Fingerprint;
}

export interface RxReading {
  readonly info?: CrsfDeviceInfo;
  readonly version?: string;
  readonly isElrs?: boolean;
  readonly error?: string;
  /**
   * What the scan concluded, in the operator's terms.
   *
   * A receiver that says nothing is the interesting case, not the boring one:
   * an ELRS receiver drops into WiFi mode after a spell with no link and stops
   * speaking CRSF entirely, so a healthy one can look completely dead. That
   * explanation belongs HERE, attached to the outcome that calls for it —
   * not on the page permanently, where it is read before it is relevant and
   * ignored when it matters.
   */
  readonly notes?: readonly string[];
}

export interface DeviceTreeInput {
  readonly aircraftName: string;
  /*
   * `stm32Uid` WAS HERE and is gone: its only use was a detail row on the
   * aircraft node, which was the SECOND rendering of the uid (the header was
   * the first). The uid is the machine's identity and lives in the expert
   * pane — the Identity tab names it, and the all-fields page carries the raw
   * MSP_UID decode — where "what exactly is this board" questions belong.
   */
  readonly fc?: {
    readonly variant: string;
    readonly version: string;
    readonly boardName?: string;
    readonly targetName?: string;
    readonly build?: string;
    /**
     * `MSP_BUILD_INFO`'s revision on its own — see {@link DeviceNode.revision}.
     * Also inside `build`, which is prose; this is the value.
     */
    readonly gitRevision?: string;
    /**
     * Why the detected version and the baseline's version are not comparable, when
     * they are not. Rotorflight has TWO lines — firmware on 4.x, the
     * Configurator generation on 2.x — and showing them side by side without
     * this implies an ordering that does not exist.
     */
    readonly provenanceNote?: string;
    /**
     * The build fingerprint, and the config fingerprint of the most recent
     * snapshot — see `DeviceNode.fingerprints`.
     *
     * Passed in rather than computed here because hashing is asynchronous and
     * this function is not, which is deliberate: `buildDeviceTree` is called on
     * every repaint and a repaint must never await a digest. The caller
     * fingerprints once, where the reading is taken.
     */
    readonly fingerprints?: readonly Fingerprint[];
  };
  readonly escs?: readonly EscReading[];
  readonly rx?: RxReading;
  /**
   * What the FC says about its own sensing. Standing facts about the aircraft
   * rather than a live sample — how the pack is measured, which meters exist,
   * what each currently reads.
   */
  readonly diagnostics?: FcDiagnostics;
  /**
   * When the ESC/RX/diagnostics readings were taken, and whether anything in
   * this session has re-read the hardware.
   *
   * A remembered reading is not the same fact as a fresh one and must never
   * render as one: an ESC version from four days ago is evidence that the ESC
   * WAS on that firmware, not that it is now — it could have been swapped.
   * Absent means everything shown was read live, which is the old behaviour.
   */
  readonly readings?: ReadingProvenance;
  /**
   * The machine's per-device intents, keyed by the one device-id vocabulary.
   * See {@link DeviceIntent}.
   *
   * Judged here rather than by each surface, because the join with the live
   * reading is what decides whether a pinned intent applies at all, and both
   * halves are in hand exactly once: right here. Each node carries the APPLIED
   * intent it was judged against ({@link DeviceNode.intent}).
   */
  readonly intents?: DeviceIntents;
}

/** Where a reading came from in time — see `DeviceTreeInput.readings`. */
export interface ReadingProvenance {
  readonly capturedAt: string;
  readonly live: boolean;
  /** Operator-facing age, e.g. "4 minutes ago". Formatted by the caller. */
  readonly age: string;
}

/**
 * Detail rows for what the FC can and cannot observe.
 *
 * Deliberately shows a meter reading ZERO rather than hiding it. An operator
 * who cannot tell "no meter" from "a meter reading nothing" cannot tell a
 * flat pack from a broken divider — and on 2026-08-04 that distinction was
 * the difference between a refused flash and an understood aircraft.
 */
/**
 * The FC's sensing, as evidence.
 *
 * EVERY ROW HERE IS `diagnostic`. The pack has its own card and its own rail
 * row, so repeating its voltage on the aircraft header was the same fact in a
 * third place; and the meter splits, the 3.3 V rail and the per-motor telemetry
 * are values nobody reads until a number is in doubt — at which point they
 * belong beside the raw bytes on the all-fields page, not above the fold on the
 * machine summary.
 *
 * They are still BUILT here, and still travel with the node. The tier decides
 * who draws them, so nothing is lost and there is still one list.
 */
function sensingDetails(diagnostics: FcDiagnostics | undefined): DeviceDetail[] {
  if (diagnostics === undefined) return [];
  const rows: DeviceDetail[] = [];
  // NO PACK ROWS HERE ANY MORE. The pack's reading and how it is measured are
  // `describePack`'s, and `aircraftRegions` folds that ONE result onto the
  // header — a second derivation here put "Pack measured via" and "Pack ·
  // Measured via" on the same pane, one battery described twice.
  for (const motor of diagnostics.motors) {
    // Every one of these is zero unless a telemetry source is feeding it, so
    // an all-zero motor says "nothing is reporting", not "the motor is stopped".
    const parts = [
      motor.rpm > 0 ? `${motor.rpm} rpm` : undefined,
      motor.volts > 0 ? `${motor.volts.toFixed(2)}V` : undefined,
      motor.amps > 0 ? `${motor.amps.toFixed(1)}A` : undefined,
      motor.celsius > 0 ? `${motor.celsius.toFixed(0)}°C` : undefined,
      motor.errorRatio > 0 ? `${motor.errorRatio}% frames lost` : undefined,
    ].filter((part): part is string => part !== undefined);
    if (parts.length > 0) {
      rows.push({ label: `Motor ${motor.index}`, value: parts.join(' · '), diagnostic: true });
    }
  }
  for (const meter of diagnostics.voltageMeters) {
    rows.push({
      label: `Voltage · ${meter.name}`,
      value: `${meter.volts.toFixed(2)}V`,
      diagnostic: true,
    });
  }
  for (const meter of diagnostics.currentMeters) {
    if (meter.amps === 0 && meter.drawn === 0) continue;
    rows.push({
      label: `Current · ${meter.name}`,
      value: `${meter.amps.toFixed(1)}A · ${meter.drawn}mAh`,
      diagnostic: true,
    });
  }
  return rows;
}

/**
 * Build the tree. Devices heliup has not looked at yet are ABSENT rather than
 * shown as broken — "not scanned" and "did not answer" are different facts,
 * and only the second one is a problem. An aircraft with no children at all is
 * therefore `unscanned`, and a device that was addressed and stayed quiet is
 * `unreadable`; the two never share a word.
 */
export function buildDeviceTree(input: DeviceTreeInput): DeviceNode {
  const children: DeviceNode[] = [];

  if (input.fc !== undefined) {
    const { fc } = input;
    const fcFingerprints = fc.fingerprints ?? [];
    // **THE FLIGHT CONTROLLER IS JUDGED BY `judge`, LIKE EVERYTHING ELSE.**
    //
    // It used to read `statusOf`, which maps `evaluateBaseline`'s verdict —
    // and that verdict is `satisfies(compatible)` alone. So the FC row was the
    // one device on the aircraft that could not tell a downgrade from an
    // update (both arrive as `mismatch`) and could not see the
    // compatible-is-not-current rule at all. It is also the device the bench
    // defect was found on, which is not a coincidence: the second
    // implementation is always the one that is behind.
    //
    // `judge` covers every case `statusOf` did for a node that EXISTS — no
    // intent is `no-target` either way, and `missing` cannot arise for a device
    // heliup is holding a reading from.
    const fcIntent = intentFor(input.intents, 'fc');
    const fcApplied = appliedIntentOf(fcIntent, fc.version);
    const fcPin = fcIntent?.kind === 'pinned' ? fcIntent : undefined;
    const fcVerdict = judge(fcApplied, fc.version);
    children.push({
      id: 'fc',
      kind: 'fc',
      name: 'Flight controller',
      summary: `${fc.variant} ${fc.version}`,
      component: 'rotorflight',
      version: fc.version,
      ...(fcApplied !== undefined ? { intent: fcApplied } : {}),
      ...(fcPin !== undefined ? { pin: fcPin } : {}),
      ...(fc.gitRevision !== undefined ? { revision: fc.gitRevision } : {}),
      status: fcVerdict.status,
      // The provenance note outranks a version recommendation: if the two
      // numbers are not on the same line, "intended version is X" is advice
      // about a comparison that should not be made.
      ...(fc.provenanceNote !== undefined
        ? { statusNote: fc.provenanceNote }
        : fcVerdict.statusNote !== undefined
          ? { statusNote: fcVerdict.statusNote }
          : {}),
      details: [
        // The firmware's own short name (`RTFL`), as a field. It reached the
        // screen only inside `summary` — `RTFL 4.5.1` — so any surface that
        // wanted the name got the version with it and printed a number the row
        // beside it was already showing. See the ESC's `Firmware name`.
        { label: 'Firmware', value: fc.variant, mono: true },
        ...(fc.boardName !== undefined
          ? [{ label: 'Board', value: fc.boardName, mono: true }]
          : []),
        ...(fc.targetName !== undefined
          ? [{ label: 'MCU target', value: fc.targetName, mono: true }]
          : []),
        ...(fc.build !== undefined ? [{ label: 'Build', value: fc.build, mono: true }] : []),
        ...fcFingerprints.map(fingerprintDetail),
      ],
      ...(fcFingerprints.length > 0 ? { fingerprints: fcFingerprints } : {}),
      children: [],
    });
  }

  if (input.rx !== undefined) {
    const { rx } = input;
    // EITHER signal is enough to have a verdict, and they mean different
    // things: `info` says the receiver ANSWERED, `version` says there is
    // something to judge. `judge` handles the gap between them — a device that
    // answered with no version comes out `unknown-version`, which is a
    // different fact from one that never answered at all.
    //
    // Keying on `info` alone was wrong because the two are filled in
    // INDEPENDENTLY from the scan result: a receiver that gave up a version and
    // no device info rendered `unreadable` — a red dot — while the row beside
    // it printed "4.1.0 = 4.1.0" in green. Found by rendering the rail; a dot
    // and a version that contradict each other are worse than either alone.
    const rxIntent = intentFor(input.intents, 'rx');
    const rxApplied = appliedIntentOf(rxIntent, rx.version);
    const rxPin = rxIntent?.kind === 'pinned' ? rxIntent : undefined;
    const verdict: DeviceVerdict =
      rx.version !== undefined || rx.info !== undefined
        ? judge(rxApplied, rx.version)
        : { status: 'unreadable' };
    // "This may not be an ExpressLRS device at all" outranks any version
    // verdict: comparing a non-ELRS receiver against the ELRS line is
    // meaningless, and saying so is more use than a version number.
    const note =
      rx.info !== undefined && rx.isElrs !== true
        ? 'serial number is not "ELRS" — may not be an ExpressLRS device'
        : verdict.statusNote;
    children.push({
      id: 'rx',
      kind: 'rx',
      name: 'ELRS Receiver',
      component: 'elrs',
      ...(rx.version !== undefined ? { version: rx.version } : {}),
      ...(rxApplied !== undefined ? { intent: rxApplied } : {}),
      ...(rxPin !== undefined ? { pin: rxPin } : {}),
      // A VERSION IS A READING, so a receiver that gave one is not "not
      // readable" whatever else it withheld.
      //
      // `info` and `version` are filled in INDEPENDENTLY by the scan — the
      // verdict already had to stop keying on `info` alone for exactly this
      // reason, after a receiver rendered a red dot beside its own green
      // `4.1.0 = 4.1.0`. The summary kept the old test, which was invisible
      // while it was only a card's subtitle and obvious the moment the
      // component tree drew it as a descriptor under a green row: `4.1.0` on
      // the line above the words `not readable`. Found by screenshotting.
      //
      // The FAULT is not here either, for the same reason it left the ESC's:
      // a scan error is prose, this slot is where `nowText` looks when there is
      // no version, and the two together put a paragraph on a row.
      summary:
        rx.info !== undefined
          ? `${rx.info.displayName} ${rx.version ?? ''}`.trim()
          : (rx.version ?? STATUS_TEXT.unreadable),
      status: verdict.status,
      ...(faultNote(note, rx.info === undefined && rx.version === undefined ? rx.error : undefined) ??
        {}),
      details: [
        ...faultDetails(rx.info === undefined && rx.version === undefined ? rx.error : undefined),
        ...(rx.info !== undefined
          ? [
              // The receiver's own name, as a field. See the ESC's
              // `Firmware name` for why it is not left inside `summary`.
              { label: 'Reported name', value: rx.info.displayName },
              {
                label: 'Hardware',
                value: `0x${rx.info.hardwareVersion.toString(16)}`,
                mono: true,
              },
            ]
          : []),
        // Skip the first line: it is the summary, already shown beside the name.
        ...(rx.notes ?? []).slice(1).map((note, index) => ({
          label: index === 0 ? 'What this means' : ' ',
          value: note,
        })),
      ],
      children: [],
    });
  }

  for (const esc of input.escs ?? []) {
    // Two ESCs on a heli are main and tail; naming them that way is more use
    // than an index, but only when there are exactly two.
    const role =
      (input.escs?.length ?? 0) === 2 ? (esc.index === 0 ? ' (main)' : ' (tail)') : '';
    // An entry with no info is an ESC heliup addressed and got nothing back
    // from — a fault, not a gap in what heliup knows.
    // The exact `esc-N` intent when there is one (a per-ESC pin), and the
    // collective `esc` class slot otherwise — `intentFor`'s fallback, which is
    // how a template applied before a sweep still names each ESC's target.
    const escIntent = intentFor(input.intents, `esc-${esc.index}`);
    const escApplied = appliedIntentOf(escIntent, esc.info?.version);
    const escPin = escIntent?.kind === 'pinned' ? escIntent : undefined;
    const verdict: DeviceVerdict =
      esc.info !== undefined ? judge(escApplied, esc.info.version) : { status: 'unreadable' };
    // The ESC is the ONE device heliup can genuinely read back, so both of its
    // fingerprints are `read-back` — the settings page hashed from the bytes
    // `Am32Info.raw` already carries, and the application region hashed by
    // whoever performed the 27 KB read. Nothing is recomputed here.
    const escFingerprints: Fingerprint[] = [
      ...(esc.settingsFingerprint !== undefined ? [esc.settingsFingerprint] : []),
      ...(esc.firmware !== undefined ? [escApplicationFingerprint(esc.firmware)] : []),
    ];
    children.push({
      id: `esc-${esc.index}`,
      kind: 'esc',
      name: `ESC ${esc.index}${role}`,
      component: 'am32',
      ...(esc.info?.version !== undefined ? { version: esc.info.version } : {}),
      ...(escApplied !== undefined ? { intent: escApplied } : {}),
      ...(escPin !== undefined ? { pin: escPin } : {}),
      // A WORD, NEVER THE FAULT. `nowText` falls back to this when there is no
      // version, so anything long here lands where a version belongs — which is
      // how the whole of a `FourWayError`, remediation included, came to be
      // rendered on both ESC rows in both columns, ellipsised mid-word. The
      // fault is a `statusNote` and a detail row, both of them short; the full
      // text with its advice stays in the activity log, where the scan put it.
      summary:
        esc.info !== undefined
          ? `${esc.info.name ?? 'unnamed'} ${esc.info.version}`
          : STATUS_TEXT.unreadable,
      status: verdict.status,
      ...(faultNote(verdict.statusNote, esc.info === undefined ? esc.error : undefined) ?? {}),
      details:
        esc.info !== undefined
          ? [
              // THE DEVICE'S OWN NAME, AS A FIELD RATHER THAN AS PROSE. It used
              // to reach the screen only inside `summary` — `GOOSKY_3S_F421
              // 2.20` — which meant a surface wanting the name got the version
              // with it, and printed a number the row beside it was already
              // showing.
              { label: 'Firmware name', value: esc.info.name ?? 'unnamed', mono: true },
              ...(esc.info.mcu !== undefined
                ? [{ label: 'MCU', value: esc.info.mcu, mono: true }]
                : []),
              // Diagnostics, not identity. An operator reading an ESC card
              // wants to know which motor it drives and whether it is well;
              // "settings layout 2" answers neither, and it sat above the
              // buttons on every card forever. Both still travel with the node
              // to the all-fields page, which is where a layout number is
              // worth having — heliup reads the settings page THROUGH it, so
              // when a scan goes wrong it is the first thing to check.
              { label: 'Settings layout', value: String(esc.info.eepromLayout), diagnostic: true },
              {
                label: 'Bootloader',
                value: String(esc.info.bootloaderRevision),
                diagnostic: true,
              },
              // Was a bespoke `Firmware read (N B)` row carrying a bare hash on
              // the card. It is a fingerprint like the others now: same shape,
              // same claim attached, and `diagnostic` because a hash says what
              // a device IS only to somebody holding a second reading to
              // compare it with — which is the all-fields page's job.
              ...escFingerprints.map(fingerprintDetail),
              ...(esc.details ?? []),
            ]
          : [
              ...faultDetails(esc.error),
              ...escFingerprints.map(fingerprintDetail),
              ...(esc.details ?? []),
            ],
      ...(escFingerprints.length > 0 ? { fingerprints: escFingerprints } : {}),
      children: [],
    });
  }

  // Something the FC cannot measure is a standing property of the aircraft,
  // not an error — and it belongs on the aircraft where it is always visible,
  // rather than surfacing for the first time as a refusal mid-operation.
  const sensing = input.diagnostics !== undefined ? explainPackSensing(input.diagnostics) : undefined;
  // Only worth saying when it is NOT this session's own reading. "just now,
  // live" on every screen is noise; "4 days ago" changes what the numbers
  // below it mean.
  const remembered =
    input.readings !== undefined && !input.readings.live
      ? `${input.readings.age} — not re-read this session`
      : undefined;
  return {
    id: 'aircraft',
    kind: 'aircraft',
    name: input.aircraftName,
    summary: summariseAircraft(children),
    status: worstStatus(children),
    ...(sensing !== undefined ? { statusNote: sensing } : {}),
    details: [
      ...sensingDetails(input.diagnostics),
      ...(remembered !== undefined ? [{ label: 'Devices last read', value: remembered }] : []),
    ],
    children,
  };
}

/**
 * The aircraft speaks for its least reassuring component, by `STATUS_URGENCY`.
 *
 * An empty tree is `unscanned`, not `ok`: heliup has detected nothing, and
 * "nothing is wrong" is not a thing it can say about hardware it never
 * addressed.
 */
export function worstStatus(nodes: readonly DeviceNode[]): DeviceStatus {
  if (nodes.length === 0) return 'unscanned';
  let worst: DeviceStatus = 'ok';
  for (const node of nodes) {
    if (STATUS_URGENCY[node.status] > STATUS_URGENCY[worst]) worst = node.status;
  }
  return worst;
}

/**
 * How each state reads in the aircraft's one-line count. Exhaustive, so a new
 * status cannot slip into the summary unnamed — or, worse, be folded into a
 * neighbour's count and reported as something it is not.
 */
const SUMMARY_NOUN: Record<DeviceStatus, string> = {
  ok: 'current',
  update: 'to update',
  // The direction, in the counting line, for the same reason `STATUS_TEXT`
  // carries it: "1 to update" over a step that erases an aircraft back to an
  // older release is the summary telling the operator the opposite of what the
  // run would do.
  downgrade: 'ahead of the baseline',
  unreadable: 'unreadable',
  missing: 'not detected',
  'unknown-version': 'version not understood',
  unscanned: 'not scanned',
  // NOT "not in the target baseline", which asserts a baseline exists. This
  // status now covers two situations: a baseline with no spec for the
  // component, and NOBODY HAVING CHOSEN a baseline at all — `aircraftTree`
  // withholds the evaluation entirely when the aircraft is unpinned, so
  // `statusOf` reads `no-target` for every device on it. The old noun made
  // heliup report a helicopter as outside a baseline it had never been given.
  'no-target': 'with no target version',
};

function summariseAircraft(children: readonly DeviceNode[]): string {
  if (children.length === 0) return 'nothing detected yet';
  const counts = new Map<DeviceStatus, number>();
  for (const child of children) counts.set(child.status, (counts.get(child.status) ?? 0) + 1);
  // Current first — it is the baseline the operator reads past — then most
  // urgent to least, so what needs doing is never last in the line.
  return [...counts.entries()]
    .sort(([a], [b]) =>
      a === 'ok' ? -1 : b === 'ok' ? 1 : STATUS_URGENCY[b] - STATUS_URGENCY[a],
    )
    .map(([status, count]) => `${count} ${SUMMARY_NOUN[status]}`)
    .join(' · ');
}
