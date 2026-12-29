import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UsageTracker } from '../src/soniox/usageTracker';

const rustStateSource = readFileSync(new URL('../src-tauri/src/state.rs', import.meta.url), 'utf8');

describe('local Soniox input accounting', () => {
  it('only counts input and output audio toward local Soniox USD stats when not using a remote server', () => {
    expect(rustStateSource).toMatch(
      /PipelineEvent::InputAudio\s*\{\s*bytes\s*\}\s*=>\s*\{\s*if\s*!is_remote\s*\{\s*st\.usage\.lock\(\)\.record_input_audio_bytes\(bytes\);/
    );
    expect(rustStateSource).toMatch(
      /PipelineEvent::Audio\(evt\)\s*=>\s*\{\s*if\s*!is_remote\s*\{\s*st\.usage\.lock\(\)\.record_output_audio_bytes\(evt\.pcm24k\.len\(\)\);/
    );

    const tracker = new UsageTracker(null);
    tracker.recordInputAudioBytes(32_000);
    expect(tracker.getSnapshot().session.inputAudioSec).toBe(1);
  });
});
