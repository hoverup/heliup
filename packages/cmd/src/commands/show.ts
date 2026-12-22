// SPDX-License-Identifier: GPL-3.0-only

/**
 * `heliup show` — the aircraft as a device tree, and with `--all-fields`, every
 * field heliup decoded beside the bytes it decoded them from.
 *
 * Both come from functions the web app runs unchanged: `aircraftTree` wraps
 * `buildDeviceTree`, and `aircraftFields` wraps `allFields`. That is the whole
 * design. A terminal is a third surface onto one helicopter, and this
 * project's most-repeated bug is two surfaces describing one helicopter
 * differently — so the third one is not allowed to judge anything.
 *
 * `--all-fields` exists for one reason and it is worth restating: heliup read
 * Rotorflight's `MSP_BATTERY_STATE` in Betaflight's field order for months, and
 * printed a 12.36 V pack as 0.04 V with every test passing, because the fixture
 * was hand-built in the same wrong layout. A human found it in seconds by
 * putting the Rotorflight configurator next to heliup. This is that comparison,
 * for every field at once, on a surface you can pipe into `diff`.
 */

import { allFieldsAsText } from '@heliup/core';
import { aircraftFields, aircraftTree } from '@heliup/flows';
import { flag } from '../args.js';
import type { Cli } from '../context.js';
import { withLink } from '../context.js';
import { CommandError } from '../exit.js';
import { renderTree, treeRecords } from '../render/tree.js';
import { detectOnCable } from './detect.js';

export async function commandShow(cli: Cli): Promise<number> {
  const everything = flag(cli.args, 'all-fields');
  return withLink(cli, async (link) => {
    const { detect } = await detectOnCable(cli, link);
    // `aircraftTree` returns undefined only for "nothing detected", which
    // cannot happen on the far side of a successful detect — but the type says
    // it can, and a `!` here would be heliup asserting something it has not
    // checked about its own state.
    const tree = aircraftTree(detect, undefined);
    if (tree === undefined) {
      throw new CommandError('the detection produced no device tree, which should be impossible');
    }
    cli.out.heading(tree.name);
    cli.out.lines(renderTree(tree, { everything }));
    for (const record of treeRecords(tree)) cli.out.record(record);

    if (everything) {
      cli.out.heading('Every field, with the bytes it came from');
      // No session, so the ESC and receiver groups render as "— not read —"
      // rather than being dropped. That is the everything-page's own rule:
      // absent is a value, and every group is emitted whether or not its
      // device answered, so two readings of one aircraft are the same length
      // and can be diffed.
      const groups = aircraftFields({ detect });
      cli.out.lines(allFieldsAsText(groups).split('\n'));
      for (const group of groups) {
        cli.out.record({
          type: 'field-group',
          title: group.title,
          note: group.note ?? null,
          raw: group.raw ?? null,
          rows: group.rows.map((row) => ({
            label: row.label,
            value: row.value,
            source: row.source ?? null,
            missing: row.missing === true,
          })),
        });
      }
    }
    return 0;
  });
}
