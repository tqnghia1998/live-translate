import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const settings = readFileSync(
  resolve(__dirname, '../src/ui/components/SettingsDialog.tsx'),
  'utf8'
);

describe('settings engine controls', () => {
  it('detects server connection state only when connected or reconnecting', () => {
    expect(settings).toMatch(/const serverConnected = Boolean\(\s+state\?\.useServer &&\s+\(state\.connectionState === 'connected' \|\| state\.connectionState === 'reconnecting'\)\s+\)/);
  });

  it('always renders the multi-speaker voices switch', () => {
    expect(settings).toMatch(/renderSwitchRow\(\s*'Multi-Speaker Voices',[\s\S]*?state\?\.multiSpeakerVoices !== false,\s*\(checked\) => void controller\.setMultiSpeakerVoices\(checked\)/);
  });

  it('scopes glossary editing and submission to local Soniox mode', () => {
    expect(settings).toContain('const canEditGlossary = !state?.useServer;');
    expect(settings).toMatch(/\{canEditGlossary && \(\(\) => \{[\s\S]*?id="soniox-translation-terms"[\s\S]*?\}\)\(\)\}/);
    expect(settings).toContain('...(canEditGlossary ? { translationTerms: parseTranslationTermsText(translationTermsText) } : {})');
    expect(settings).not.toContain('hot-swaps STT live');
  });

  it('offers the saved server speed as a preference before the server connects', () => {
    expect(settings).toContain('const savedSpeed = state.ttsSpeed ?? 1.15');
    expect(settings).toContain('setTtsSpeed(String(savedSpeed))');
    expect(settings).toContain("renderVoiceSpeed(serverConnected ? 'Server Voice Speed' : 'Preferred Server Voice Speed')");
  });

  it('keeps the local voice speed on the local Soniox settings path', () => {
    expect(settings).toContain("{!state?.useServer && renderVoiceSpeed('Voice Speed')}");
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
