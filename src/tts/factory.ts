import { normalizeTtsProvider } from '../config/constants';
import { SonioxTtsClient } from '../soniox/ttsClient';
import { InworldTtsClient } from './inworldTtsClient';
import type { CreateTtsClientOptions, TtsClientLike } from './types';

export function createTtsClient(options: CreateTtsClientOptions): TtsClientLike {
  const provider = normalizeTtsProvider(options.provider);
  if (provider === 'inworld') {
    return new InworldTtsClient({
      apiKey: options.inworldApiKey ?? '',
      initialLanguage: options.initialLanguage,
      speed: options.speed,
      model: options.inworldModel,
      wsUrl: options.inworldWsUrl,
      voiceId: options.inworldVoiceId,
      voiceResolver: options.voiceResolver,
      debounceMs: options.debounceMs,
      keepaliveIntervalMs: options.keepaliveIntervalMs,
      wsFactory: options.wsFactory,
    });
  }

  return new SonioxTtsClient({
    apiKey: options.apiKey,
    initialLanguage: options.initialLanguage,
    speed: options.speed,
    model: options.model,
    wsUrl: options.wsUrl,
    voices: options.voices,
    voiceResolver: options.voiceResolver,
    debounceMs: options.debounceMs,
    keepaliveIntervalMs: options.keepaliveIntervalMs,
    wsFactory: options.wsFactory,
  });
}
