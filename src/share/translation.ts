import WebSocket from 'ws';
import type { SupportedLanguage } from '../config/constants';
import { SonioxTranslationPipeline } from '../soniox/pipeline';
import type { SameLangWindowEvent, TranscriptEvent, TranslatedAudioEvent } from '../soniox/types';
import type { ProviderStatus } from './protocol';

export interface SharedAudio {
  pcm24k: Buffer;
  phraseStart: boolean;
  text?: string;
  streamId?: string;
  latencyMs?: number;
}

export interface TranslationControls {
  rawPassthrough?: boolean;
  ttsEnabled?: boolean;
  ttsSpeed?: number;
  speedOverride?: number | null;
  multiSpeakerVoices?: boolean;
}

export interface PersonalTranslation extends TranslationControls {
  transcript(kind: 'source' | 'translated', evt: TranscriptEvent): void;
  sameLangWindow(window: { startWallMs: number; endWallMs: number }): void;
}

export interface TranslationSession {
  send(frame: Buffer): void;
  stop(): void;
  configure?(patch: TranslationControls): void;
  markSpeechOnset?(): void;
}

export type StartTranslation = (
  language: SupportedLanguage,
  audio: (event: SharedAudio) => void,
  status: (state: ProviderStatus) => void,
  personal?: PersonalTranslation,
) => TranslationSession;

export function sonioxTranslation(apiKey: string): StartTranslation {
  return (targetLanguage, audio, status, personal) => {
    const controls: TranslationControls = { ...personal };
    let pipeline: SonioxTranslationPipeline | undefined;
    let dispose: (() => void) | undefined;
    let stopped = false;
    let retry: NodeJS.Timeout | undefined;
    let delayMs = 1000;

    const start = () => {
      if (stopped) return;
      status('connecting');
      const sockets = new Set<WebSocket>();
      const client = new SonioxTranslationPipeline({
        apiKey, targetLanguage,
        multiSpeakerVoices: controls.multiSpeakerVoices ?? false,
        ttsEnabled: controls.ttsEnabled,
        ttsSpeed: controls.ttsSpeed,
        wsFactory: (url, options) => {
          const socket = new WebSocket(url, options);
          sockets.add(socket);
          socket.once('close', () => sockets.delete(socket));
          return socket;
        },
      });
      pipeline = client;
      // Original, same-language speech is already audible in the call.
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
      const recover = (err?: unknown) => {
        if (pipeline !== client) return;
        dispose?.();
        status(err ? 'unavailable' : 'connecting');
        if (/\b(?:401|402|403)\b|unauthori[sz]ed|invalid api key|credits exhausted/i.test(String(err))) {
          stopped = true;
          return;
        }
        retry = setTimeout(start, delayMs);
        delayMs = Math.min(delayMs * 2, 15_000);
      };
      client.on('status', (event) => {
        if (pipeline !== client) return;
        if (event.state === 'connected' && event.sttConnected && event.ttsConnected) status('ready');
        // Let the existing pipeline finish scheduling before cancelling its reconnect.
        if (event.state === 'reconnecting') queueMicrotask(() => recover());
      });
      client.on('error', recover);
      client.on('audio', (event: TranslatedAudioEvent) => {
        if (pipeline !== client || !client.isWarmed()) return;
        delayMs = 1000;
        audio({
          pcm24k: event.pcm24k,
          phraseStart: event.isFirstChunk === true,
          text: event.isFirstChunk ? event.text : undefined,
          streamId: event.streamId,
          latencyMs: event.latencyMs,
        });
      });
      if (personal) {
        client.on('inputTranscript', (evt: TranscriptEvent) => {
          if (pipeline === client) personal.transcript('source', evt);
        });
        client.on('outputTranscript', (evt: TranscriptEvent) => {
          if (pipeline === client) personal.transcript('translated', evt);
        });
        client.on('sameLangWindow', (win: SameLangWindowEvent & { startWallMs: number; endWallMs: number }) => {
          if (pipeline === client) personal.sameLangWindow(win);
        });
      }
      void client.start().catch(recover);
    };
    start();
    return {
      send: (frame) => { if (pipeline?.isWarmed()) pipeline.sendAudioFrame(frame); },
      markSpeechOnset: () => pipeline?.markSpeechOnset(),
      configure: (patch) => {
        Object.assign(controls, patch);
        const current = pipeline;
        if (!personal || !current) return;
        if (patch.rawPassthrough !== undefined) current.setCinemaRawPassthrough(patch.rawPassthrough);
        if (patch.ttsEnabled !== undefined) current.setTtsEnabled(patch.ttsEnabled);
        if (patch.ttsSpeed !== undefined || patch.multiSpeakerVoices !== undefined) {
          void current.updateConfig({
            ...(patch.ttsSpeed !== undefined ? { ttsSpeed: patch.ttsSpeed } : {}),
            ...(patch.multiSpeakerVoices !== undefined ? { multiSpeakerVoices: patch.multiSpeakerVoices } : {}),
          }).catch(() => { if (pipeline === current) status('unavailable'); });
        }
        if (patch.speedOverride !== undefined) current.setRuntimeSpeedOverride(patch.speedOverride);
      },
      stop: () => {
        stopped = true;
        clearTimeout(retry);
        dispose?.();
      },
    };
  };
}
