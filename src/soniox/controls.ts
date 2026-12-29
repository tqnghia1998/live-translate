import { MAX_TRANSLATION_TERMS, normalizeTranslationTerms, type TranslationTerm } from '../config/constants';
import type { TranslationPipelineLike, TranslationRuntimeControls } from './types';

const MAX_TERM_LENGTH = 200;

/**
 * Validates untrusted wire control patches (e.g. WebSocket messages) into a safe
 * `TranslationRuntimeControls` object, dropping non-finite or out-of-range TTS speeds.
 */
export function parseTranslationControls(msg: Record<string, unknown>): TranslationRuntimeControls {
  const result: TranslationRuntimeControls = {};
  for (const key of ['rawPassthrough', 'ttsEnabled', 'multiSpeakerVoices'] as const) {
    const value = msg[key];
    if (typeof value === 'boolean') result[key] = value;
  }
  for (const key of ['ttsSpeed', 'speedOverride'] as const) {
    const value = msg[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0.7 && value <= 1.3) {
      result[key] = value;
    }
  }
  if (msg.speedOverride === null) result.speedOverride = null;
  if (Array.isArray(msg.translationTerms)) {
    const bounded: TranslationTerm[] = [];
    for (const item of msg.translationTerms) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const source = typeof rec.source === 'string' ? rec.source.trim().slice(0, MAX_TERM_LENGTH) : '';
      const target = typeof rec.target === 'string' ? rec.target.trim().slice(0, MAX_TERM_LENGTH) : '';
      if (source && target) bounded.push({ source, target });
    }
    result.translationTerms = normalizeTranslationTerms(bounded, MAX_TRANSLATION_TERMS);
  }
  return result;
}

/**
 * Applies a `TranslationRuntimeControls` patch to any `TranslationPipelineLike`
 * instance. Keeps synchronous controls synchronous when `updateConfig` is not needed,
 * and preserves the invariant that an explicit `ttsSpeed` update clears any prior
 * runtime speed override unless `speedOverride` is also specified in the same patch.
 */
export async function applyTranslationControls(
  pipeline: TranslationPipelineLike,
  patch: TranslationRuntimeControls
): Promise<void> {
  if (patch.rawPassthrough !== undefined) pipeline.setCinemaRawPassthrough(patch.rawPassthrough);
  if (patch.ttsEnabled !== undefined) pipeline.setTtsEnabled(patch.ttsEnabled);
  if (
    patch.ttsSpeed !== undefined ||
    patch.multiSpeakerVoices !== undefined ||
    patch.translationTerms !== undefined
  ) {
    await pipeline.updateConfig({
      ...(patch.ttsSpeed !== undefined ? { ttsSpeed: patch.ttsSpeed } : {}),
      ...(patch.multiSpeakerVoices !== undefined
        ? { multiSpeakerVoices: patch.multiSpeakerVoices }
        : {}),
      ...(patch.translationTerms !== undefined
        ? { translationTerms: patch.translationTerms }
        : {}),
    });
  }
  if (patch.speedOverride !== undefined) pipeline.setRuntimeSpeedOverride(patch.speedOverride);
}
