// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup scan esc` — read the ESCs through the flight controller.
 *
 * READ-ONLY BY CONSTRUCTION: `scanEscs` issues no write, no erase and no reset,
 * and a test in `@heliup/upstream` asserts exactly that. It is also the
 * cheapest way to find out whether heliup's AM32 layout survives contact with
 * real hardware, which is why it exists at all.
 *
 * ## It still has a cost, and the cost is stated before it runs
 *
 * Reading an ESC means handing the serial link to the FC's 4-way interface,
 * which is not free:
 *
 *  - **Entering it calls `motorDisable()` on the flight controller.** heliup
 *    then waits `PASSTHROUGH_SETTLE_MS` before the first 4-way command, because
 *    the ESCs need time to notice the signal line went quiet — skip it and
 *    every `DeviceInitFlash` returns a general error that looks exactly like
 *    absent hardware.
 *  - **ESC work needs the flight battery connected.** The ESCs are powered from
 *    the pack, not from USB. `scanEscs` samples `MSP_BATTERY_STATE` at the last
 *    moment MSP answers and reports what it saw, including a zero-cell answer —
 *    an S2 Ultra senses vbat through ESC telemetry and honestly reports no pack.
 *  - **The bootloader handshake fails intermittently BY DESIGN.** It is
 *    bit-banged over the signal wire; upstream retries it ten times. One ESC
 *    coming back unreadable is a fact about that attempt, not about the ESC,
 *    and the scan reports it per index rather than abandoning the sweep.
 *
 * heliup re-reads the FC over MSP afterwards, which is how it proves the flight
 * controller actually took the link back rather than assuming it.
 */

import { describeEsc, rxScanLines, scanAircraftEscs, scanAircraftRx } from '@heliup/flows';
import type { Cli } from '../context.js';
import { withLink } from '../context.js';
import { CommandError } from '../exit.js';
import { pairs, wrap } from '../render/text.js';
import { detectOnCable } from './detect.js';
import { scanRf } from './tx.js';

export async function commandScan(cli: Cli): Promise<number> {
  const [what] = cli.args.rest;
  if (what === 'rx') return scanRx(cli);
  if (what === 'rf') return scanRf(cli);
  if (what !== 'esc') {
    throw new CommandError(
      what === undefined
        ? 'heliup scan needs something to scan. It has `heliup scan esc`, `heliup scan rx`, and `heliup scan rf`.'
        : `heliup cannot scan "${what}". It has \`heliup scan esc\`, \`heliup scan rx\`, and \`heliup scan rf\`.`,
    );
  }
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    cli.out.heading(`Scanning ${detect.aircraft.name}'s ESCs`);
    cli.out.info('This reads. It writes nothing to any ESC — no erase, no write, no reset.');
    cli.out.info('It does hand the link to the flight controller’s 4-way interface, which');
    cli.out.info('disables the motor outputs while it runs, and the ESCs need the flight');
    cli.out.info('battery connected to answer at all.');
    cli.out.info();

    const outcome = await scanAircraftEscs({
      transport: link.transport,
      registry: await cli.openRegistry(),
      aircraftId: detect.aircraft.id,
      onLog: (message) => cli.out.info(`  ${message}`),
    });

    cli.out.heading('ESCs');
    for (const esc of outcome.result.escs) cli.out.line(describeEsc(esc));
    cli.out.line();
    cli.out.lines(
      pairs([
        ['outputs', String(outcome.result.escCount)],
        ['interface', outcome.result.interfaceName ?? 'not reported'],
        // False means the FC may still be in passthrough. It leaves on reboot,
        // so anything that follows must reconnect rather than trust the link.
        [
          'interface left',
          outcome.result.exited
            ? 'yes — the FC is speaking MSP again'
            : 'NO — the FC may still be in passthrough; power-cycle it before anything else',
        ],
        ['recorded', outcome.recordedVersion ?? 'nothing — no ESC answered'],
        [
          'agreement',
          outcome.mixed
            ? 'the ESCs are NOT on the same firmware — each gets its own step in a plan'
            : 'all readable ESCs report the same firmware',
        ],
      ]),
    );

    for (const esc of outcome.result.escs) {
      cli.out.record({
        type: 'esc',
        aircraftId: detect.aircraft.id,
        index: esc.index,
        // Absent is a value: an ESC that did not answer keeps every key, with
        // `null` where a reading would be, so a sweep of two ESCs always
        // produces two records of the same shape.
        name: esc.info?.name ?? null,
        version: esc.info?.version ?? null,
        mcu: esc.info?.mcu ?? null,
        signature: esc.info?.signature ?? null,
        eepromLayout: esc.info?.eepromLayout ?? null,
        bootloaderRevision: esc.info?.bootloaderRevision ?? null,
        bootloaderMarker: esc.info?.bootloaderMarker ?? null,
        error: esc.error ?? null,
      });
    }
    cli.out.record({
      type: 'esc-scan',
      aircraftId: detect.aircraft.id,
      outputs: outcome.result.escCount,
      interfaceName: outcome.result.interfaceName ?? null,
      interfaceVersion: outcome.result.interfaceVersion ?? null,
      exited: outcome.result.exited,
      recordedVersion: outcome.recordedVersion ?? null,
      mixed: outcome.mixed,
    });
    return 0;
  });
}

