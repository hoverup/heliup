// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from 'vitest';
import { LinkSession, type OwnedLink } from './session.js';

class FakeLink implements OwnedLink {
  isOpen = true;
  closed = 0;
  abandoned = 0;
  closeRejects = false;

  async close(): Promise<void> {
    this.closed += 1;
    if (this.closeRejects) throw new Error('port busy');
    this.isOpen = false;
  }

  abandon(): void {
    this.abandoned += 1;
    this.isOpen = false;
  }
}

const connected = async (): Promise<{ session: LinkSession<FakeLink>; link: FakeLink }> => {
  const session = new LinkSession<FakeLink>();
  const link = new FakeLink();
  session.beginConnect();
  await session.adopt(link, 'RTFL 4.5.1');
  return { session, link };
};

describe('LinkSession', () => {
  it('starts with no link and offers no transport', () => {
    const session = new LinkSession<FakeLink>();
    expect(session.transport).toBeUndefined();
    expect(session.isLive).toBe(false);
    expect(session.canOperate).toBe(false);
    expect(session.link.phase).toBe('disconnected');
  });

  it('adopts an open transport and becomes operable', async () => {
    const { session } = await connected();
    expect(session.isLive).toBe(true);
    expect(session.canOperate).toBe(true);
    expect(session.link.detail).toBe('RTFL 4.5.1');
  });

  it('hides a transport that has closed underneath it', async () => {
    const { session, link } = await connected();
    link.isOpen = false;
    // The phase still says connected, but the port is gone. The old shell
    // would happily act on this transport; here it reads as absent.
    expect(session.link.phase).toBe('connected');
    expect(session.transport).toBeUndefined();
    expect(session.canOperate).toBe(false);
  });

  it('closes the port on release and latches it released', async () => {
    const { session, link } = await connected();
    await session.release();
    expect(link.closed).toBe(1);
    expect(link.abandoned).toBe(0);
    expect(session.link.released).toBe(true);
    expect(session.mayAutoReconnect).toBe(false);
  });

  it('abandons rather than closes a rebooting device', async () => {
    const { session, link } = await connected();
    session.abandon('flashing');
    expect(link.closed).toBe(0);
    expect(link.abandoned).toBe(1);
    expect(session.link.phase).toBe('handed-over');
    expect(session.mayAutoReconnect).toBe(true);
  });

  it('marks an unrecoverable hand-over as needing a replug', async () => {
    const { session } = await connected();
    session.abandon('receiver passthrough', false);
    expect(session.link.phase).toBe('awaiting-replug');
    expect(session.needsReplug).toBe(true);
    expect(session.requireLive.bind(session)).toThrow(/replug/);
  });

  it('keeps the port through a recoverable hand-over but blocks operations', async () => {
    const { session, link } = await connected();
    session.handOver('4-way interface');
    expect(link.abandoned).toBe(0);
    expect(session.isLive).toBe(true);
    // Live but not ours to use: something else owns the bytes right now.
    expect(session.canOperate).toBe(false);
  });

  it('lets go of a previous transport when adopting a new one', async () => {
    const { session, link } = await connected();
    const next = new FakeLink();
    await session.adopt(next, 'RTFL 4.6.0');
    expect(link.closed).toBe(1);
    expect(session.transport).toBe(next);
  });

  it('abandons a transport whose close rejects', async () => {
    const { session, link } = await connected();
    link.closeRejects = true;
    await session.release();
    expect(link.closed).toBe(1);
    expect(link.abandoned).toBe(1);
  });

  it('does not re-close an already closed transport', async () => {
    const { session, link } = await connected();
    link.isOpen = false;
    await session.release();
    expect(link.closed).toBe(0);
    expect(link.abandoned).toBe(1);
  });

  it('runs an operation busy and returns to connected', async () => {
    const { session } = await connected();
    const phases: string[] = [];
    session.subscribe((state) => phases.push(state.phase));
    const result = await session.run('capture snapshot', async () => 'done');
    expect(result).toBe('done');
    expect(phases).toEqual(['busy', 'connected']);
    expect(session.canOperate).toBe(true);
  });

  it('reports a failed operation and keeps the port', async () => {
    const { session, link } = await connected();
    await expect(
      session.run('capture snapshot', async () => {
        throw new Error('CLI never answered');
      }),
    ).rejects.toThrow('CLI never answered');
    expect(session.link.phase).toBe('error');
    expect(session.link.detail).toBe('CLI never answered');
    expect(link.abandoned).toBe(0);
    // An error is a state the operator can act on, and auto-reconnect may.
    expect(session.mayAutoReconnect).toBe(false); // still live
  });

  it('lets a hand-over inside an operation win over the finish event', async () => {
    const { session } = await connected();
    await session.run('scan receiver', async () => {
      session.abandon('receiver passthrough', false);
    });
    expect(session.link.phase).toBe('awaiting-replug');
  });

  it('refuses to start an operation with no link', async () => {
    const session = new LinkSession<FakeLink>();
    await expect(session.run('anything', async () => 1)).rejects.toThrow(/connect first/);
  });

  it('permits auto-reconnect after the port is lost, but not after a release', async () => {
    const { session, link } = await connected();
    session.lost();
    expect(link.abandoned).toBe(1);
    expect(session.link.phase).toBe('disconnected');
    expect(session.mayAutoReconnect).toBe(true);

    const second = await connected();
    await second.session.release();
    expect(second.session.mayAutoReconnect).toBe(false);
    // Asking to connect again clears the latch.
    second.session.beginConnect();
    expect(second.session.link.released).toBe(false);
  });

  it('says something more specific than the phase without changing it', async () => {
    const { session } = await connected();
    session.note('Scanning ESCs — read-only…');
    expect(session.link.phase).toBe('connected');
    expect(session.link.detail).toBe('Scanning ESCs — read-only…');
    expect(session.canOperate).toBe(true);
  });

  it('lets a later phase change replace a note', async () => {
    const { session } = await connected();
    session.note('Restored, but 3 settings need a decision');
    session.abandon('FC rebooting after the save');
    // This is the rule flows have to respect: drop the link FIRST, speak
    // second. A note that outlived its phase would be a lie about the link.
    expect(session.link.detail).toBe('FC rebooting after the save');
  });

  it('notifies subscribers on every phase change until unsubscribed', async () => {
    const { session } = await connected();
    const seen: string[] = [];
    const off = session.subscribe((state) => seen.push(state.phase));
    session.handOver('4-way interface');
    off();
    session.fail('boom');
    expect(seen).toEqual(['handed-over']);
  });
});
