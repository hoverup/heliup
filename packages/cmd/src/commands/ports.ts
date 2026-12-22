// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup ports` — every serial device this host can see.
 *
 * Here because the alternative is a tool that refuses to run and does not say
 * what to type instead. heliup will not guess which of several ports is a
 * flight controller (see `resolvePortPath`), so the refusal has to be paired
 * with a way to find out.
 *
 * It deliberately does not filter by USB VID/PID and does not mark anything as
 * "probably the FC". A Rotorflight board is whatever the operator soldered, and
 * a guess that is right most of the time is a guess somebody eventually trusts.
 */

import { SerialPortListError, listSerialPorts } from '@heliup/node';
import type { Cli } from '../context.js';
import { Refusal } from '../exit.js';
import { pairs } from '../render/text.js';

export async function commandPorts(cli: Cli): Promise<number> {
  const list = cli.deps.listPorts ?? listSerialPorts;
  let ports;
  try {
    ports = await list();
  } catch (error) {
    if (!(error instanceof SerialPortListError)) throw error;
    // A refusal rather than a failure: heliup could not answer the question,
    // nothing is wrong with the hardware, and every other command still works
    // when the port is named.
    throw new Refusal(error.message, 'Every command that needs a port takes --port PATH.');
  }
  cli.out.heading('Serial ports');
  if (ports.length === 0) {
    cli.out.line('None. Plug the flight controller in over USB.');
  }
  for (const port of ports) {
    cli.out.line();
    cli.out.lines(
      pairs(
        [
          ['path', port.path],
          ['manufacturer', port.manufacturer ?? 'not reported'],
          ['usb id', `${port.vendorId ?? '????'}:${port.productId ?? '????'}`],
          ['serial', port.serialNumber ?? 'not reported'],
        ],
        '  ',
      ),
    );
    cli.out.record({
      type: 'port',
      path: port.path,
      manufacturer: port.manufacturer ?? null,
      vendorId: port.vendorId ?? null,
      productId: port.productId ?? null,
      serialNumber: port.serialNumber ?? null,
    });
  }
  return 0;
}
