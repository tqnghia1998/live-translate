import WebSocket from 'ws';
import type { SupportedLanguage, TranslationTerm } from '../config/constants';
import { applyTranslationControls } from '../soniox/controls';
import { SonioxTranslationPipeline, type SonioxPipelineOptions } from '../soniox/pipeline';
import type {
  HandshakeTelemetry,
  SameLangWindowEvent,
  SonioxEndpointConfig,
  TranscriptEvent,
  TranslatedAudioEvent,
  TranslationPipelineLike,
  TranslationRuntimeControls,
} from '../soniox/types';
import type { ProviderStatus } from './protocol';

export interface SharedAudio {
  pcm24k: Buffer;
  phraseStart: boolean;
  direction?: string;
  text?: string;
  streamId?: string;
  latencyMs?: number;
}

export type TranslationControls = TranslationRuntimeControls;

export interface PersonalTranslation extends TranslationControls {
  transcript(kind: 'source' | 'translated', evt: TranscriptEvent): void;
  sameLangWindow(window: { startWallMs: number; endWallMs: number }): void;
  telemetry?(telemetry: HandshakeTelemetry): void;
}

export interface TranslationSession {
  send(frame: Buffer): void;
  stop(): void;
  configure?(patch: TranslationControls): Promise<void> | void;
  markSpeechOnset?(): void;
  setTargetLanguage?(language: SupportedLanguage): Promise<void> | void;
  resetSpeakerVoices?(): void;
}

export interface RoomTranslationHooks {
  sameLangWindow?: (window: { startWallMs: number; endWallMs: number }) => void;
  translationTerms?: TranslationTerm[];
}

export type StartTranslation = (
  language: SupportedLanguage,
  audio: (event: SharedAudio) => void,
  status: (state: ProviderStatus) => void,
  personal?: PersonalTranslation,
  roomHooks?: RoomTranslationHooks,
) => TranslationSession;

export type SonioxTranslationOptions = Pick<SonioxPipelineOptions, 'wsFactory' | 'ttsClientFactory'>;

const TERMINAL_PROVIDER_ERROR =
  /\b(?:401|402|403)\b|unauthori[sz]ed|invalid api key|credits exhausted/i;

