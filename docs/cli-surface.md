# The two surfaces: `heliup` the binary and heliup the web app

**Read this before adding a command, renaming one, or changing a verb in the
app.** The two surfaces are two front ends onto one engine, and this document is
where their vocabulary is kept honest. heliup's most expensive recurring bug is
two descriptions of one helicopter drifting apart; two descriptions of one
OPERATION is the same bug on the outside of the product.

The rule this document exists to enforce:

> **Nothing in `@heliup/cmd` decides anything about a helicopter.** Every write
> goes through `@heliup/flows` — `createJobRunner`, `updateAircraftEsc`,
> `restoreAircraftEsc`, `syncRadioSuite` — and the binary supplies answers,
> paths and printing. If you find yourself writing a flash sequence in `cmd`,
> stop: you are building the third door, and `CLAUDE.md` records what the last
> one cost.

## 1. The map

| App surface | App verb | `heliup` | Writes? |
| --- | --- | --- | --- |
| Link bar | *(connect / re-detect)* | `heliup detect` | registry only |
| Rail row, inspector | *(click a row)* | `heliup show` / `heliup show --all-fields` | no |
| Worklist card | **the plan itself** (rendered, not a button) | `heliup plan` | no |
| Worklist act `open-plan` | **What would change** | `heliup plan` | no |
| Run bar | **Upgrade** — scope from the tick boxes | `heliup run [--only STEP,…]` | **yes** |
| Worklist act `open-rollback` | **Put it back** | `heliup snapshot list` → `heliup rollback <id>` | **yes** |
| Firmware files → **Recover a board in DFU…** | the recovery door | `heliup recover [--aircraft ID]` | **yes** |
| Rail entry, worklist act `choose-baseline` | **Apply template…** *(an ACT — materialises per-device intents; the control shows the last-applied template as history)* | `heliup pin <template> [--aircraft ID \| --transmitter ID]` *(`--radio` compat alias)* | registry only |
| Rail row, trailing control | **Pinned** / **Pin 2.19** *(per DEVICE)* | `heliup pin --device ID <version \| --clear>` | registry only |
| Worklist act `scan-escs` | **Read the ESCs** | `heliup scan esc` | no |
| Worklist act `scan-receiver` | **Read the ELRS Receiver** | `heliup scan rx` | no |
| — | *(read the Internal RF Module)* | `heliup scan rf` *(`heliup tx scan` compat alias)* | no |
| — | *(flash the ELRS Receiver)* | `heliup rx update --domain lbt\|fcc [--keep-binding]` | **yes** |
| — | *(flash the Internal RF Module)* | `heliup rf update` *(`heliup tx update` compat alias)* | **yes** |
| Rail footer | **Read a transmitter…** *(the machine noun on screen is Transmitter)* | `heliup transmitter read --volume DIR` *(`heliup radio` compat alias)* | one id file |
| Transmitter surface | *(sync the Lua suite)* | `heliup transmitter sync --volume DIR` *(`heliup radio` compat alias)* | **yes** |
| FC card | **Capture snapshot** | `heliup snapshot capture` | no (reboots the FC) |
| Backups surface | *(export a dump)* | `heliup snapshot export <id> [--out FILE]` | no |
| ESC card | **Update firmware…** | `heliup esc update --esc N --image FILE` | **yes** |
| ESC card | *(restore this ESC's backup)* | `heliup esc restore <backup-id>` | **yes** |
| ESC card | *(restore this ESC's settings page)* | `heliup esc restore <backup-id> --settings` | **yes** |
| Backups surface | *(the ESC backup list)* | `heliup esc backups` | no |
| Fleet surface | *(the fleet table)* | `heliup fleet` | no |
| Baseline picker | *(what each baseline installs)* | `heliup baselines` | no |
| — *(no app surface yet — the Firmware-files zone dissolves into the library only after the bench FC ladder completes; `docs/data-model.md` §5.4)* | *(the library)* | `heliup library list` | no |
| — *(same; the app's file picker reaches the library through the local-build flash underneath its unchanged gesture)* | *(import an image)* | `heliup library import FILE [--class component/target]` | registry + object store |
| — | — | `heliup doctor` | no |
| — | — | `heliup ports` | no |

Global output flags: `--verbose` (`-v`) for additional diagnostic detail and
`--quiet` (`-q`) to suppress non-essential output.

### Verbs with no subcommand, and why

| App verb | Why the binary has none |
| --- | --- |
| **Flash tools (advanced)…** | It is a MENU, not an operation: the one-device flash, the local build and the raw MSP table. Two of its three already have commands (`heliup esc update`, `heliup show --all-fields`); the third is `flashLocalBuild`, which now lacks only a command surface (the DFU transport arrived 2026-08-07 — see §6). A subcommand that grouped them would be a name for a screen, and a terminal has no screens. |
| **Test write (1 blank page)** | The ESC write-path probe. It exists because the browser was the only way to reach an ESC and somebody needed the cheapest possible hardware test; `heliup scan esc` plus `heliup esc update` cover the same ground from a terminal, and a command whose whole job is "prove the code works" belongs in `tools/`. |
| **Read firmware** (per ESC) | `heliup esc update` takes a backup of exactly these bytes before every write, and `heliup esc backups` lists them. A read-and-download with no write behind it is a browser affordance. |
| **`record-esc-reading`** (accept a reading into heliup's record) | The CUJ-4 component-swap question. It is a decision about heliup's RECORD, not about hardware, and it has no terminal form yet. Named here so its absence is deliberate rather than forgotten. |
| **`settle-restore`** (the arming gate) | See §5. The binary SURFACES the gate and deliberately offers no way past it. |
| **Doctor** | Exists on the CLI as `heliup doctor` (checks Node, native `serialport`/`usb` addons, and OS permissions). Not exposed in the web app. |

## 2. Naming decisions, and the reasoning

### `plan` is a NOUN. There is no `apply`.

The app deleted its `Plan it` button and its `Plan update…` control, because
`planUpgrade` is a pure function over readings heliup is already holding: a
button asking permission to compute it was asking permission to compute
something already on screen. `Flight controller 4.5.1 → 4.6.0` **is** the plan.

So `heliup plan` names THE PLAN — "print what heliup intends for this
helicopter" — and it is a read. The verb that acts on it is `run`, which is what
the app's one write control is called. **`heliup apply` does not exist and must
not be added as a synonym**: two names for one operation is exactly the drift
this document exists to stop, and `apply` would additionally read as a peer of
`plan` when one of them writes to a helicopter and the other does not.

### `run` and not `apply`, `upgrade`, or `install`

`Run` is the word on the app's only write control. `upgrade` would be wrong
because the same command runs a rollback's plan shape; `install` would be wrong
because most of what it does is move versions on hardware that already has some.

### `scan` reads; `esc`, `rx`, `rf` and `transmitter` write

`heliup scan esc`, `heliup scan rx`, and `heliup scan rf` (`heliup tx scan`
compat alias) read the ESCs, the **ELRS Receiver**, and the **Internal RF
Module** — no writes, but each has a cost (§4). `heliup esc …`, `heliup rx
update`, `heliup rf update` (`heliup tx update` compat alias), and
`heliup transmitter sync` (`heliup radio sync` compat alias) are the writes.
Splitting on the noun rather than on the verb was rejected: `heliup esc read`
next to `heliup esc update` puts the safest and the most destructive operation
one keystroke apart, which is the same defect `renderActions` fixed on the cards
by moving everything with `writes: true` into its own block.

### `recover` is the door's own name, and it is not a flavour of `run`

The app surface is `Firmware files → Recover a board in DFU…`, and the word
carries the operation's whole shape: there is no plan (a dead board has no
readings to plan from), no snapshot step (nothing to ask), and the aircraft is
named by the OPERATOR from the registry rather than detected. Folding it into
`run` would put "the board cannot be backed up first" behind a flag on a
command whose headline is backup-first. It keeps `run`'s spine anyway — the
same `recoverBoardInDfu` flow the app calls, the same `applyBoardConfig` gate,
`ask` for its one confirmation, and the arming gate rendered by the same
`renderArmingGate` as `run`'s.

### `library` names the model's noun, ahead of the screen

The Library is `docs/data-model.md` §2's noun for firmware's home, and the
binary got its command before the app got its surface — deliberately, because
the app's Firmware-files zone is frozen while the bench FC ladder runs through
it. When the zone dissolves, the app surface takes the same noun; naming the
command after the zone it replaces (`firmware-files`) would have baked the old
screen's name into the stable surface. `--class` on `import` is DATA ENTRY,
not consent: it answers the classification question the way a typed answer
does, and a class the bytes positively contradict is refused however it
arrived. There is still no flag that answers a confirmation.

### `--only`, not `--devices` or `--steps`

It scopes a run to named PLAN STEP IDS (`esc-1`, `fc`) — the same ids
`RailDevice.selector` holds, because `subsetPlan` selects on the action id *or*
the device kind. `--only esc` still means both ESCs; `--only esc-1` means the
tail alone.

## 3. Where the CLI must not diverge, and what it does instead

### An intentless device is judged against nothing

One intent per device (stage 2 of `docs/data-model.md`): a verdict is
`judge(reading, intent)`, and a device with no intent — no template applied,
nothing pinned — is `no target version`, never `current`. There is no fallback
baseline anywhere: `heliup detect` prints `template: none applied — heliup
intends nothing and plans nothing`, `heliup show` prints `no target version`,
and `heliup run` inherits it for free because the planner emits nothing
runnable for an intentless device.

**`heliup pin <template>` is APPLY-TEMPLATE semantics**: it materialises a
`desired` intent (a copy of the template's install target) onto each device
class slot, reports what was set device by device, and is finished — nothing
later resolves a version through the template id, which is history. `heliup pin
--device esc-1 2.19` is the per-device pin, unchanged in meaning; `--device
esc-1 --clear` releases it, restoring the desire the pin displaced.

### The number on a write control is the number of WRITES

`subsetPlan` puts the dependency closure in `plan.actions` and the ticks alone
in `selected`. The rail printed the second, so ticking the tail ESC read **"Run
1 selected"** and ran two steps, the second a full-chip erase of the flight
controller (`RailRun.willRun`, fixed).

The CLI has the identical defect available to it and does not take it. Before
the job's confirmation it prints:

```
steps that will run   2
of those, writes      2
your work, by hand    0
```

`request.plan` in `JobConfirmRequest` is the SUBSET plan — the closure — so
`plan.actions.length` is the honest headline. The tick count is never the
headline.

### `pulledIn` is shown before anything runs, on its own

The app shows it in three places plus the dialog. The terminal has one place, so
it gets its own question with its own facts: what the closure added, each step
named, with `describeSubset`'s lines. **A host with no way to ask gets the safe
answer**, which is no — `createJobRunner` refuses a run that would pull
something in rather than widening it silently.

### Written and read back are two claims

`stepEvidence` (`flows/src/flows/job.ts`) is the one implementation, and
`render/job.ts` prints its two fields as two labelled lines. Where the executor
genuinely cannot tell — an apply that threw is recorded identically to a verify
that returned false, both `failed` with a backup present — it prints **"heliup
cannot say"**, in those words. Not "probably fine", not "failed".

## 4. Costs, and the sentence that must never be shortened

Every command that costs the hardware says so in `heliup --help` and again
before it runs. One of those sentences is load-bearing:

> **A replug means the flight battery too.**

The FC is powered from the pack as well as from USB, so pulling the USB cable
alone does not reset it: it keeps running, never re-enumerates, and never leaves
passthrough — whose only exit is a reboot. heliup's own instructions said
"unplug and replug USB" and would then wait forever for a board that was working
perfectly. Every replug instruction in `cmd` says "USB **and** the flight
battery"; `write.test.ts` asserts it for `scan rx`, and `context.ts`'s reconnect
timeout says it too.

## 5. The arming gate: surfaced, never skippable

`restoreDump` withholds every `aux` line binding BOXARM while any restored line
was rejected, so an aircraft can finish a job looking healthy and be unable to
arm. `heliup run` prints a heading — **This aircraft CANNOT ARM** — the rejected
lines, and the sentence that there is no flag here that re-enables arming.

**There is no `heliup settle`, deliberately.** Settling a rejection means
deciding what each setting became in the new firmware, one at a time, against
the migration rules and their evidence — and `RestoreGate` lives in memory for
the duration of one restore, not in the registry. Building a terminal form of
that decision surface is real work; pretending to have one, or offering a flag
that re-enables arming without it, is the one thing that must not happen. The
binary says the decision surface is the web app's and stops.

## 6. What this build cannot do, and how it says so

| Operation | State | How the binary tells you |
| --- | --- | --- |
| **Flash a flight controller** | **CAN, since 2026-08-07.** The owner inverted the old policy — the terminal became HOW the DfuSe rework gets proved — so `@heliup/node` carries `NodeDfuTransport` (libusb via node-usb's WebUSB layer, a line-for-line mirror of the browser's `webdfu.ts`) and `heliup run`/`rollback`/`recover` drive the same flows the browser drives, board-config splice included. | On a host whose native `usb` module cannot load, the capability is probed UP FRONT (`dfuAvailable`) and the job blocker (`NO_DFU_ON_THIS_HOST`) still refuses BEFORE step 1 — never a throw at the bootloader with the board erased. |
| **Flash a local build** | `flashLocalBuild` has no subcommand yet — the DFU transport exists now, so the remaining work is the command surface and the operator's-file handling, not a transport. | No subcommand exists; named here so the absence is deliberate rather than forgotten. |
| **Flash an ELRS receiver** | Never wired anywhere, never run on hardware. | No subcommand exists on either surface. |
| **Sync a transmitter inside a plan** | There is no `sd` adapter, so a tickable SD Card step would fail mid-job with "no adapter registered". | `heliup transmitter sync` (`heliup radio sync` compat alias) does it as a single-device operation, exactly as the app's Transmitter surface does. |
| **Settle a restore's rejections** | See §5. | Printed, with the aircraft's arming state, and no way past it. |

## 7. Exit codes

| Code | Means | Promise |
| --- | --- | --- |
| `0` | worked | — |
| `1` | broke | heliup makes no claim about what was written |
| `2` | `plan --detailed-exitcode`: changes pending | nothing was written |
| `3` | **heliup refused** | **NOTHING WAS WRITTEN**, to no device and not to the registry |
| `4` | **heliup wrote something and did not finish** | something is in a state heliup did not choose — re-detect before flying |

`4` exists so `3` can go on meaning what it says. Folding them would tell an
operator with a half-flashed ESC that nothing was written, which is the single
most dangerous sentence this program could print; folding `4` into `1` would be
no better than any other tool, and the whole reason `3` exists is that "error"
is not a useful thing to say about a helicopter.

**The rule for a caller**: throw `Refusal` only when nothing was written, and
once anything has been, the outcome can never be `3` again. `commands/esc.ts`
does this by TYPE and not by message text — `Am32BatteryError`,
`Am32NotConfirmedError`, `Am32ImageAddressError`, `Am32BackupError` and
`EscBackupMismatchError` are all raised before the first erase, and anything else
defaults to "heliup cannot say".

## 8. Asking: four questions, and no flag that answers them

| # | Question | Facts it is about |
| --- | --- | --- |
| 1 | the pull-in closure | steps the operator did not select and their reason |
| 2 | the job | the whole plan, its steps, its physical costs |
| 3 | the ESC flash plan | the page list, the addresses, the settings page that will NOT be written |
| 4 | the unmeasured pack | an ATTESTATION — a check heliup could not make |

They stay four. Merging any two to save a keystroke is how the one that mattered
passes unread.

**NO TTY MEANS NO.** In the browser a dismissed dialog resolves to the safe
answer; the terminal's equivalent is stdin that is not a terminal, and it has to
mean the same thing. A `read()` on a closed stdin returns EOF instantly, so
`heliup run < /dev/null` would otherwise hear four EOFs in a millisecond and
mass erase a flight controller with nobody present. Every writing command calls
`requireInteractive` BEFORE it opens a port, so a scripted invocation refuses
with the hardware untouched.

There is **no `--force`, no `--yes`, no `--no-verify`** and no synonym. Every
refusal heliup has is argued individually; one switch that turned them all off
would turn off the ones nobody meant. `commands.test.ts` asserts the flags stay
absent on every command including the writing ones — the test that used to
assert there was no way to write at all was rewritten rather than deleted,
because the half that mattered never depended on the write half being absent.

The confirming word is `yes`, typed in full — `y` is muscle memory and `yes` is
a sentence — and the pack attestation needs a different sentence again, because
the operator is asserting a fact rather than agreeing to a plan.

Naming a board that did not name itself (`heliup run` on an older Goosky
factory FC — `docs/first-run-older-goosky.md`) offers only full pin matches on
the same MCU. With exactly ONE match the question names it — `Is this board
GSKY-GOOSKY_F4MINI?` — and takes `yes`, the plan's own word, because the board
is already named in the sentence being agreed to. With several matches it takes
the configuration's NAME typed in full: `yes` would not say which, and a menu
number would be `y` again. The browser's form is a choice dialog whose cancel is
Stop.

A settings restore onto newer firmware can have lines REJECTED (every Goosky
factory config loses `gov_mode = MODE1` on 4.6), and the arming gate keeps the
aircraft grounded until each is settled. `heliup run` now settles them in the
same run (`decideRejection` over the runner's `settleRejection`): verified rules
apply themselves; each other rejected setting is shown with heliup's rule, its
rationale and the firmware's answer, and takes `yes` (apply the proposal),
`default` (leave the firmware default) or anything else (no decision — arming
stays off). Only when EVERY one is settled does the runner replay the fixes and
the withheld arm line. The browser keeps its Resolutions panel for the same
decisions.

`heliup run` on an aircraft with NO intents (a first run) offers the newest
template, listing every version it would set, and records it only on `yes`; a
no writes nothing and names `heliup pin`. And a laptop always has several
serial ports, so `--port` may be left off when exactly ONE port's USB descriptor
names flight-controller firmware (Rotorflight); macOS's `tty.` node is opened as
its `cu.` twin.

`heliup rx update --domain lbt|fcc [--keep-binding]` flashes the ExpressLRS
receiver through the FC, a single-device operation like `esc update`. It is
ONE passthrough session (`flashAircraftReceiver`): the receiver is READ over the
link the flash will use, its CRSF name must resolve to exactly one receiver
entry in the pinned bundle's own `targets.json`, the facts are put to the
operator, and only then is it written — so one replug covers the read and the
write. `--domain` has no default. The binding phrase is typed TWICE, because it
replaces the stored binding and the ESP8285 ROM cannot read the old one back;
`--keep-binding` writes no UID. **No transmitter is needed**: the receiver
answers the FC's DEVICE_PING unlinked, but with no link ExpressLRS starts its
WiFi about a minute after power-on and stops answering — so the phrase is asked
with the heli UNPLUGGED, and only then does heliup say "plug in USB and the
flight battery" and wait for the board, going straight to the receiver. Exit 3 for every refusal (nothing written to the
receiver; the remedy says when the link is consumed anyway), 4 once the write
has started.

`heliup swash` sets the servo centres with live single keys, so every arm sits
at 90° — on a stock Goosky S2 that IS swash levelling (factory swash trims are
zero). Every servo is held at its centre (servo override 0); `1 2 3` picks one,
`, .` moves its centre ∓1 µs, `< >` ∓10 µs, `s` saves, `q` quits.
`ServoCentreSession` (flows) owns the rules: holds released on every exit path,
centres saved only on `s` and read back, a quit putting the saved ones back, and
no centre moved more than 200 µs in a session.

## 9. `--json` is a rendering choice and consents to nothing

NDJSON on stdout, human text on stderr, absent fields as `null` with the key
present. It is not consent to any operation, it does not imply a yes to a
question heliup would otherwise ask, and no command may consult it to decide
whether to act. `heliup snapshot export` is the one deliberate exception to the
stream rule: the dump goes to stdout in both modes, because `heliup snapshot
export ID > config.txt` has to produce the file and not a description of it.
