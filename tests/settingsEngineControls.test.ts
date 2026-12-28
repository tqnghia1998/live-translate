import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const settings = readFileSync(
  resolve(__dirname, '../src/ui/components/SettingsDialog.tsx'),
  'utf8'
);

describe('settings engine controls', () => {
  it('only treats the active provider as a server provider once connected or reconnecting', () => {
    expect(settings).toMatch(/const serverProvider = state\?\.useServer &&\s+\(state\.connectionState === 'connected' \|\| state\.connectionState === 'reconnecting'\)\s+\? state\.activeTtsProvider\s+: undefined/);
  });

  it('hides the speaker toggle for local and server Gemini without changing the saved switch value', () => {
    expect(settings).toMatch(/const activeGemini = \(state\?\.useServer\s+\? serverProvider\s+: state\?\.activeTtsProvider \?\? state\?\.translationMode\) === 'gemini-sts'/);
    expect(settings).toMatch(/\{!activeGemini && renderSwitchRow\(\s*'Multi-Speaker Voices',[\s\S]*?state\?\.multiSpeakerVoices !== false,\s*\(checked\) => void controller\.setMultiSpeakerVoices\(checked\)/);
  });

  it('scopes glossary editing and submission to local modular mode', () => {
    expect(settings).toContain("const canEditGlossary = !state?.useServer && translationMode === 'modular'");
    expect(settings).toMatch(/\{canEditGlossary \? \(\(\) => \{[\s\S]*?id="soniox-translation-terms"[\s\S]*?\}\)\(\) : \(/);
    expect(settings).toContain('...(canEditGlossary ? { translationTerms: parseTranslationTermsText(translationTermsText) } : {})');
    expect(settings).not.toContain('hot-swaps STT live');
  });

  it.each([
    ['elevenlabs-model-label', 'Model'],
    ['gemini-voice-label', 'Voice'],
  ])('associates the %s with its Radix trigger', (id, label) => {
    expect(settings).toMatch(new RegExp(`<Text id="${id}"[^>]*>\\s*${label}\\s*</Text>`));
    expect(settings).toContain(`<Select.Trigger aria-labelledby="${id}"`);
  });

  it('selects presets and the effective display value from the server provider in server mode', () => {
    expect(settings).toContain("const isElevenLabs = (state?.useServer ? serverProvider : ttsProvider) === 'elevenlabs'");
    expect(settings).toContain('isElevenLabs ? String(clampElevenLabsSpeed(Number(ttsSpeed))) : ttsSpeed');
    expect(settings).toContain("isElevenLabs ? String(ELEVENLABS_CONFIG.MAX_TTS_SPEED) : '1.3'");
    expect(settings).toMatch(/value=\{effectiveTtsSpeed\}\s+onValueChange=\{setTtsSpeed\}/);
    expect(settings).toContain('ttsSpeed: Number(ttsSpeed) || 1.15');
  });

  it('offers the saved server speed as a preference before the provider is known', () => {
    expect(settings).toContain('const savedSpeed = state.ttsSpeed ?? 1.15');
    expect(settings).toContain('setTtsSpeed(String(savedSpeed))');
    expect(settings).toMatch(/\{state\?\.useServer && serverProvider !== 'gemini-sts' && \(\s*<Card[^>]*>\s*\{renderVoiceSpeed\(serverProvider \? 'Server Voice Speed' : 'Preferred Server Voice Speed'\)\}/);
  });

  it('keeps the local voice speed on the local modular settings path', () => {
    expect(settings).toContain("{!state?.useServer && renderVoiceSpeed('Voice Speed')}");
    expect(settings).toMatch(/id="gemini-base-url"[\s\S]*?<\/Card>\s+\)\}\s+<\/>\s+\)\}\s+\{state\?\.useServer && serverProvider !== 'gemini-sts'/);
  });

  it('unifies Translation Server and Own API Keys in SettingsDialog and removes the duplicate form from RoomsDialog', () => {
    const rooms = readFileSync(
      resolve(__dirname, '../src/ui/components/RoomsDialog.tsx'),
      'utf8'
    );
    expect(settings).toContain('aria-label="Translation connection source"');
    expect(settings).toContain('Translation Server');
    expect(settings).toContain('Own API Keys');
    expect(settings).toContain('id="settings-server-origin"');
    expect(settings).toContain('id="settings-server-token"');
    expect(settings).toContain('controller.setTranslationServer');
    expect(rooms).not.toContain('id="room-origin-input"');
    expect(rooms).not.toContain('controller.setTranslationServer');
    expect(rooms).toContain('onOpenServerSettings');
    expect(settings).toContain('lastFocusedApiKeySeqRef');
    expect(settings).toContain('lastFocusedServerSeqRef');
  });
});
