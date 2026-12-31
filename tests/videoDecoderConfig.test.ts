import { describe, expect, it } from 'vitest';
import { trimGopBufferOverflow } from '../src/ui/videoDecoderConfig';

interface DummyPacket {
  id: string;
  tsMs: number;
  isKeyFrame: boolean;
}

describe('trimGopBufferOverflow (H.264 GOP integrity)', () => {
  it('advances to the next keyframe when the buffer exceeds maxBufferMs and a newer keyframe exists', () => {
    const queue: DummyPacket[] = [
      { id: 'K0', tsMs: 0, isKeyFrame: true },
      { id: 'P1', tsMs: 2000, isKeyFrame: false },
      { id: 'K1', tsMs: 4000, isKeyFrame: true },
      { id: 'P2', tsMs: 6000, isKeyFrame: false },
      { id: 'P3', tsMs: 8000, isKeyFrame: false },
    ];

    const droppedActiveGop = trimGopBufferOverflow(queue, 8000, 7000, (p) => p.tsMs);

    expect(droppedActiveGop).toBe(false);
    expect(queue.map((p) => p.id)).toEqual(['K1', 'P2', 'P3']);
    expect(queue[0].isKeyFrame).toBe(true);
  });

  it('discards the entire expired GOP instead of leaving orphan delta frames when no newer keyframe exists', () => {
    const queue: DummyPacket[] = [
      { id: 'K0', tsMs: 0, isKeyFrame: true },
      { id: 'P1', tsMs: 3000, isKeyFrame: false },
      { id: 'P2', tsMs: 6000, isKeyFrame: false },
      { id: 'P3', tsMs: 7500, isKeyFrame: false },
    ];

    const droppedActiveGop = trimGopBufferOverflow(queue, 7500, 7000, (p) => p.tsMs);

    expect(droppedActiveGop).toBe(true);
    expect(queue).toEqual([]);
  });

  it('preserves all packets when buffer span is within maxBufferMs', () => {
    const queue: DummyPacket[] = [
      { id: 'K0', tsMs: 1000, isKeyFrame: true },
      { id: 'P1', tsMs: 3000, isKeyFrame: false },
      { id: 'P2', tsMs: 6000, isKeyFrame: false },
    ];

    const droppedActiveGop = trimGopBufferOverflow(queue, 6000, 7000, (p) => p.tsMs);

    expect(droppedActiveGop).toBe(false);
    expect(queue.map((p) => p.id)).toEqual(['K0', 'P1', 'P2']);
  });
});
