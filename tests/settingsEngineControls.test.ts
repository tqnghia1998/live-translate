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

  it('scopes glossary editing to its own dedicated tab for local and translation server modes', () => {
    expect(settings).toContain("const canEditGlossary = engineSource === 'local' || engineSource === 'server';");
    expect(settings).toContain('<Tabs.Trigger value="glossary"');
    expect(settings).toContain('<Tabs.Content value="glossary">');
    expect(settings).toContain('id="soniox-translation-terms"');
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

  it('unifies Shared Audio, Translation Server, and Own API Keys in SettingsDialog as the first tab and removes RoomsDialog and publisher links', () => {
    const appSource = readFileSync(
      resolve(__dirname, '../src/ui/App.tsx'),
      'utf8'
    );
    expect(settings).toContain('aria-label="Translation connection source"');
    expect(settings).toContain('Shared Audio');
    expect(settings).toContain('Translation Server');
    expect(settings).toContain('Own API Keys');
    expect(settings).toContain('id="settings-room-invite"');
    expect(settings).toContain('id="settings-server-origin"');
    expect(settings).toContain('id="settings-server-token"');
    expect(settings).toContain('controller.setRoomInvite');
    expect(settings).toContain('controller.setTranslationServer');
    expect(settings).toContain('controller.createRoom');
    expect(settings).toContain('controller.copyRoomLink');
    expect(settings).toContain('controller.endRoom');
    // Engine & Keys is the first tab in SettingsDialog
    const engineTabIdx = settings.indexOf('<Tabs.Trigger value="engine"');
    const controlsTabIdx = settings.indexOf('<Tabs.Trigger value="controls"');
    expect(engineTabIdx).toBeGreaterThan(-1);
    expect(controlsTabIdx).toBeGreaterThan(engineTabIdx);
    // Single modal: RoomsDialog and publisher links removed
    expect(appSource).not.toContain('RoomsDialog');
    expect(settings).not.toContain('Publisher link');
    expect(settings).not.toContain('Publisher invite');
    expect(settings).toContain('lastFocusedApiKeySeqRef');
    expect(settings).toContain('lastFocusedServerSeqRef');
    expect(settings).toContain('lastFocusedRoomSeqRef');
  });

  it('guards against switching away from Translation Server while hosting an active room', () => {
    const commandsSource = readFileSync(
      resolve(__dirname, '../src-tauri/src/commands.rs'),
      'utf8'
    );
    expect(settings).toContain("const hostingConflict = Boolean(roomState?.hasOwnedRoom && engineSource !== 'server');");
    expect(settings).toContain('Stay on Translation Server and click Start to share and listen');
    expect(settings).toContain('disabled={saving || hostingConflict}');
    expect(commandsSource).toContain('End your active room before switching to Shared Audio.');
    expect(commandsSource).toContain('End your active room before switching connection mode.');
  });
});
