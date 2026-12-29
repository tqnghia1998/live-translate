import type { SingleDirection, TranslatedAudioEvent } from '../soniox/types';
import {
  stripWavHeaderIfPresent,
  trimLeadingSilencePcm16,
  trimTrailingSilencePcm16,
} from './pcmTrim';

interface ActiveStream {
  streamId: string;
  direction: SingleDirection;
  text: string;
  onsetWallMs?: number;
  firstAudioReceivedWallMs?: number;
  bufferedChunks: Buffer[];
  ended: boolean;
  voiceStarted: boolean;
  firstEmitted: boolean;
  timeoutHandle: NodeJS.Timeout;
}

/**
 * Shared FIFO emission queue across TTS providers.
 * Ensures concurrent pipelined phrases emit in exact spoken order, sets `isFirstChunk: true`
 * only on chunk 1, and computes arrival-time `latencyMs` without FIFO head-of-line bias.
 */
export class OrderedStreamQueue {
  private streamOrder: string[] = [];
  private activeStreams = new Map<string, ActiveStream>();

  constructor(private readonly onAudio: (evt: TranslatedAudioEvent) => void) {}

  register(streamId: string, direction: SingleDirection, text: string, onsetWallMs?: number): void {
    const timeoutHandle = setTimeout(() => {
      const stale = this.activeStreams.get(streamId);
      if (stale) {
        stale.ended = true;
        this.flush();
      }
    }, 12_000);

    this.activeStreams.set(streamId, {
      streamId,
      direction,
      text,
      onsetWallMs,
      bufferedChunks: [],
      ended: false,
      voiceStarted: false,
      firstEmitted: false,
      timeoutHandle,
    });
    this.streamOrder.push(streamId);
  }

  remove(streamId: string): void {
    const stream = this.activeStreams.get(streamId);
    if (stream) {
      clearTimeout(stream.timeoutHandle);
      this.activeStreams.delete(streamId);
    }
    this.streamOrder = this.streamOrder.filter((id) => id !== streamId);
  }

  headId(): string | undefined {
    return this.streamOrder[0];
  }

  activeIds(): string[] {
    return [...this.streamOrder];
  }

  pushChunk(streamId: string, pcm: Buffer | null, ended: boolean): void {
    const stream = this.activeStreams.get(streamId);
    if (!stream) return;

    this.resetStreamTimeout(stream);

    if (pcm && pcm.length > 0) {
      let processed: Buffer | null = stripWavHeaderIfPresent(pcm);
      if (processed.length > 0 && !stream.voiceStarted) {
        const lead = trimLeadingSilencePcm16(processed);
        stream.voiceStarted = lead.voiceStarted;
        processed = lead.out;
      }
      if (processed && processed.length > 0 && ended) {
        processed = trimTrailingSilencePcm16(processed);
      }
      if (processed && processed.length > 0) {
        if (stream.firstAudioReceivedWallMs === undefined) {
          stream.firstAudioReceivedWallMs = Date.now();
        }
        stream.bufferedChunks.push(processed);
      }
    }
    if (ended) {
      stream.ended = true;
    }

    this.flush();
  }

  markEnded(streamId: string): void {
    const stream = this.activeStreams.get(streamId);
    if (!stream) return;
    stream.ended = true;
    this.flush();
  }

  clear(): void {
    for (const s of this.activeStreams.values()) {
      clearTimeout(s.timeoutHandle);
    }
    this.activeStreams.clear();
    this.streamOrder = [];
  }

  private resetStreamTimeout(stream: ActiveStream): void {
    clearTimeout(stream.timeoutHandle);
    stream.timeoutHandle = setTimeout(() => {
      const stale = this.activeStreams.get(stream.streamId);
      if (stale) {
        stale.ended = true;
        this.flush();
      }
    }, 15_000);
  }

  private flush(): void {
    while (this.streamOrder.length > 0) {
      const headId = this.streamOrder[0];
      const head = this.activeStreams.get(headId);
      if (!head) {
        this.streamOrder.shift();
        continue;
      }

      while (head.bufferedChunks.length > 0) {
        const chunk = head.bufferedChunks.shift()!;
        const isFirstChunk = !head.firstEmitted;
        let latencyMs: number | undefined;
        if (isFirstChunk) {
          head.firstEmitted = true;
          if (typeof head.onsetWallMs === 'number') {
            const recvWallMs = head.firstAudioReceivedWallMs ?? Date.now();
            const elapsed = Math.max(0, recvWallMs - head.onsetWallMs);
            if (elapsed >= 350 && elapsed <= 8000) {
              latencyMs = elapsed;
            }
          }
        }
        this.onAudio({
          pcm24k: chunk,
          direction: head.direction,
          streamId: head.streamId,
          isFirstChunk,
          text: isFirstChunk ? head.text : undefined,
          latencyMs,
        });
      }

      if (head.ended) {
        clearTimeout(head.timeoutHandle);
        this.activeStreams.delete(headId);
        this.streamOrder.shift();
        continue;
      }

      break;
    }
  }
}
