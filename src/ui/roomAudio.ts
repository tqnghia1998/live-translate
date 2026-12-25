import type { RoomAudio } from '../share/desktopRooms';

export class RoomAudioPlayer {
  private ctx: AudioContext | undefined;
  private gain: GainNode | undefined;
  private volumePct = 100;
  private nextAt = 0;
  private skip = true;
  private readonly sources = new Map<AudioBufferSourceNode, number | undefined>();
  private readonly onCaptionChange: (text: string) => void;

  constructor(onCaptionChange: (text: string) => void) {
    this.onCaptionChange = onCaptionChange;
  }

  setVolume(pct: number): void {
    this.volumePct = Math.max(0, Math.min(100, pct));
    if (this.gain) {
      this.gain.gain.value = this.volumePct / 100;
    }
  }

  async enable(): Promise<void> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
      this.gain.gain.value = this.volumePct / 100;
    }
    await this.ctx.resume();
  }

  reset(): void {
    for (const [source, timer] of this.sources) {
      window.clearTimeout(timer);
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Ignore already stopped
      }
      source.disconnect();
    }
    this.sources.clear();
    this.nextAt = 0;
    this.skip = true;
    this.onCaptionChange('');
  }

  play(event: RoomAudio): void {
    if (!this.ctx || !this.gain) return;
    const now = this.ctx.currentTime;
    if (event.phraseStart) this.skip = this.nextAt > now + 2;
    if (this.skip) return;
    const startAt = Math.max(now + 0.04, this.nextAt);
    const sampleCount = event.pcm24k.length / 2;
    if (sampleCount <= 0 || sampleCount % 1 !== 0) return;
    if (startAt + sampleCount / 24000 - now > 6) {
      this.reset();
      return;
    }
    const buffer = this.ctx.createBuffer(1, sampleCount, 24000);
    const samples = buffer.getChannelData(0);
    const view = new DataView(event.pcm24k.buffer, event.pcm24k.byteOffset, event.pcm24k.byteLength);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    const text = event.text;
    const timer = text
      ? window.setTimeout(() => {
          if (this.sources.has(source)) this.onCaptionChange(text);
        }, (startAt - now) * 1000)
      : undefined;
    this.sources.set(source, timer);
    source.onended = () => {
      window.clearTimeout(timer);
      this.sources.delete(source);
      source.disconnect();
      if (this.sources.size === 0) this.onCaptionChange('');
    };
    source.start(startAt);
    this.nextAt = startAt + buffer.duration;
  }
}
