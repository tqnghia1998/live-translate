import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { RemoteTranslationPipeline } from '../src/share/remotePipeline';
import { SonioxTranslationPipeline } from '../src/soniox/pipeline';
import { UsageTracker } from '../src/soniox/usageTracker';

// Run the real factory without booting Electron or registering its process handlers.
const source = ts.createSourceFile(
  'main.ts',
  readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true
);
const factory = source.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'ensurePipeline'
);
if (!factory) throw new Error('ensurePipeline not found in main.ts');
const { outputText } = ts.transpileModule(factory.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
});

describe('local Soniox input accounting', () => {
  it.each([
    { useServer: true, inputSec: 0 },
    { useServer: false, inputSec: 1 },
  ] as const)('records $inputSec seconds (server=$useServer)', ({
    useServer, inputSec,
  }) => {
    const usageTracker = new UsageTracker(null);
    const pipeline: SonioxTranslationPipeline | RemoteTranslationPipeline =
      runInNewContext(`${outputText}\nensurePipeline()`, {
        pipeline: null,
        usageTracker,
        useServer,
        serverCredentials: useServer ? { origin: 'http://localhost', token: 'test-token' } : undefined,
        targetLanguage: 'en',
        sonioxConfig: {
          apiKey: 'test-soniox-key',
        },
        cinemaOriginalVoice: false,
        syncModeEnabled: false,
        playbackController: {
          shouldPlayCinemaOriginalVoice: () => false,
          getSettings: () => ({ playTranslatedVoice: false }),
        },
        RemoteTranslationPipeline,
        SonioxTranslationPipeline,
      });

    pipeline.emit('inputAudio', { bytes: 32_000 });
    expect(usageTracker.getSnapshot().session.inputAudioSec).toBe(inputSec);
  });
});