/**
 * `heliup scan rx` — the app's **Read the receiver**.
 *
 * Read-only, and it still costs the link. THAT is why the mechanism is stated
 * here rather than left in a doc: `serialPassthrough` (rotorflight-firmware
 * `src/main/io/serial.c`) is a `while (1)` byte pump WITH NO EXIT COMMAND,
 * unlike 4-way's `InterfaceExit` — so once the FC bridges the receiver's UART
 * it never speaks MSP on that link again until it reboots. Every receiver
 * operation heliup performs therefore ends in a replug, and it is an upstream
 * BUG rather than a design (Betaflight master has already fixed it;
 * `docs/upstream-proposals.md` RF-1).
 *
 * **A REPLUG MEANS THE FLIGHT BATTERY TOO.** The FC is powered from the pack as
 * well as from USB, so pulling the USB cable alone does not reset it: it keeps
 * running, never re-enumerates, and never leaves passthrough. heliup's own
 * instructions said "unplug and replug USB" once and would then wait forever
 * for a board that was working perfectly.
 *
 * The route is the CLI one and not MSP, and that is not a preference: the CRSF
 * driver opens its UART with a receive callback, and the UART ISR hands a byte
 * to that callback INSTEAD of buffering it, while `serialPassthrough` reads
 * with `serialRxBytesWaiting()` — which counts the buffer. So over MSP heliup
 * can write to the receiver and can never hear it, however healthy the link.
 * `cliSerialPassthrough` clears the callback first.
 */
async function scanRx(cli: Cli): Promise<number> {
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    cli.out.heading(`Reading ${detect.aircraft.name}'s receiver`);
    cli.out.info('This reads. It writes nothing to the receiver — a CRSF DEVICE_PING is six');
    cli.out.info('bytes with no payload.');
    for (const line of wrap(
      'It DOES end MSP on this link. The firmware’s serial passthrough has no exit command, ' +
        'so the flight controller cannot speak MSP again until it reboots — and a reboot ' +
        'means unplugging USB, and the flight battery too if one is connected — with a pack ' +
        'in, pulling USB alone leaves the FC running in passthrough.',
      78,
    )) {
      cli.out.info(line);
    }
    cli.out.info();

    const outcome = await scanAircraftRx({
      transport: link.transport,
      registry: await cli.openRegistry(),
      aircraftId: detect.aircraft.id,
      onLog: (message) => cli.out.info(`  ${message}`),
    });

    cli.out.heading('ELRS Receiver');
    cli.out.lines(rxScanLines(outcome.result));
    cli.out.line();
    cli.out.lines(
      pairs([
        ['recorded', outcome.recordedVersion ?? 'nothing — it did not identify as ExpressLRS'],
        [
          'the link',
          'GONE. Unplug and replug USB (and the flight battery, if connected) before the next command.',
        ],
      ]),
    );
    cli.out.record({
      type: 'rx-scan',
      aircraftId: detect.aircraft.id,
      name: outcome.result.info?.displayName ?? null,
      version: outcome.result.version ?? null,
      isElrs: outcome.result.isElrs ?? null,
      frameCount: outcome.result.frameCount,
      portCount: outcome.result.portCount,
      recordedVersion: outcome.recordedVersion ?? null,
      reconnectRequired: true,
    });
    await link.close();
    return 0;
  });
}
