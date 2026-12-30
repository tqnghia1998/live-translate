import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatTranslationTermsText,
  MAX_TRANSLATION_TERM_CHARS,
  MAX_TRANSLATION_TERMS,
  parseTranslationTermsText,
  validateGlossaryTerms,
  validateTranslationTermsText,
} from '../src/config/constants';
import { engineGlossarySaveFields } from '../src/ui/components/SettingsDialog';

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
    expect(settings).toMatch(/roomState\.notice && \(\s*<Callout\.Root[^>]*color="amber"[^>]*>\s*<Callout\.Text>\{roomState\.notice\}<\/Callout\.Text>/);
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

describe('glossary drafts and saves', () => {
  const saveEngine = settings.slice(settings.indexOf('const handleSaveEngine'), settings.indexOf('const handleSaveGlossary'));
  const saveGlossary = settings.slice(settings.indexOf('const handleSaveGlossary'), settings.indexOf('const renderSwitchRow'));
  const draftFields = settings.slice(settings.indexOf('const pendingSource'), settings.indexOf('const handleAddGlossaryTerm'));
  const changeGlossaryMode = settings.slice(settings.indexOf('const handleGlossaryModeChange'), settings.indexOf('const pendingSource'));

  it('stores List rows directly and round-trips literal glossary markers through Bulk', () => {
    const terms = [
      { source: '#ReleaseNotes', target: 'Release notes' },
      { source: 'A → B', target: 'A -> B = C' },
      { source: 'X=>Y', target: 'first\nsecond' },
      { source: 'E=mc^2', target: 'energy formula' },
    ];
    const bulk = formatTranslationTermsText(validateGlossaryTerms(terms));
    expect(bulk).toContain('E=mc^2 -> energy formula');
    expect(() => validateTranslationTermsText(bulk)).not.toThrow();
    expect(parseTranslationTermsText(bulk)).toEqual(terms);
    expect(settings).toContain('setListTerms(glossarySaveFields().translationTerms)');
    expect(settings).toContain('glossaryTerms.map((term)');
    expect(draftFields).toContain('[...listTerms, { source: pendingSource, target: pendingTarget }]');
    expect(saveGlossary).toContain('const { translationTerms } = glossarySaveFields()');
  });

  it('rejects over-limit terms before normalization can discard data', () => {
    const exactLength = '🌏'.repeat(MAX_TRANSLATION_TERM_CHARS);
    expect(validateGlossaryTerms([{ source: exactLength, target: 'Earth' }])).toHaveLength(1);
    expect(() => validateTranslationTermsText(`${exactLength}x -> Earth`)).toThrow(/characters/);
    const overSize = Array.from({ length: MAX_TRANSLATION_TERMS }, (_, i) => ({
      source: `${i}${exactLength.slice(0, -6)}`,
      target: exactLength,
    }));
    expect(() => validateGlossaryTerms(overSize)).toThrow(/size limit/);
    expect(() => validateTranslationTermsText(
      Array.from({ length: MAX_TRANSLATION_TERMS + 1 }, (_, i) => `Term ${i} -> Target`).join('\n')
    )).toThrow(/Maximum/);
  });

  it('accepts plain mappings starting with the JSON marker and rejects malformed escaped mappings', () => {
    const bulk = '@json [options] -> JSON options\n@json [flags] = JSON flags';
    expect(() => validateTranslationTermsText(bulk)).not.toThrow();
    expect(parseTranslationTermsText(bulk)).toEqual([
      { source: '@json [options]', target: 'JSON options' },
      { source: '@json [flags]', target: 'JSON flags' },
    ]);
    expect(() => validateTranslationTermsText('@json [bad]')).toThrow(/Invalid @json glossary mapping/);
    expect(() => validateTranslationTermsText('@json [bad] ->')).toThrow(/Invalid @json glossary mapping/);
  });

  it.each([
    '@json ["ACME -> EU", "Acme EMEA"',
    '@json ["ACME = EU", "Acme EMEA"',
    '@json ["ACME -> EU", ""]',
  ])('does not split malformed escaped mappings on internal delimiters: %s', (row) => {
    expect(() => validateTranslationTermsText(row)).toThrow('Invalid @json glossary mapping.');
    expect(parseTranslationTermsText(`${row}\n@json ["ACME -> EU", "Acme Europe"]`)).toEqual([
      { source: 'ACME -> EU', target: 'Acme Europe' },
    ]);
  });

  it('uses persisted setup and does not close on unsaved Engine & Keys edits', () => {
    expect(saveGlossary).toContain("const isServer = persistedMode === 'server'");
    expect(saveGlossary).toMatch(/isServer \? !state\?\.serverOrigin : !state\?\.hasApiKey/);
    expect(saveGlossary).toContain('Save your connection in Engine & Keys before saving the glossary.');
    expect(saveGlossary).not.toMatch(/apiKey\.trim\(\)|serverOrigin\.trim\(\)/);
    expect(saveGlossary).toContain('if (!engineHasEditsRef.current) onOpenChange(false)');
    expect(settings).toMatch(/engineHasEdits = Boolean\([\s\S]*?engineSource !== persistedMode[\s\S]*?inworldApiKey\.trim\(\)[\s\S]*?ttsProvider !==/);
  });

  it('saves the Bulk edit without including a hidden List draft', () => {
    expect(draftFields).toContain("listHasPendingTerm = glossaryMode === 'list'");
    expect(draftFields).toMatch(/if \(glossaryMode === 'bulk'\) \{\s*validateTranslationTermsText\(translationTermsText\);\s*return \{ translationTerms: parseTranslationTermsText\(translationTermsText\) \};\s*\}/);
    expect(saveGlossary).not.toContain('pendingSource');
  });

  it('clears unadded rows on a mode switch and preserves legacy text when opening Bulk', () => {
    const legacySource = 'x'.repeat(MAX_TRANSLATION_TERM_CHARS + 1);
    const legacyText = formatTranslationTermsText([{ source: legacySource, target: 'Legacy' }]);
    expect(legacyText).toBe(`${legacySource} -> Legacy`);
    expect(() => validateTranslationTermsText(legacyText)).toThrow(/characters/);
    expect(changeGlossaryMode).toContain('setTranslationTermsText(formatTranslationTermsText(listTerms))');
    expect(changeGlossaryMode).toMatch(/if \(translationTermsText !== formatTranslationTermsText\(listTerms\)\) \{\s*validateTranslationTermsText\(translationTermsText\);\s*setListTerms\(glossaryTerms\)/);
    expect(changeGlossaryMode).toMatch(/setGlossaryMode\('list'\);\s*\}\s*setNewTermSource\(''\);\s*setNewTermTarget\(''\)/);
  });

  it('feeds the active glossary editor into both Engine & Keys saves without unadded List rows', () => {
    expect(saveEngine).not.toMatch(/glossarySaveFields|pendingSource|pendingTarget|newTermSource|newTermTarget/);
    expect(saveEngine).toMatch(/engineGlossarySaveFields\(\s*state\?\.translationTerms \?\? \[\],\s*listTerms,\s*glossaryMode === 'bulk' \? translationTermsText : undefined,/);
    for (const forServer of [true, false]) {
      expect(saveEngine.split(`forServer: ${forServer},`)[1]).toMatch(
        /^\s*\}\);\s*if \(!ok\) return;\s*if \(glossaryMode === 'bulk' && glossary\.translationTerms\) setListTerms\(glossary\.translationTerms\);/
      );
    }
  });

  it('includes first-time Bulk edits in the Engine & Keys payload', () => {
    expect(engineGlossarySaveFields([], [], 'ACME -> Acme Europe')).toEqual({
      translationTerms: [{ source: 'ACME', target: 'Acme Europe' }],
    });
  });

  it('uses the Bulk replacement after Clear all instead of sending an empty List', () => {
    const saved = [{ source: 'Old', target: 'Previous' }];
    expect(engineGlossarySaveFields(saved, [], 'New -> Replacement')).toEqual({
      translationTerms: [{ source: 'New', target: 'Replacement' }],
    });
    expect(engineGlossarySaveFields(saved, [], '')).toEqual({ translationTerms: [] });
  });

  it('omits untouched legacy glossary rows in both editor modes', () => {
    const legacy = [{ source: `A -> ${'x'.repeat(MAX_TRANSLATION_TERM_CHARS)}`, target: 'Legacy' }];
    const bulk = formatTranslationTermsText(legacy);
    expect(() => validateTranslationTermsText(bulk)).toThrow(/characters/);
    expect(engineGlossarySaveFields(legacy, legacy, bulk)).toEqual({});
    expect(engineGlossarySaveFields(legacy, [...legacy])).toEqual({});
    expect(() => engineGlossarySaveFields([], [], bulk)).toThrow(/characters/);
    expect(engineGlossarySaveFields(legacy, [{ source: 'New', target: 'Replacement' }])).toEqual({
      translationTerms: [{ source: 'New', target: 'Replacement' }],
    });
  });

  it('omits voice speed from Glossary Save but keeps it in both Engine & Keys saves', () => {
    expect(saveGlossary).toMatch(/controller\.saveCredentials\(\{\s*translationTerms,\s*forServer: isServer,\s*\}\)/);
    expect(saveEngine.match(/ttsSpeed: Number\(ttsSpeed\) \|\| 1\.15/g)).toHaveLength(2);
    expect(saveEngine.match(/\.\.\.glossary,/g)).toHaveLength(2);
  });
});
