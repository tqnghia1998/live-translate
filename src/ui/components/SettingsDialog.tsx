import React, { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Dialog,
  Flex,
  Grid,
  IconButton,
  Kbd,
  SegmentedControl,
  Select,
  Separator,
  Slider,
  Switch,
  Tabs,
  Text,
  TextArea,
  TextField,
} from '@radix-ui/themes';
import { ChevronDown, ChevronRight, ExternalLink, RotateCcw, Server, X } from 'lucide-react';
import {
  clampElevenLabsSpeed,
  ELEVENLABS_CONFIG,
  ELEVENLABS_MODELS,
  formatTranslationTermsText,
  GEMINI_CONFIG,
  GEMINI_VOICES,
  parseTranslationTermsText,
  type TranslationMode,
  type TtsProvider,
} from '../../config/constants';
import type { MediaController, UISnapshot } from '../mediaController';

interface SettingsDialogProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: 'controls' | 'engine' | 'usage';
  onTabChange: (tab: 'controls' | 'engine' | 'usage') => void;
  focusApiKeySeq: number;
  focusServerSeq?: number;
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.000';
  return usd < 1 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

function formatDurationShort(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export const SettingsDialog: React.FC<SettingsDialogProps> = ({
  controller,
  snapshot,
  open,
  onOpenChange,
  activeTab,
  onTabChange,
  focusApiKeySeq,
  focusServerSeq = 0,
}) => {
  const { state, usage, viewMode, captionsEnabled, preferredBgmVolumePct } = snapshot;

  const [engineSource, setEngineSource] = useState<'local' | 'server'>('local');
  const [serverOrigin, setServerOrigin] = useState('');
  const [serverToken, setServerToken] = useState('');
  const [serverError, setServerError] = useState('');
  const [translationMode, setTranslationMode] = useState<TranslationMode>('modular');
  const [apiKey, setApiKey] = useState('');
  const [cartesiaKey, setCartesiaKey] = useState('');
  const [elevenLabsKey, setElevenLabsKey] = useState('');
  const [elevenLabsBaseUrl, setElevenLabsBaseUrl] = useState<string>(ELEVENLABS_CONFIG.DEFAULT_BASE_URL);
  const [elevenLabsModel, setElevenLabsModel] = useState<string>(ELEVENLABS_CONFIG.DEFAULT_MODEL);
  const [elevenLabsVoiceId, setElevenLabsVoiceId] = useState('');
  const [showElevenAdvanced, setShowElevenAdvanced] = useState(false);
  const [geminiKey, setGeminiKey] = useState('');
  const [geminiBaseUrl, setGeminiBaseUrl] = useState<string>(GEMINI_CONFIG.DEFAULT_BASE_URL);
  const [geminiModel, setGeminiModel] = useState<string>(GEMINI_CONFIG.DEFAULT_MODEL);
  const [geminiVoice, setGeminiVoice] = useState<string>(GEMINI_CONFIG.DEFAULT_VOICE);
  const [showGeminiAdvanced, setShowGeminiAdvanced] = useState(false);
  const [ttsProvider, setTtsProvider] = useState<TtsProvider>('soniox');
  const [ttsSpeed, setTtsSpeed] = useState('1.15');
  const [translationTermsText, setTranslationTermsText] = useState('');
  const [showGlossary, setShowGlossary] = useState(false);
  const [saving, setSaving] = useState(false);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const serverOriginInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedApiKeySeqRef = useRef(0);
  const lastFocusedServerSeqRef = useRef(0);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;
      setServerToken('');
      setServerError('');
      return;
    }
    if (hydratedRef.current || !state) return;
    hydratedRef.current = true;
    setEngineSource(state.useServer ? 'server' : 'local');
    setServerOrigin(state.serverOrigin ?? '');
    setServerToken('');
    setServerError('');
    setTranslationMode(state.translationMode ?? 'modular');
    setTtsProvider(state.ttsProvider ?? 'soniox');
    const savedSpeed = state.ttsSpeed ?? 1.15;
    setTtsSpeed(String(savedSpeed));
    setApiKey('');
    setCartesiaKey('');
    setElevenLabsKey('');
    setElevenLabsBaseUrl(state.elevenLabsBaseUrl || ELEVENLABS_CONFIG.DEFAULT_BASE_URL);
    setElevenLabsModel(state.elevenLabsModel || ELEVENLABS_CONFIG.DEFAULT_MODEL);
    setElevenLabsVoiceId(state.elevenLabsVoiceId || '');
    setShowElevenAdvanced(false);
    setGeminiKey('');
    setGeminiBaseUrl(state.geminiBaseUrl || GEMINI_CONFIG.DEFAULT_BASE_URL);
    setGeminiModel(state.geminiModel || GEMINI_CONFIG.DEFAULT_MODEL);
    setGeminiVoice(state.geminiVoice || GEMINI_CONFIG.DEFAULT_VOICE);
    setShowGeminiAdvanced(false);
    setTranslationTermsText(formatTranslationTermsText(state.translationTerms));
    setShowGlossary(false);
    void controller.refreshUsage();
  }, [open, state, controller]);

  useEffect(() => {
    if (open && activeTab === 'engine' && focusApiKeySeq > lastFocusedApiKeySeqRef.current) {
      lastFocusedApiKeySeqRef.current = focusApiKeySeq;
      setEngineSource('local');
      const id = window.setTimeout(() => apiKeyInputRef.current?.focus(), 60);
      return () => window.clearTimeout(id);
    }
  }, [open, activeTab, focusApiKeySeq]);

  useEffect(() => {
    if (open && activeTab === 'engine' && focusServerSeq > lastFocusedServerSeqRef.current) {
      lastFocusedServerSeqRef.current = focusServerSeq;
      setEngineSource('server');
      const id = window.setTimeout(() => serverOriginInputRef.current?.focus(), 60);
      return () => window.clearTimeout(id);
    }
  }, [open, activeTab, focusServerSeq]);

  useEffect(() => {
    if (open && activeTab === 'usage') {
      void controller.refreshUsage();
    }
  }, [open, activeTab, controller]);

  const soundMode = state?.playback.removeVoiceOnly ? 'bgm' : 'mute';
  // Before the server reports a provider, activeTtsProvider can still reflect local settings.
  const serverProvider = state?.useServer &&
    (state.connectionState === 'connected' || state.connectionState === 'reconnecting')
    ? state.activeTtsProvider
    : undefined;
  const activeGemini = (state?.useServer
    ? serverProvider
    : state?.activeTtsProvider ?? state?.translationMode) === 'gemini-sts';
  const canEditGlossary = !state?.useServer && translationMode === 'modular';
  const isElevenLabs = (state?.useServer ? serverProvider : ttsProvider) === 'elevenlabs';
  const effectiveTtsSpeed = isElevenLabs ? String(clampElevenLabsSpeed(Number(ttsSpeed))) : ttsSpeed;
  const speedPresets = ['1', '1.15', isElevenLabs ? String(ELEVENLABS_CONFIG.MAX_TTS_SPEED) : '1.3'];

  const handleSaveEngine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setServerError('');
    const prevUseServer = Boolean(state?.useServer);
    const wantsServer = engineSource === 'server';
    const switchingSource = wantsServer !== prevUseServer;

    if (switchingSource && state?.running) {
      setServerError(
        wantsServer
          ? 'Stop translation before switching to Translation Server.'
          : 'Stop translation before switching to Own API Keys.'
      );
      return;
    }

    setSaving(true);
    try {
      if (wantsServer) {
        const trimmedOrigin = serverOrigin.trim();
        const normalizedOrigin = trimmedOrigin.replace(/\/+$/, '');
        const savedOrigin = (state?.serverOrigin ?? '').replace(/\/+$/, '');
        const trimmedToken = serverToken.trim();
        const serverChanged =
          !prevUseServer ||
          normalizedOrigin !== savedOrigin ||
          trimmedToken.length > 0;

        if (serverChanged) {
          if (!trimmedOrigin) {
            setServerError('Enter the translation server address.');
            serverOriginInputRef.current?.focus();
            return;
          }
          if (!trimmedToken && normalizedOrigin !== savedOrigin) {
            setServerError('Enter the access token for this translation server.');
            return;
          }
          await controller.setTranslationServer({
            origin: trimmedOrigin,
            token: trimmedToken,
            enabled: true,
          });
          setServerToken('');
        }

        if (prevUseServer && serverProvider !== 'gemini-sts') {
          const ok = await controller.saveCredentials({
            translationMode,
            ttsProvider,
            ttsSpeed: Number(ttsSpeed) || 1.15,
          });
          if (!ok) return;
        }
        onOpenChange(false);
        return;
      }

      if (prevUseServer) {
        if (translationMode === 'gemini-sts') {
          if (!geminiKey.trim() && !state?.hasGeminiKey) {
            setServerError('Enter your Gemini API key to switch to Own API Keys.');
            apiKeyInputRef.current?.focus();
            return;
          }
        } else {
          if (!apiKey.trim() && !state?.hasApiKey) {
            setServerError('Enter your Soniox API key to switch to Own API Keys.');
            apiKeyInputRef.current?.focus();
            return;
          }
          if (ttsProvider === 'cartesia' && !cartesiaKey.trim() && !state?.hasCartesiaKey) {
            setServerError('Enter your Cartesia API key or choose Soniox voice output.');
            return;
          }
          if (ttsProvider === 'elevenlabs' && !elevenLabsKey.trim() && !state?.hasElevenLabsKey) {
            setServerError('Enter your ElevenLabs API key or choose Soniox voice output.');
            return;
          }
        }
      }

      const ok = await controller.saveCredentials({
        translationMode,
        apiKey,
        ttsProvider,
        cartesiaApiKey: cartesiaKey,
        elevenLabsApiKey: elevenLabsKey,
        elevenLabsBaseUrl,
        elevenLabsModel,
        elevenLabsVoiceId,
        geminiApiKey: geminiKey,
        geminiBaseUrl,
        geminiModel,
        geminiVoice,
        ttsSpeed: Number(ttsSpeed) || 1.15,
        ...(canEditGlossary ? { translationTerms: parseTranslationTermsText(translationTermsText) } : {}),
      });
      if (!ok) return;

      if (prevUseServer) {
        await controller.setTranslationServer({
          origin: state?.serverOrigin ?? '',
          token: '',
          enabled: false,
        });
      }

      setApiKey('');
      setCartesiaKey('');
      setElevenLabsKey('');
      setGeminiKey('');
      onOpenChange(false);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const renderSwitchRow = (
    label: string,
    hint: string,
    checked: boolean,
    onCheckedChange: (next: boolean) => void
  ) => (
    <Flex align="center" justify="between" gap="4">
      <Flex direction="column" gap="1">
        <Text size="2" weight="medium">
          {label}
        </Text>
        <Text size="1" color="gray">
          {hint}
        </Text>
      </Flex>
      <Switch checked={checked} onCheckedChange={onCheckedChange} style={{ cursor: 'pointer' }} />
    </Flex>
  );

  const renderVoiceSpeed = (label: string) => (
    <Flex align="center" justify="between" gap="3" pt="1">
      <Text size="2" weight="medium">
        {label}
      </Text>
      <SegmentedControl.Root
        size="1"
        aria-label={label}
        value={effectiveTtsSpeed}
        onValueChange={setTtsSpeed}
      >
        {!speedPresets.includes(effectiveTtsSpeed) && (
          <SegmentedControl.Item value={effectiveTtsSpeed} style={{ cursor: 'pointer' }}>
            {effectiveTtsSpeed}x
          </SegmentedControl.Item>
        )}
        {speedPresets.map((speed) => (
          <SegmentedControl.Item key={speed} value={speed} style={{ cursor: 'pointer' }}>
            {speed === '1' ? '1.0' : speed}x
          </SegmentedControl.Item>
        ))}
      </SegmentedControl.Root>
    </Flex>
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="460px" className="no-drag">
        <Flex align="center" justify="between" mb="3">
          <Flex align="center" gap="2">
            <Dialog.Title mb="0" size="4">
              Settings
            </Dialog.Title>
            {state?.providerLabel && (
              <Badge size="1" variant="soft" color="teal">
                {state.providerLabel}
              </Badge>
            )}
          </Flex>
          <Dialog.Close>
            <IconButton
              size="1"
              variant="ghost"
              color="gray"
              aria-label="Close settings"
              style={{ cursor: 'pointer' }}
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </IconButton>
          </Dialog.Close>
        </Flex>

        <Tabs.Root
          value={activeTab}
          onValueChange={(val) => onTabChange(val as 'controls' | 'engine' | 'usage')}
        >
          <Tabs.List mb="4">
            <Tabs.Trigger value="controls" style={{ cursor: 'pointer' }}>
              Audio &amp; View
            </Tabs.Trigger>
            <Tabs.Trigger value="engine" style={{ cursor: 'pointer' }}>
              Engine &amp; Keys
            </Tabs.Trigger>
            <Tabs.Trigger value="usage" style={{ cursor: 'pointer' }}>
              Usage
            </Tabs.Trigger>
          </Tabs.List>

          {/* Tab 1: Audio & View */}
          <Tabs.Content value="controls">
            <Flex direction="column" gap="4">
              <Flex direction="column" gap="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Original Audio
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    value={soundMode}
                    onValueChange={(val) => {
                      if (val === 'bgm' || val === 'mute') {
                        void controller.setSoundMode(val);
                      }
                    }}
                  >
                    <SegmentedControl.Item value="bgm" style={{ cursor: 'pointer' }}>
                      Keep BGM
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="mute" style={{ cursor: 'pointer' }}>
                      Mute
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>
                <Text size="1" color="gray">
                  {soundMode === 'bgm'
                    ? 'AI removes original speech while preserving music and background sound.'
                    : 'Mutes the captured app completely so only translated speech plays.'}
                </Text>
              </Flex>

              <Flex direction="column" gap="2" style={{ opacity: soundMode === 'bgm' ? 1 : 0.45 }}>
                <Flex align="center" justify="between">
                  <Text size="2" weight="medium">
                    Background Volume
                  </Text>
                  <Text size="1" color="gray" className="tabular-nums">
                    {preferredBgmVolumePct}%
                  </Text>
                </Flex>
                <Slider
                  size="1"
                  min={10}
                  max={100}
                  step={1}
                  disabled={soundMode !== 'bgm'}
                  value={[preferredBgmVolumePct]}
                  onValueChange={([val]) => controller.setBgmVolumePct(val)}
                />
              </Flex>

              <Separator size="4" />

              <Flex direction="column" gap="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Display Mode
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    value={viewMode}
                    onValueChange={(val) => {
                      if (val === 'cinema' || val === 'sticky' || val === 'audio') {
                        if (val === 'sticky') onOpenChange(false);
                        void controller.setViewMode(val);
                      }
                    }}
                  >
                    <SegmentedControl.Item value="cinema" style={{ cursor: 'pointer' }}>
                      Cinema
                    </SegmentedControl.Item>
                    {state?.platform === 'darwin' && (
                      <SegmentedControl.Item value="sticky" style={{ cursor: 'pointer' }}>
                        Stick to Video
                      </SegmentedControl.Item>
                    )}
                    <SegmentedControl.Item value="audio" style={{ cursor: 'pointer' }}>
                      Audio Only
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>
                <Text size="1" color="gray">
                  {viewMode === 'sticky'
                    ? 'Pins a click-through video overlay onto Chrome/Edge players with hover controls inside the video.'
                    : viewMode === 'cinema'
                      ? 'Shows lip-synced delayed video inside the Live Translator window.'
                      : 'Compact audio and captions view without delayed video relay.'}
                </Text>
              </Flex>

              <Flex direction="column" gap="3">
                {renderSwitchRow(
                  'Live Captions',
                  'Display source and translated subtitles on stage',
                  captionsEnabled,
                  (checked) => controller.setCaptionsEnabled(checked)
                )}
                {renderSwitchRow(
                  'Voice Output',
                  'Speak translated audio aloud in real time',
                  state?.playback.playTranslatedVoice !== false,
                  (checked) => void controller.setPlayTranslatedVoice(checked)
                )}
                {!activeGemini && renderSwitchRow(
                  'Multi-Speaker Voices',
                  'Detect speakers and assign pitch-matched voices',
                  state?.multiSpeakerVoices !== false,
                  (checked) => void controller.setMultiSpeakerVoices(checked)
                )}
                {renderSwitchRow(
                  'Always on Top',
                  'Keep Live Translator floating above other windows',
                  Boolean(state?.pinned),
                  () => void controller.togglePin()
                )}
              </Flex>

              <Separator size="4" />

              <Flex align="center" justify="between">
                <Flex align="center" gap="3">
                  <Text size="1" color="gray">
                    <Kbd size="1">⌘⇧T</Kbd> Start / Stop
                  </Text>
                  <Text size="1" color="gray">
                    <Kbd size="1">⌘⇧M</Kbd> Mute / BGM
                  </Text>
                  {state?.platform === 'darwin' && (
                    <Text size="1" color="gray">
                      <Kbd size="1">⌘⇧O</Kbd> Stick
                    </Text>
                  )}
                </Flex>
              </Flex>
            </Flex>
          </Tabs.Content>

          {/* Tab 2: Engine & Keys */}
          <Tabs.Content value="engine">
            <form onSubmit={(e) => void handleSaveEngine(e)}>
              <Flex direction="column" gap="3">
                <Flex direction="column" gap="1">
                  <Flex align="center" justify="between" gap="3">
                    <Text size="2" weight="medium">
                      Connection
                    </Text>
                    <SegmentedControl.Root
                      size="1"
                      aria-label="Translation connection source"
                      value={engineSource}
                      onValueChange={(val) => {
                        setServerError('');
                        setEngineSource(val === 'server' ? 'server' : 'local');
                      }}
                    >
                      <SegmentedControl.Item value="server" style={{ cursor: 'pointer' }}>
                        Translation Server
                      </SegmentedControl.Item>
                      <SegmentedControl.Item value="local" style={{ cursor: 'pointer' }}>
                        Own API Keys
                      </SegmentedControl.Item>
                    </SegmentedControl.Root>
                  </Flex>
                  <Text size="1" color="gray">
                    {engineSource === 'server'
                      ? 'Connect to a shared translation server — no personal API keys needed.'
                      : 'Translate directly using your own Soniox or Gemini credentials.'}
                  </Text>
                </Flex>

                {engineSource === 'server' ? (
                  <Card size="1" variant="surface">
                    <Flex direction="column" gap="3">
                      <Flex align="center" justify="between" gap="2">
                        <Flex align="center" gap="2">
                          <Server size={14} strokeWidth={1.75} aria-hidden="true" />
                          <Text size="2" weight="medium">
                            Translation Server
                          </Text>
                        </Flex>
                        {state?.serverOrigin && (
                          <Badge size="1" variant="soft" color={state.useServer ? 'teal' : 'gray'}>
                            {state.useServer ? 'Active' : 'Saved'}
                          </Badge>
                        )}
                      </Flex>

                      <Flex direction="column" gap="1">
                        <Text as="label" size="1" color="gray" htmlFor="settings-server-origin">
                          Server address
                        </Text>
                        <TextField.Root
                          ref={serverOriginInputRef}
                          id="settings-server-origin"
                          type="url"
                          autoComplete="off"
                          placeholder="https://translate.example.com"
                          value={serverOrigin}
                          onChange={(e) => {
                            setServerError('');
                            setServerOrigin(e.target.value);
                          }}
                        />
                      </Flex>

                      <Flex direction="column" gap="1">
                        <Text as="label" size="1" color="gray" htmlFor="settings-server-token">
                          Access token
                        </Text>
                        <TextField.Root
                          id="settings-server-token"
                          type="password"
                          autoComplete="off"
                          placeholder={
                            state?.serverOrigin
                              ? '•••••••• (saved — enter new token to replace)'
                              : 'Enter access token'
                          }
                          value={serverToken}
                          onChange={(e) => {
                            setServerError('');
                            setServerToken(e.target.value);
                          }}
                        />
                      </Flex>

                      <Text size="1" color="gray">
                        Shared rooms also use this server.
                      </Text>
                    </Flex>
                  </Card>
                ) : (
                  <>
                    <Flex direction="column" gap="1">
                      <Flex align="center" justify="between" gap="3">
                        <Text size="2" weight="medium">
                          Pipeline Mode
                        </Text>
                        <SegmentedControl.Root
                          size="1"
                          value={translationMode}
                          onValueChange={(val) =>
                            setTranslationMode(val === 'gemini-sts' ? 'gemini-sts' : 'modular')
                          }
                        >
                          <SegmentedControl.Item value="modular" style={{ cursor: 'pointer' }}>
                            STT + Voice
                          </SegmentedControl.Item>
                          <SegmentedControl.Item value="gemini-sts" style={{ cursor: 'pointer' }}>
                            Gemini Live STS
                          </SegmentedControl.Item>
                        </SegmentedControl.Root>
                      </Flex>
                      <Text size="1" color="gray">
                        {translationMode === 'gemini-sts'
                          ? 'Direct end-to-end speech-to-speech translation via Gemini Live API.'
                          : 'Soniox real-time translation paired with your choice of voice engine.'}
                      </Text>
                    </Flex>

                {translationMode === 'modular' ? (
                  <>
                    <Card size="1" variant="surface">
                      <Flex direction="column" gap="2">
                        <Flex align="center" justify="between" gap="2">
                          <Flex align="center" gap="2">
                            <Text size="2" weight="medium">
                              Speech &amp; Translation
                            </Text>
                            <Badge size="1" variant="soft" color="gray">
                              Soniox · stt-rt-v6
                            </Badge>
                          </Flex>
                          {state?.hasApiKey && (
                            <Badge size="1" variant="soft" color="teal">
                              Saved
                            </Badge>
                          )}
                        </Flex>
                        <TextField.Root
                          ref={apiKeyInputRef}
                          id="soniox-api-key"
                          type="password"
                          autoComplete="off"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={
                            state?.hasApiKey
                              ? '•••••••• (saved — enter new key to replace)'
                              : 'Enter SONIOX_API_KEY'
                          }
                        />
                        {canEditGlossary ? (() => {
                          const parsedCount = parseTranslationTermsText(translationTermsText).length;
                          return (
                            <Flex direction="column" gap="2">
                              <Button
                                type="button"
                                size="1"
                                variant="ghost"
                                color="gray"
                                onClick={() => setShowGlossary((v) => !v)}
                                style={{ alignSelf: 'flex-start', cursor: 'pointer' }}
                              >
                                {showGlossary ? (
                                  <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                                )}
                                <span>
                                  {parsedCount > 0
                                    ? `Glossary (${parsedCount} ${parsedCount === 1 ? 'term' : 'terms'})`
                                    : 'Glossary (optional)'}
                                </span>
                              </Button>

                              {showGlossary && (
                                <Flex direction="column" gap="1">
                                  <Text as="label" size="1" color="gray" htmlFor="soniox-translation-terms">
                                    Translation terms (<Code size="1">source -&gt; target</Code>, one per line)
                                  </Text>
                                  <TextArea
                                    id="soniox-translation-terms"
                                    size="1"
                                    rows={3}
                                    value={translationTermsText}
                                    onChange={(e) => setTranslationTermsText(e.target.value)}
                                    placeholder={'熔断 -> circuit breaking\n限流 -> rate limiting'}
                                    style={{ resize: 'vertical' }}
                                  />
                                  <Text size="1" color="gray">
                                    Applies to local STT + Voice only.
                                  </Text>
                                </Flex>
                              )}
                            </Flex>
                          );
                        })() : (
                          <Text size="1" color="gray">Glossary is available only in local STT + Voice mode.</Text>
                        )}
                      </Flex>
                    </Card>

                    <Card size="1" variant="surface">
                      <Flex direction="column" gap="3">
                        <Flex align="center" justify="between" gap="2">
                          <Text size="2" weight="medium">
                            Voice Output
                          </Text>
                          {((ttsProvider === 'soniox' && state?.hasApiKey) ||
                            (ttsProvider === 'cartesia' && state?.hasCartesiaKey) ||
                            (ttsProvider === 'elevenlabs' && state?.hasElevenLabsKey)) && (
                            <Badge size="1" variant="soft" color="teal">
                              Saved
                            </Badge>
                          )}
                        </Flex>

                        <SegmentedControl.Root
                          size="1"
                          value={ttsProvider}
                          onValueChange={(val) => {
                            if (val === 'soniox' || val === 'cartesia' || val === 'elevenlabs') {
                              setTtsProvider(val);
                            }
                          }}
                          style={{ width: '100%' }}
                        >
                          <SegmentedControl.Item value="soniox" style={{ cursor: 'pointer' }}>
                            Soniox
                          </SegmentedControl.Item>
                          <SegmentedControl.Item value="cartesia" style={{ cursor: 'pointer' }}>
                            Cartesia
                          </SegmentedControl.Item>
                          <SegmentedControl.Item value="elevenlabs" style={{ cursor: 'pointer' }}>
                            ElevenLabs
                          </SegmentedControl.Item>
                        </SegmentedControl.Root>

                        {ttsProvider === 'soniox' && (
                          <Text size="1" color="gray">
                            Uses your Soniox API key above (<Code size="1">tts-rt-v2</Code>).
                          </Text>
                        )}

                        {ttsProvider === 'cartesia' && (
                          <Flex direction="column" gap="1">
                            <Text as="label" size="1" color="gray" htmlFor="cartesia-api-key">
                              Cartesia API Key (<Code size="1">sonic-3.6</Code>)
                            </Text>
                            <TextField.Root
                              id="cartesia-api-key"
                              type="password"
                              autoComplete="off"
                              value={cartesiaKey}
                              onChange={(e) => setCartesiaKey(e.target.value)}
                              placeholder={
                                state?.hasCartesiaKey
                                  ? '•••••••• (saved — enter new key to replace)'
                                  : 'Enter CARTESIA_API_KEY'
                              }
                            />
                          </Flex>
                        )}

                        {ttsProvider === 'elevenlabs' && (
                          <Flex direction="column" gap="2">
                            <Flex direction="column" gap="1">
                              <Text as="label" size="1" color="gray" htmlFor="elevenlabs-api-key">
                                ElevenLabs API Key
                              </Text>
                              <TextField.Root
                                id="elevenlabs-api-key"
                                type="password"
                                autoComplete="off"
                                value={elevenLabsKey}
                                onChange={(e) => setElevenLabsKey(e.target.value)}
                                placeholder={
                                  state?.hasElevenLabsKey
                                    ? '•••••••• (saved — enter new key to replace)'
                                    : 'Enter ELEVENLABS_API_KEY'
                                }
                              />
                            </Flex>

                            <Flex direction="column" gap="1">
                              <Text as="label" size="1" color="gray" htmlFor="elevenlabs-base-url">
                                API Base URL
                              </Text>
                              <TextField.Root
                                id="elevenlabs-base-url"
                                type="url"
                                autoComplete="off"
                                value={elevenLabsBaseUrl}
                                onChange={(e) => setElevenLabsBaseUrl(e.target.value)}
                                placeholder={ELEVENLABS_CONFIG.DEFAULT_BASE_URL}
                              />
                            </Flex>

                            <Button
                              type="button"
                              size="1"
                              variant="ghost"
                              color="gray"
                              onClick={() => setShowElevenAdvanced((v) => !v)}
                              style={{ alignSelf: 'flex-start', cursor: 'pointer' }}
                            >
                              {showElevenAdvanced ? (
                                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                              )}
                              <span>Advanced (Model &amp; Voice ID)</span>
                            </Button>

                            {showElevenAdvanced && (
                              <Flex direction="column" gap="2">
                                <Flex align="center" justify="between" gap="3">
                                  <Text id="elevenlabs-model-label" size="1" color="gray">
                                    Model
                                  </Text>
                                  <Select.Root
                                    size="1"
                                    value={elevenLabsModel}
                                    onValueChange={setElevenLabsModel}
                                  >
                                    <Select.Trigger aria-labelledby="elevenlabs-model-label" variant="soft" color="gray" />
                                    <Select.Content>
                                      {ELEVENLABS_MODELS.map((m) => (
                                        <Select.Item key={m.id} value={m.id}>
                                          {m.label}
                                        </Select.Item>
                                      ))}
                                    </Select.Content>
                                  </Select.Root>
                                </Flex>

                                <Flex direction="column" gap="1">
                                  <Text as="label" size="1" color="gray" htmlFor="elevenlabs-voice-id">
                                    Default Voice ID (optional)
                                  </Text>
                                  <TextField.Root
                                    id="elevenlabs-voice-id"
                                    type="text"
                                    autoComplete="off"
                                    value={elevenLabsVoiceId}
                                    onChange={(e) => setElevenLabsVoiceId(e.target.value)}
                                    placeholder={ELEVENLABS_CONFIG.DEFAULT_VOICE_ID}
                                  />
                                </Flex>
                              </Flex>
                            )}
                          </Flex>
                        )}

                        {!state?.useServer && renderVoiceSpeed('Voice Speed')}
                      </Flex>
                    </Card>
                  </>
                ) : (
                  <Card size="1" variant="surface">
                    <Flex direction="column" gap="3">
                      <Flex align="center" justify="between" gap="2">
                        <Flex align="center" gap="2">
                          <Text size="2" weight="medium">
                            Gemini Live API
                          </Text>
                          <Badge size="1" variant="soft" color="teal">
                            Speech-to-Speech
                          </Badge>
                        </Flex>
                        {state?.hasGeminiKey && (
                          <Badge size="1" variant="soft" color="teal">
                            Saved
                          </Badge>
                        )}
                      </Flex>

                      <Flex direction="column" gap="1">
                        <Text as="label" size="1" color="gray" htmlFor="gemini-api-key">
                          Gemini API Key
                        </Text>
                        <TextField.Root
                          ref={apiKeyInputRef}
                          id="gemini-api-key"
                          type="password"
                          autoComplete="off"
                          value={geminiKey}
                          onChange={(e) => setGeminiKey(e.target.value)}
                          placeholder={
                            state?.hasGeminiKey
                              ? '•••••••• (saved — enter new key to replace)'
                              : 'Enter GEMINI_API_KEY'
                          }
                        />
                      </Flex>

                      <Flex align="center" justify="between" gap="3">
                        <Text id="gemini-voice-label" size="2" weight="medium">
                          Voice
                        </Text>
                        <Select.Root size="1" value={geminiVoice} onValueChange={setGeminiVoice}>
                          <Select.Trigger aria-labelledby="gemini-voice-label" variant="soft" color="gray" />
                          <Select.Content>
                            {GEMINI_VOICES.map((v) => (
                              <Select.Item key={v} value={v}>
                                {v}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                      </Flex>

                      <Button
                        type="button"
                        size="1"
                        variant="ghost"
                        color="gray"
                        onClick={() => setShowGeminiAdvanced((v) => !v)}
                        style={{ alignSelf: 'flex-start', cursor: 'pointer' }}
                      >
                        {showGeminiAdvanced ? (
                          <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                        )}
                        <span>Advanced (Model &amp; Base URL)</span>
                      </Button>

                      {showGeminiAdvanced && (
                        <Flex direction="column" gap="2">
                          <Flex direction="column" gap="1">
                            <Text as="label" size="1" color="gray" htmlFor="gemini-model">
                              Live Model
                            </Text>
                            <TextField.Root
                              id="gemini-model"
                              type="text"
                              autoComplete="off"
                              value={geminiModel}
                              onChange={(e) => setGeminiModel(e.target.value)}
                              placeholder={GEMINI_CONFIG.DEFAULT_MODEL}
                            />
                          </Flex>
                          <Flex direction="column" gap="1">
                            <Text as="label" size="1" color="gray" htmlFor="gemini-base-url">
                              API Base URL
                            </Text>
                            <TextField.Root
                              id="gemini-base-url"
                              type="url"
                              autoComplete="off"
                              value={geminiBaseUrl}
                              onChange={(e) => setGeminiBaseUrl(e.target.value)}
                              placeholder={GEMINI_CONFIG.DEFAULT_BASE_URL}
                            />
                          </Flex>
                        </Flex>
                      )}
                    </Flex>
                  </Card>
                )}
                  </>
                )}

                {state?.useServer && serverProvider !== 'gemini-sts' && (
                  <Card size="1" variant="surface">
                    {renderVoiceSpeed(serverProvider ? 'Server Voice Speed' : 'Preferred Server Voice Speed')}
                  </Card>
                )}

                {serverError && (
                  <Callout.Root size="1" color="red" variant="soft">
                    <Callout.Text>{serverError}</Callout.Text>
                  </Callout.Root>
                )}

                <Separator size="4" />

                <Flex justify="end" gap="2">
                  <Dialog.Close>
                    <Button variant="soft" color="gray" type="button" style={{ cursor: 'pointer' }}>
                      Cancel
                    </Button>
                  </Dialog.Close>
                  <Button
                    variant="solid"
                    color="teal"
                    type="submit"
                    disabled={saving}
                    style={{ cursor: 'pointer' }}
                  >
                    {saving ? 'Saving…' : 'Save Changes'}
                  </Button>
                </Flex>
              </Flex>
            </form>
          </Tabs.Content>

          {/* Tab 3: Usage & Estimated Cost */}
          <Tabs.Content value="usage">
            <Flex direction="column" gap="4">
              <Grid columns="3" gap="3">
                {[
                  { label: 'Session', bucket: usage?.session },
                  { label: 'Today', bucket: usage?.today },
                  { label: 'All-Time', bucket: usage?.allTime },
                ].map(({ label, bucket }) => (
                  <Card key={label} size="1" variant="surface">
                    <Flex direction="column" gap="1">
                      <Text size="1" color="gray">
                        {label}
                      </Text>
                      <Text size="4" weight="bold" className="tabular-nums">
                        {formatUsd(bucket?.estimatedCostUsd ?? 0)}
                      </Text>
                      <Text size="1" color="gray" className="tabular-nums">
                        {formatDurationShort(bucket?.inputAudioSec ?? 0)} in ·{' '}
                        {formatDurationShort(bucket?.outputAudioSec ?? 0)} out
                      </Text>
                    </Flex>
                  </Card>
                ))}
              </Grid>

              <Box>
                <Text size="1" color="gray">
                  Estimated from <Code size="1">stt-rt-v6</Code> (~$0.18/hr) +{' '}
                  <Code size="1">tts-rt-v2</Code> (~$0.60/hr).
                </Text>
              </Box>

              <Separator size="4" />

              <Flex align="center" justify="between">
                <Button
                  size="2"
                  variant="soft"
                  color="gray"
                  type="button"
                  onClick={() => void controller.resetUsage()}
                  style={{ cursor: 'pointer' }}
                >
                  <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                  Reset
                </Button>
                <Button
                  size="2"
                  variant="solid"
                  color="teal"
                  type="button"
                  onClick={() => controller.openBillingPage()}
                  style={{ cursor: 'pointer' }}
                >
                  <span>Soniox Console</span>
                  <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
                </Button>
              </Flex>
            </Flex>
          </Tabs.Content>
        </Tabs.Root>
      </Dialog.Content>
    </Dialog.Root>
  );
};