export function sonioxTranslation(
  configOrKey: SonioxEndpointConfig | string,
  pipelineOptions?: SonioxTranslationOptions,
): StartTranslation {
  const endpointConfig: SonioxEndpointConfig =
    typeof configOrKey === 'string' ? { apiKey: configOrKey } : configOrKey;

  return (targetLanguage, audio, status, personal, roomHooks) => {
    let activeLanguage: SupportedLanguage = targetLanguage;
    const controls: TranslationControls = personal
      ? {
          rawPassthrough: personal.rawPassthrough,
          ttsEnabled: personal.ttsEnabled,
          ttsSpeed: personal.ttsSpeed,
          speedOverride: personal.speedOverride,
          multiSpeakerVoices: personal.multiSpeakerVoices,
          translationTerms: personal.translationTerms,
        }
      : {};
    let pipeline: TranslationPipelineLike | undefined;
    let dispose: (() => void) | undefined;
    let stopped = false;
    let retry: NodeJS.Timeout | undefined;
    let delayMs = 1000;

    const start = () => {
      if (stopped) return;
      status('connecting');
      const sockets = new Set<WebSocket>();
      const baseWsFactory = pipelineOptions?.wsFactory;
      const wsFactory = (url: string, options: WebSocket.ClientOptions = {}) => {
        const socket = baseWsFactory ? baseWsFactory(url, options) : new WebSocket(url, options);
        sockets.add(socket as WebSocket);
        socket.once('close', () => sockets.delete(socket as WebSocket));
        return socket;
      };
      const client: TranslationPipelineLike = new SonioxTranslationPipeline({
        ...endpointConfig,
        targetLanguage: activeLanguage,
        multiSpeakerVoices:
          controls.multiSpeakerVoices ?? (personal ? endpointConfig.multiSpeakerVoices ?? true : false),
        translationTerms:
          controls.translationTerms ?? roomHooks?.translationTerms ?? endpointConfig.translationTerms,
        ttsEnabled: controls.ttsEnabled,
        ttsSpeed: controls.ttsSpeed ?? endpointConfig.ttsSpeed,
        ttsClientFactory: pipelineOptions?.ttsClientFactory,
        wsFactory,
      });
      pipeline = client;
      // Apply synchronous runtime flags before `start()` so TTS creation sees the exact speed override.
      // Original, same-language speech is already audible in the call for Rooms.
      client.setCinemaRawPassthrough(controls.rawPassthrough ?? !personal);
      client.setRuntimeSpeedOverride(controls.speedOverride ?? null);

      dispose = () => {
        pipeline = undefined;
        dispose = undefined;
        client.stop();
        // Cancel handshakes the pipeline has not adopted yet, too.
        for (const socket of sockets) {
          socket.on('error', () => {});
          socket.terminate();
        }
      };
      const recover = (err: unknown) => {
        if (pipeline !== client) return;
        dispose?.();
        status('unavailable');
        if (TERMINAL_PROVIDER_ERROR.test(String(err))) {
          stopped = true;
          return;
        }
        retry = setTimeout(start, delayMs);
        delayMs = Math.min(delayMs * 2, 15_000);
      };
      client.on('status', (event) => {
        if (pipeline !== client) return;
        if (event.state === 'connected' && event.sttConnected && event.ttsConnected) {
          status('ready');
        } else if (event.state === 'reconnecting') {
          status('connecting');
        } else if (event.state === 'error') {
          recover(event.message);
        }
      });
      client.on('error', (err) => {
        // A transport error can precede close and reconnect by another event-loop turn.
        // Only known terminal errors should override the pipeline's lifecycle.
        if (TERMINAL_PROVIDER_ERROR.test(String(err))) recover(err);
      });
      client.on('audio', (event: TranslatedAudioEvent) => {
        if (pipeline !== client || !client.isWarmed()) return;
        delayMs = 1000;
        audio({
          pcm24k: event.pcm24k,
          phraseStart: event.isFirstChunk === true,
          direction: event.direction,
          text: event.isFirstChunk ? event.text : undefined,
          streamId: event.streamId,
          latencyMs: event.latencyMs,
        });
      });
      if (personal) {
        client.on('telemetry', (evt: HandshakeTelemetry) => {
          if (pipeline === client) personal.telemetry?.(evt);
        });
        client.on('inputTranscript', (evt: TranscriptEvent) => {
          if (pipeline === client) personal.transcript('source', evt);
        });
        client.on('outputTranscript', (evt: TranscriptEvent) => {
          if (pipeline === client) personal.transcript('translated', evt);
        });
        client.on('sameLangWindow', (win: SameLangWindowEvent & { startWallMs: number; endWallMs: number }) => {
          if (pipeline === client) personal.sameLangWindow(win);
        });
      } else if (roomHooks?.sameLangWindow) {
        client.on('sameLangWindow', (win: SameLangWindowEvent & { startWallMs: number; endWallMs: number }) => {
          if (pipeline === client) roomHooks.sameLangWindow?.(win);
        });
      }
      void client.start().catch(recover);
    };
    start();
    return {
      send: (frame) => { if (pipeline?.isWarmed()) pipeline.sendAudioFrame(frame); },
      markSpeechOnset: () => pipeline?.markSpeechOnset(),
      setTargetLanguage: async (language) => {
        activeLanguage = language;
        const current = pipeline;
        if (!current) return;
        try {
          await current.setTargetLanguage(language);
        } catch (err) {
          if (pipeline === current) activeLanguage = current.getTargetLanguage();
          throw err;
        }
      },
      resetSpeakerVoices: () => pipeline?.resetSpeakerVoices(),
      configure: async (patch) => {
        Object.assign(controls, patch);
        if (patch.ttsSpeed !== undefined && patch.speedOverride === undefined) {
          controls.speedOverride = null;
        }
        const current = pipeline;
        if (!personal || !current) return;
        await applyTranslationControls(current, patch);
      },
      stop: () => {
        stopped = true;
        clearTimeout(retry);
        dispose?.();
      },
    };
  };
}
