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

  it('scopes glossary editing and submission to the selected local Soniox source', () => {
    expect(settings).toContain("const canEditGlossary = engineSource === 'local';");
    expect(settings).toMatch(/\{canEditGlossary && \(\(\) => \{[\s\S]*?id="soniox-translation-terms"[\s\S]*?\}\)\(\)\}/);
    expect(settings).toContain('translationTerms: parseTranslationTermsText(translationTermsText)');
    expect(settings).not.toContain('hot-swaps STT live');
  });

  it('shows voice speed based on the active engineSource toggle and persists speed in both modes', () => {
    expect(settings).toContain('const savedSpeed = state.ttsSpeed ?? 1.15');
    expect(settings).toContain('setTtsSpeed(String(savedSpeed))');
    expect(settings).toContain("{engineSource === 'server' && (");
    expect(settings).toContain("renderVoiceSpeed(serverConnected ? 'Server Voice Speed' : 'Preferred Server Voice Speed')");
    expect(settings).toContain("{renderVoiceSpeed('Voice Speed')}");
    expect(settings).toContain('forServer: true');
    expect(settings).toContain('forServer: false');
    // Switching from Translation Server to Own API Keys disables server mode BEFORE saving local credentials
    const disableServerIdx = settings.indexOf('enabled: false');
    const saveLocalIdx = settings.indexOf('forServer: false');
    expect(disableServerIdx).toBeGreaterThan(-1);
    expect(saveLocalIdx).toBeGreaterThan(disableServerIdx);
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
