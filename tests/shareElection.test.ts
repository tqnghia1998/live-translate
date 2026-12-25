import { describe, expect, it } from 'vitest';
import { PublisherElection, type PublisherMessage } from '../src/share/election';

function fixture() {
  let now = 0;
  const events = new Map<number, PublisherMessage[]>();
  const election = new PublisherElection(() => {}, () => now);
  return {
    election,
    volunteer(id: number, listenOnly = false, recentDrop = false) {
      const messages: PublisherMessage[] = [];
      events.set(id, messages);
      election.volunteer(id, listenOnly, (m) => messages.push(m), recentDrop);
      return messages;
    },
    ready(id: number) {
      const offer = events.get(id)?.findLast((m) => m.type === 'prepare');
      if (offer?.type !== 'prepare') throw new Error('No readiness offer');
      election.ready(id, offer.offer, true);
    },
    advance(ms: number) {
      now += ms;
      election.tick();
    },
  };
}

describe('shared channel election', () => {
  it('keeps a healthy, silent source; promotes an eligible backup on lease expiry', () => {
    const { election, volunteer, ready, advance } = fixture();
    volunteer(1);
    ready(1);
    const source = election.snapshot().generation;
    const speaker = volunteer(2);
    const recentlyDisconnected = volunteer(3, true, true);
    const backup = volunteer(4, true);
    for (let second = 0; second < 60; second++) {
      advance(1000);
      election.heartbeat(1, source);
      election.heartbeat(2, undefined, 1);
      election.heartbeat(3, undefined, 1);
      election.heartbeat(4, undefined, 20);
    }
    expect(backup).toEqual([]);
    expect(election.snapshot()).toEqual({ state: 'live', generation: source });
    advance(2000);
    for (const id of [2, 3, 4]) election.heartbeat(id, undefined);
    advance(1000);
    election.heartbeat(1, source);
    expect(speaker).toEqual([]);
    expect(recentlyDisconnected).toEqual([]);
    expect(backup).toEqual([{ type: 'prepare', offer: 2 }]);
    ready(4);
    const pcm = Buffer.alloc(640);
    const next = election.snapshot().generation;
    expect(election.acceptFrame(1, source, 1, pcm)).toBe(false);
    expect(election.acceptFrame(4, next, 1, pcm)).toBe(true);
    expect(election.acceptFrame(4, next, 1, pcm)).toBe(false);
  });

  it('tries the next backup after a timeout and switches a planned handoff at a pause', () => {
    const { election, volunteer, ready, advance } = fixture();
    const source = volunteer(1);
    ready(1);
    const generation = election.snapshot().generation;
    const first = volunteer(2, true);
    const next = volunteer(3);
    election.requestHandoff(1);
    expect(first.at(-1)?.type).toBe('prepare');
    advance(2000);
    expect(first.at(-1)?.type).toBe('revoke');
    expect(next.at(-1)?.type).toBe('prepare');
    ready(3);
    expect(election.snapshot().generation).toBe(generation);
    election.pause(1, generation);
    expect(source.at(-1)?.type).toBe('revoke');
    expect(next.at(-1)?.type).toBe('grant');
    election.end();
    expect(next.at(-1)?.type).toBe('revoke');
    expect(election.snapshot().state).toBe('ended');
    expect(volunteer(4)).toEqual([]);
  });
});
