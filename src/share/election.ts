import { performance } from 'node:perf_hooks';
import { AUDIO_CONFIG } from '../config/constants';

export const LEASE_MS = 3000;
export const HEARTBEAT_MS = 1000;
const PREPARE_MS = 2000;
const HANDOFF_MS = 2000;

export type ChannelState = 'waiting' | 'live' | 'ended';
export type PublisherMessage =
  | { type: 'prepare'; offer: number }
  | { type: 'grant'; generation: number }
  | { type: 'revoke' }
  | { type: 'no_backup' };

interface Candidate {
  id: number;
  listenOnly: boolean;
  seenUntil: number;
  rtt: number[];
  recentDrop: boolean;
  order: number;
  preferred: boolean;
  send: (message: PublisherMessage) => void;
}

/** One instance per target language. Time is monotonic; silence never renews or expires a lease. */
export class PublisherElection {
  private candidates = new Map<number, Candidate>();
  private serial = 0;
  private generation = 0;
  private ended = false;
  private current?: { candidate: Candidate; sequence: number };
  private offer?: { candidate: Candidate; id: number; deadline: number };
  private handoff?: { tried: Set<number>; ready?: Candidate; deadline?: number };
  private volunteerOrder = 0;

  constructor(
    private readonly onSwitch: (state: ChannelState, generation: number) => void,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  volunteer(id: number, listenOnly: boolean, send: Candidate['send'], recentDrop = false, preferred = false): void {
    this.tick();
    if (this.ended || this.candidates.has(id)) return;
    this.candidates.set(id, {
      id, listenOnly, send, recentDrop, rtt: [], seenUntil: this.clock() + LEASE_MS,
      order: ++this.volunteerOrder, preferred: preferred && this.generation === 0,
    });
    this.select();
  }

  heartbeat(id: number, generation: unknown, rtt?: number): void {
    this.tick();
    const candidate = this.candidates.get(id);
    if (!candidate || (this.current?.candidate === candidate && generation !== this.generation)) return;
    candidate.seenUntil = this.clock() + LEASE_MS;
    if (rtt !== undefined) {
      candidate.rtt.push(rtt);
      if (candidate.rtt.length > 5) candidate.rtt.shift();
    }
  }

  ready(id: number, offer: unknown, ready: boolean): void {
    this.tick();
    if (!this.offer || this.offer.id !== offer || this.offer.candidate.id !== id) return;
    const candidate = this.offer.candidate;
    this.offer = undefined;
    if (!ready) {
      this.withdraw(id);
      return;
    }
    candidate.seenUntil = this.clock() + LEASE_MS;
    if (this.current && this.handoff) {
      this.handoff.ready = candidate;
      this.handoff.deadline = this.clock() + HANDOFF_MS;
    } else {
      this.switchTo(candidate);
    }
  }

  requestHandoff(id?: number): void {
    this.tick();
    if (!this.current || this.handoff || (id !== undefined && this.current.candidate.id !== id)) return;
    this.handoff = { tried: new Set() };
    this.select();
  }

  acceptFrame(id: number, generation: number, sequence: number, pcm: Buffer): boolean {
    this.tick();
    if (
      this.current?.candidate.id !== id || generation !== this.generation ||
      !Number.isSafeInteger(sequence) || sequence <= this.current.sequence ||
      pcm.length !== AUDIO_CONFIG.FRAME_BYTES
    ) return false;
    this.current.sequence = sequence;
    // The desktop sends an explicit pause signal; quiet media is never a health failure.
    return true;
  }

  pause(id: number, generation: unknown): void {
    this.tick();
    if (this.current?.candidate.id === id && generation === this.generation && this.handoff?.ready) {
      this.switchTo(this.handoff.ready);
    }
  }

  withdraw(id: number): void {
    const candidate = this.candidates.get(id);
    if (!candidate) return;
    this.candidates.delete(id);
    candidate.send({ type: 'revoke' });
    if (this.offer?.candidate === candidate) this.offer = undefined;
    if (this.handoff?.ready === candidate) this.handoff.ready = undefined;
    if (this.current?.candidate === candidate) {
      const replacement = this.handoff?.ready;
      this.switchTo(replacement && replacement.seenUntil > this.clock() ? replacement : undefined);
    }
    this.select();
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.switchTo();
    for (const candidate of this.candidates.values()) candidate.send({ type: 'revoke' });
    this.candidates.clear();
  }

  snapshot(): { state: ChannelState; generation: number } {
    return {
      state: this.ended ? 'ended' : this.current ? 'live' : 'waiting',
      generation: this.generation,
    };
  }

  tick(): void {
    if (this.ended) return;
    const now = this.clock();
    // Remove all expired backups before withdrawing the active publisher.
    const active = this.current?.candidate;
    for (const candidate of this.candidates.values()) {
      if (candidate !== active && candidate.seenUntil <= now) this.withdraw(candidate.id);
    }
    if (active && active.seenUntil <= now) this.withdraw(active.id);
    if (this.offer && this.offer.deadline <= now) this.withdraw(this.offer.candidate.id);
    if (this.handoff?.ready && this.handoff.deadline! <= now) this.switchTo(this.handoff.ready);
    this.select();
  }

  private select(): void {
    if (this.ended || this.offer || this.handoff?.ready || (this.current && !this.handoff)) return;
    const now = this.clock();
    const median = (candidate: Candidate) => [...candidate.rtt].sort((a, b) => a - b)[
      Math.floor(candidate.rtt.length / 2)
    ] ?? Number.MAX_SAFE_INTEGER;
    const next = [...this.candidates.values()]
      .filter((c) => c !== this.current?.candidate && c.seenUntil > now && !this.handoff?.tried.has(c.id))
      .sort((a, b) =>
        Number(b.preferred && this.generation === 0) - Number(a.preferred && this.generation === 0) ||
        Number(b.listenOnly) - Number(a.listenOnly) ||
        Number(a.recentDrop) - Number(b.recentDrop) ||
        median(a) - median(b) || a.order - b.order
      )[0];
    if (next) {
      this.handoff?.tried.add(next.id);
      this.offer = { candidate: next, id: ++this.serial, deadline: now + PREPARE_MS };
      next.send({ type: 'prepare', offer: this.offer.id });
    } else if (this.handoff) {
      this.handoff = undefined;
      this.current?.candidate.send({ type: 'no_backup' });
    }
  }

  private switchTo(candidate?: Candidate): void {
    const previous = this.current?.candidate;
    this.current = candidate ? { candidate, sequence: -1 } : undefined;
    this.offer = undefined;
    this.handoff = undefined;
    ++this.generation;
    this.onSwitch(this.snapshot().state, this.generation);
    if (previous && this.candidates.has(previous.id)) {
      // A handoff releases this device's consent before it changes speaking language.
      this.candidates.delete(previous.id);
      previous.send({ type: 'revoke' });
    }
    candidate?.send({ type: 'grant', generation: this.generation });
  }
}
