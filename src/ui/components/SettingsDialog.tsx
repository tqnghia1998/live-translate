import React, { useEffect, useRef, useState } from 'react';
import {
  AlertDialog,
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
  Spinner,
  Switch,
  Tabs,
  Text,
  TextArea,
  TextField,
  Tooltip,
} from '@radix-ui/themes';
import { AlertTriangle, ChevronDown, ChevronRight, Copy, ExternalLink, Minus, Plus, RotateCcw, Server, Users, X } from 'lucide-react';
import {
  formatTranslationTermsText,
  isSupportedLanguage,
  parseTranslationTermsText,
  SUPPORTED_LANGUAGES,
  type SupportedLanguage,
} from '../../config/constants';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  AUDIO_SYNC_OFFSET_STEP_MS,
  formatAudioSyncOffset,
} from '../lipSyncMath';
import type { EngineMode } from '../../preload';
import type { MediaController, UISnapshot } from '../mediaController';
import { LANG_DISPLAY_NAMES } from '../mediaController';

interface SettingsDialogProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: 'controls' | 'engine' | 'usage';
  onTabChange: (tab: 'controls' | 'engine' | 'usage') => void;
  focusApiKeySeq: number;
  focusServerSeq?: number;
  focusRoomSeq?: number;
}

function previewRoomInvite(input: string): {
  host: string;
  language: SupportedLanguage;
} | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    const isLoopbackHttp =
      url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || (url.protocol !== 'https:' && !isLoopbackHttp)) {
      return null;
    }
    const parts = new URLSearchParams(url.hash.slice(1));
    const room = parts.get('room') ?? '';
    const language = parts.get('language');
    const token = parts.get('token') ?? '';
    const role = parts.get('role') ?? 'listen';
    if (
      !/^[\w-]{16,64}$/.test(room) ||
      !/^[\w-]{22,128}$/.test(token) ||
      !isSupportedLanguage(language) ||
      role !== 'listen'
    ) {
      return null;
    }
    return { host: url.host, language };
  } catch {
    return null;
  }
}

const ALL_LANGUAGES: SupportedLanguage[] = SUPPORTED_LANGUAGES.map((l) => l.code);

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
  focusRoomSeq = 0,
}) => {
  const { state, usage, roomState, viewMode, captionsEnabled, preferredBgmVolumePct, audioSyncOffsetMs } = snapshot;

  const [engineSource, setEngineSource] = useState<EngineMode>('local');
  const [roomInvite, setRoomInvite] = useState('');
  const [shareRoomLang, setShareRoomLang] = useState<SupportedLanguage>('en');
  const [roomActionBusy, setRoomActionBusy] = useState(false);
  const [serverOrigin, setServerOrigin] = useState('');
  const [serverToken, setServerToken] = useState('');
  const [serverError, setServerError] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [ttsSpeed, setTtsSpeed] = useState('1.15');
  const [translationTermsText, setTranslationTermsText] = useState('');
  const [showGlossary, setShowGlossary] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmResetUsage, setConfirmResetUsage] = useState(false);
  const [resettingUsage, setResettingUsage] = useState(false);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const serverOriginInputRef = useRef<HTMLInputElement | null>(null);
  const roomInviteInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedApiKeySeqRef = useRef(0);
  const lastFocusedServerSeqRef = useRef(0);
  const lastFocusedRoomSeqRef = useRef(0);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;
      setApiKey('');
      setServerToken('');
      setRoomInvite('');
      setServerError('');
      return;
    }
    if (hydratedRef.current || !state) return;
    hydratedRef.current = true;
    setEngineSource(state.engineMode ?? (state.useServer ? 'server' : 'local'));
    setRoomInvite('');
    setShareRoomLang(roomState?.ownedLanguage ?? state.targetLanguage ?? 'en');
    setServerOrigin(state.serverOrigin ?? '');
    setServerToken('');
    setServerError('');
    const savedSpeed = state.ttsSpeed ?? 1.15;
    setTtsSpeed(String(savedSpeed));
    setApiKey('');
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
    if (open && activeTab === 'engine' && focusRoomSeq > lastFocusedRoomSeqRef.current) {
      lastFocusedRoomSeqRef.current = focusRoomSeq;
      setEngineSource('room');
      const id = window.setTimeout(() => roomInviteInputRef.current?.focus(), 60);
      return () => window.clearTimeout(id);
    }
  }, [open, activeTab, focusRoomSeq]);

  useEffect(() => {
    if (open && activeTab === 'usage') {
      void controller.refreshUsage();
    }
  }, [open, activeTab, controller]);

  const soundMode = state?.playback.removeVoiceOnly ? 'bgm' : 'mute';
  const serverConnected = Boolean(
    state?.useServer &&
    (state.connectionState === 'connected' || state.connectionState === 'reconnecting')
  );
  const canEditGlossary = engineSource === 'local';
  const hostingConflict = Boolean(roomState?.hasOwnedRoom && engineSource !== 'server');
  const speedPresets = ['1', '1.15', '1.3'];

  const handleSaveEngine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setServerError('');
    const prevMode: EngineMode = state?.engineMode ?? (state?.useServer ? 'server' : 'local');
    const prevUseServer = prevMode === 'server';
    const switchingSource = engineSource !== prevMode;

    if (hostingConflict) {
      setServerError('End your active room before switching connection mode.');
      return;
    }

    if (switchingSource && state?.running) {
      setServerError(
        engineSource === 'room'
          ? 'Stop translation before switching to Shared Audio.'
          : engineSource === 'server'
            ? 'Stop translation before switching to Translation Server.'
            : 'Stop translation before switching to Own API Keys.'
      );
      return;
    }

    setSaving(true);
    try {
      if (engineSource === 'room') {
        const trimmedInvite = roomInvite.trim();
        if (!trimmedInvite && !state?.roomInviteConfigured) {
          setServerError('Paste a room invite link to join shared audio.');
          roomInviteInputRef.current?.focus();
          return;
        }
        if (trimmedInvite && !previewRoomInvite(trimmedInvite)) {
          setServerError('Invalid room invite link.');
          roomInviteInputRef.current?.focus();
          return;
        }
        await controller.setRoomInvite({
          invite: trimmedInvite || undefined,
          enabled: true,
        });
        setRoomInvite('');
        onOpenChange(false);
        return;
      }

      if (engineSource === 'server') {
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

        const ok = await controller.saveCredentials({
          ttsSpeed: Number(ttsSpeed) || 1.15,
          forServer: true,
        });
        if (!ok) return;
        onOpenChange(false);
        return;
      }

      if (!apiKey.trim() && !state?.hasApiKey) {
        setServerError('Enter your Soniox API key to use Own API Keys.');
        apiKeyInputRef.current?.focus();
        return;
      }

      if (prevMode === 'server') {
        await controller.setTranslationServer({
          origin: state?.serverOrigin ?? '',
          token: '',
          enabled: false,
        });
      } else if (prevMode === 'room') {
        await controller.setRoomInvite({ enabled: false });
      }

      const ok = await controller.saveCredentials({
        apiKey,
        ttsSpeed: Number(ttsSpeed) || 1.15,
        translationTerms: parseTranslationTermsText(translationTermsText),
        forServer: false,
      });
      if (!ok) return;

      setApiKey('');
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
      <Tooltip content={hint}>
        <Text size="2" weight="medium" style={{ cursor: 'default' }}>
          {label}
        </Text>
      </Tooltip>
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
        value={ttsSpeed}
        onValueChange={setTtsSpeed}
      >
        {!speedPresets.includes(ttsSpeed) && (
          <SegmentedControl.Item value={ttsSpeed} style={{ cursor: 'pointer' }}>
            {ttsSpeed}x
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

  const handleConfirmResetUsage = async () => {
    if (resettingUsage) return;
    setResettingUsage(true);
    try {
      await controller.resetUsage();
    } finally {
      setResettingUsage(false);
      setConfirmResetUsage(false);
    }
  };

  return (
    <>
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="480px" className="no-drag">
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
          onValueChange={(val) => onTabChange(val as 'engine' | 'controls' | 'usage')}
        >
          <Tabs.List mb="4">
            <Tabs.Trigger value="engine" style={{ cursor: 'pointer' }}>
              Engine &amp; Keys
            </Tabs.Trigger>
            <Tabs.Trigger value="controls" style={{ cursor: 'pointer' }}>
              Audio &amp; View
            </Tabs.Trigger>
            <Tabs.Trigger value="usage" style={{ cursor: 'pointer' }}>
              Usage
            </Tabs.Trigger>
          </Tabs.List>

          {/* Tab 2: Audio & View */}
          <Tabs.Content value="controls">
            <Flex direction="column" gap="4">
              <Flex align="center" justify="between" gap="3">
                <Tooltip content="Mute app or keep background music">
                  <Text size="2" weight="medium" style={{ cursor: 'default' }}>
                    Original Audio
                  </Text>
                </Tooltip>
                <SegmentedControl.Root
                  size="1"
                  value={soundMode}
                  onValueChange={(val) => {
                    if (val === 'bgm' || val === 'mute') {
                      void controller.setSoundMode(val);
                    }
                  }}
                >
                  <SegmentedControl.Item value="mute" style={{ cursor: 'pointer' }}>
                    Mute
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="bgm" style={{ cursor: 'pointer' }}>
                    Keep BGM
                  </SegmentedControl.Item>
                </SegmentedControl.Root>
              </Flex>

              {soundMode === 'bgm' && (
                <Flex direction="column" gap="2">
                  <Flex align="center" justify="between">
                    <Text size="2" color="gray">
                      BGM Volume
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
                    value={[preferredBgmVolumePct]}
                    onValueChange={([val]) => controller.setBgmVolumePct(val)}
                  />
                </Flex>
              )}

              <Separator size="4" />

              <Flex align="center" justify="between" gap="3">
                <Tooltip content="Delayed video, floating overlay, or audio only">
                  <Text size="2" weight="medium" style={{ cursor: 'default' }}>
                    Display Mode
                  </Text>
                </Tooltip>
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
                      Stick
                    </SegmentedControl.Item>
                  )}
                  <SegmentedControl.Item value="audio" style={{ cursor: 'pointer' }}>
                    Audio Only
                  </SegmentedControl.Item>
                </SegmentedControl.Root>
              </Flex>

              {viewMode !== 'audio' && (
                <Flex align="center" justify="between" gap="3">
                  <Flex align="center" gap="2">
                    <Tooltip content="Nudge audio vs. video">
                      <Text size="2" weight="medium" style={{ cursor: 'default' }}>
                        Audio Timing
                      </Text>
                    </Tooltip>
                    <Badge
                      size="1"
                      variant="soft"
                      color={audioSyncOffsetMs !== 0 ? 'teal' : 'gray'}
                      className="tabular-nums"
                    >
                      {formatAudioSyncOffset(audioSyncOffsetMs)}
                    </Badge>
                  </Flex>
                  <Flex align="center" gap="1">
                    <Tooltip content={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}>
                      <Button
                        type="button"
                        size="1"
                        variant="soft"
                        color="gray"
                        aria-label={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                        disabled={audioSyncOffsetMs <= AUDIO_SYNC_OFFSET_MIN_MS}
                        onClick={() => controller.adjustAudioSyncOffsetMs(-AUDIO_SYNC_OFFSET_STEP_MS)}
                        style={{ cursor: 'pointer', minWidth: 28, padding: '0 6px' }}
                      >
                        <Minus size={13} strokeWidth={2} aria-hidden="true" />
                      </Button>
                    </Tooltip>
                    <Button
                      type="button"
                      size="1"
                      variant="soft"
                      color="gray"
                      disabled={audioSyncOffsetMs === 0}
                      onClick={() => controller.resetAudioSyncOffset()}
                      style={{ cursor: 'pointer' }}
                    >
                      Reset
                    </Button>
                    <Tooltip content={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}>
                      <Button
                        type="button"
                        size="1"
                        variant="soft"
                        color="gray"
                        aria-label={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                        disabled={audioSyncOffsetMs >= AUDIO_SYNC_OFFSET_MAX_MS}
                        onClick={() => controller.adjustAudioSyncOffsetMs(AUDIO_SYNC_OFFSET_STEP_MS)}
                        style={{ cursor: 'pointer', minWidth: 28, padding: '0 6px' }}
                      >
                        <Plus size={13} strokeWidth={2} aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  </Flex>
                </Flex>
              )}

              <Separator size="4" />

              <Flex direction="column" gap="3">
                {renderSwitchRow(
                  'Live Captions',
                  'Show subtitles on stage',
                  captionsEnabled,
                  (checked) => controller.setCaptionsEnabled(checked)
                )}
                {renderSwitchRow(
                  'Voice Output',
                  'Play translated speech',
                  state?.playback.playTranslatedVoice !== false,
                  (checked) => void controller.setPlayTranslatedVoice(checked)
                )}
                {renderSwitchRow(
                  'Multi-Speaker Voices',
                  'Match voice pitch per speaker',
                  state?.multiSpeakerVoices !== false,
                  (checked) => void controller.setMultiSpeakerVoices(checked)
                )}
                {renderSwitchRow(
                  'Always on Top',
                  'Float above other windows',
                  Boolean(state?.pinned),
                  () => void controller.togglePin()
                )}
              </Flex>

              <Separator size="4" />

              <Flex align="center" gap="3" wrap="wrap">
                <Text size="1" color="gray">
                  <Kbd size="1">⌘⇧T</Kbd> Start
                </Text>
                <Text size="1" color="gray">
                  <Kbd size="1">⌘⇧M</Kbd> Audio
                </Text>
                {state?.platform === 'darwin' && (
                  <Text size="1" color="gray">
                    <Kbd size="1">⌘⇧O</Kbd> Stick
                  </Text>
                )}
              </Flex>
            </Flex>
          </Tabs.Content>

          {/* Tab 2: Engine & Keys */}
          <Tabs.Content value="engine">
            <form onSubmit={(e) => void handleSaveEngine(e)}>
              <Flex direction="column" gap="3">
                <Flex direction="column" gap="2">
                  <Text size="2" weight="medium">
                    Connection
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    aria-label="Translation connection source"
                    value={engineSource}
                    onValueChange={(val) => {
                      setServerError('');
                      setEngineSource(
                        val === 'room' ? 'room' : val === 'server' ? 'server' : 'local'
                      );
                    }}
                    style={{ width: '100%' }}
                  >
                    <SegmentedControl.Item value="room" style={{ cursor: 'pointer' }}>
                      Shared Audio
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="server" style={{ cursor: 'pointer' }}>
                      Translation Server
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="local" style={{ cursor: 'pointer' }}>
                      Own API Keys
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>

                {hostingConflict && (
                  <Callout.Root size="1" color="amber" variant="soft">
                    <Callout.Icon>
                      <AlertTriangle size={14} strokeWidth={1.85} aria-hidden="true" />
                    </Callout.Icon>
                    <Flex direction="column" gap="2" style={{ width: '100%' }}>
                      <Callout.Text>
                        {engineSource === 'room'
                          ? 'You are hosting a room. Stay on Translation Server and click Start to share and listen, or end your room first.'
                          : 'You are hosting a room. End your room before switching to Own API Keys.'}
                      </Callout.Text>
                      <Flex gap="2">
                        <Button
                          type="button"
                          size="1"
                          variant="soft"
                          color="gray"
                          onClick={() => {
                            setServerError('');
                            setEngineSource('server');
                          }}
                          style={{ cursor: 'pointer' }}
                        >
                          Back to Server
                        </Button>
                        <Button
                          type="button"
                          size="1"
                          variant="soft"
                          color="red"
                          disabled={roomActionBusy}
                          onClick={() => {
                            if (roomActionBusy) return;
                            setRoomActionBusy(true);
                            setServerError('');
                            void controller.endRoom()
                              .catch((err) => setServerError(err instanceof Error ? err.message : String(err)))
                              .finally(() => setRoomActionBusy(false));
                          }}
                          style={{ cursor: 'pointer' }}
                        >
                          End room
                        </Button>
                      </Flex>
                    </Flex>
                  </Callout.Root>
                )}

                {engineSource === 'room' ? (() => {
                  const draftPreview = roomInvite.trim() ? previewRoomInvite(roomInvite) : null;
                  const savedSummary = state?.roomInviteSummary;
                  const activePreview = draftPreview
                    ? {
                        language: draftPreview.language,
                        host: draftPreview.host,
                      }
                    : savedSummary
                      ? {
                          language: savedSummary.language,
                          host: (() => {
                            try {
                              return new URL(savedSummary.origin).host;
                            } catch {
                              return savedSummary.origin;
                            }
                          })(),
                        }
                      : null;
                  return (
                    <Card size="1" variant="surface">
                      <Flex direction="column" gap="3">
                        <Flex align="center" justify="between" gap="2">
                          <Flex align="center" gap="2">
                            <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                            <Text size="2" weight="medium">
                              Join Shared Audio
                            </Text>
                          </Flex>
                          {state?.roomInviteConfigured && (
                            <Badge
                              size="1"
                              variant="soft"
                              color={state.engineMode === 'room' ? 'teal' : 'gray'}
                            >
                              {state.engineMode === 'room' ? 'Active' : 'Saved'}
                            </Badge>
                          )}
                        </Flex>

                        <Flex direction="column" gap="1">
                          <Text as="label" size="1" color="gray" htmlFor="settings-room-invite">
                            Room invite link
                          </Text>
                          <TextField.Root
                            ref={roomInviteInputRef}
                            id="settings-room-invite"
                            type="password"
                            autoComplete="off"
                            placeholder={
                              state?.roomInviteConfigured
                                ? 'Saved (paste to replace)'
                                : 'Paste invite link'
                            }
                            value={roomInvite}
                            onChange={(e) => {
                              setServerError('');
                              setRoomInvite(e.target.value);
                            }}
                          />
                        </Flex>

                        {activePreview && (
                          <Flex align="center" gap="2" wrap="wrap">
                            <Badge size="1" variant="soft" color="teal">
                              {LANG_DISPLAY_NAMES[activePreview.language]}
                            </Badge>
                            <Text size="1" color="gray">
                              {activePreview.host}
                            </Text>
                          </Flex>
                        )}

                        <Text size="1" color="gray">
                          Voice stays silent until you click Start. Pick Zoom for lip-sync, or switch to Audio Only.
                        </Text>
                      </Flex>
                    </Card>
                  );
                })() : engineSource === 'server' ? (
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
                          Server URL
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
                              ? 'Saved (enter to replace)'
                              : 'Access token'
                          }
                          value={serverToken}
                          onChange={(e) => {
                            setServerError('');
                            setServerToken(e.target.value);
                          }}
                        />
                      </Flex>
                    </Flex>
                  </Card>
                ) : (
                  <Card size="1" variant="surface">
                    <Flex direction="column" gap="3">
                      <Flex align="center" justify="between" gap="2">
                        <Flex align="center" gap="2">
                          <Text size="2" weight="medium">
                            Soniox
                          </Text>
                          <Badge size="1" variant="soft" color="gray">
                            stt-rt-v6 + tts-rt-v2
                          </Badge>
                        </Flex>
                        {state?.hasApiKey && (
                          <Badge size="1" variant="soft" color="teal">
                            Saved
                          </Badge>
                        )}
                      </Flex>

                      <Flex direction="column" gap="1">
                        <Text as="label" size="1" color="gray" htmlFor="soniox-api-key">
                          API Key
                        </Text>
                        <TextField.Root
                          ref={apiKeyInputRef}
                          id="soniox-api-key"
                          type="password"
                          autoComplete="off"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={
                            state?.hasApiKey
                              ? 'Saved (enter to replace)'
                              : 'Soniox API key'
                          }
                        />
                      </Flex>

                      {canEditGlossary && (() => {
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
                                  ? `Glossary (${parsedCount})`
                                  : 'Glossary'}
                              </span>
                            </Button>

                            {showGlossary && (
                              <Flex direction="column" gap="1">
                                <Text as="label" size="1" color="gray" htmlFor="soniox-translation-terms">
                                  One per line (<Code size="1">source -&gt; target</Code>)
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
                              </Flex>
                            )}
                          </Flex>
                        );
                      })()}

                      {renderVoiceSpeed('Voice Speed')}
                    </Flex>
                  </Card>
                )}

                {engineSource === 'server' && (
                  <>
                    <Card size="1" variant="surface">
                      {renderVoiceSpeed(serverConnected ? 'Server Voice Speed' : 'Preferred Server Voice Speed')}
                    </Card>

                    {state?.serverOrigin && (
                      <Card size="1" variant="surface">
                        <Flex direction="column" gap="3">
                          <Flex align="center" justify="between" gap="2">
                            <Flex align="center" gap="2">
                              <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                              <Text size="2" weight="medium">
                                Share Room
                              </Text>
                            </Flex>
                            {roomState?.hasOwnedRoom && (
                              <Badge size="1" variant="soft" color={roomState.hosting ? 'teal' : 'amber'}>
                                {roomState.hosting ? 'Live' : 'Ready'}
                              </Badge>
                            )}
                          </Flex>

                          {roomState?.hasOwnedRoom ? (
                            <Flex direction="column" gap="2">
                              <Flex align="center" justify="between" gap="2" wrap="wrap">
                                <Badge size="1" variant="soft" color="teal">
                                  {LANG_DISPLAY_NAMES[roomState.ownedLanguage ?? state.targetLanguage]}
                                </Badge>
                                <Flex align="center" gap="2">
                                  <Button
                                    type="button"
                                    size="1"
                                    variant="soft"
                                    color="teal"
                                    disabled={roomActionBusy}
                                    onClick={() => void controller.copyRoomLink()}
                                    style={{ cursor: 'pointer' }}
                                  >
                                    <Copy size={12} strokeWidth={1.85} aria-hidden="true" />
                                    Copy invite link
                                  </Button>
                                  <Button
                                    type="button"
                                    size="1"
                                    variant="soft"
                                    color="red"
                                    disabled={roomActionBusy}
                                    onClick={() => {
                                      if (roomActionBusy) return;
                                      setRoomActionBusy(true);
                                      setServerError('');
                                      void controller.endRoom()
                                        .catch((err) => setServerError(err instanceof Error ? err.message : String(err)))
                                        .finally(() => setRoomActionBusy(false));
                                    }}
                                    style={{ cursor: 'pointer' }}
                                  >
                                    End room
                                  </Button>
                                </Flex>
                              </Flex>
                              <Text size="1" color="gray">
                                Click Start in the top bar to share your selected app with listeners.
                              </Text>
                            </Flex>
                          ) : (
                            <Flex direction="column" gap="2">
                              <Flex align="center" justify="between" gap="2">
                                <Select.Root
                                  size="1"
                                  value={shareRoomLang}
                                  onValueChange={(val) => setShareRoomLang(val as SupportedLanguage)}
                                  disabled={roomActionBusy || Boolean(state.running)}
                                >
                                  <Select.Trigger variant="soft" color="gray" aria-label="Room language" style={{ cursor: 'pointer' }} />
                                  <Select.Content position="popper">
                                    {ALL_LANGUAGES.map((code) => (
                                      <Select.Item key={code} value={code}>
                                        {LANG_DISPLAY_NAMES[code]}
                                      </Select.Item>
                                    ))}
                                  </Select.Content>
                                </Select.Root>
                                <Button
                                  type="button"
                                  size="1"
                                  variant="soft"
                                  color="teal"
                                  disabled={roomActionBusy || Boolean(state.running)}
                                  onClick={() => {
                                    if (roomActionBusy) return;
                                    setRoomActionBusy(true);
                                    setServerError('');
                                    void controller.createRoom(shareRoomLang)
                                      .catch((err) => setServerError(err instanceof Error ? err.message : String(err)))
                                      .finally(() => setRoomActionBusy(false));
                                  }}
                                  style={{ cursor: 'pointer' }}
                                >
                                  {roomActionBusy ? <Spinner size="1" /> : null}
                                  <span>{roomActionBusy ? 'Creating…' : 'Create Room'}</span>
                                </Button>
                              </Flex>
                              <Text size="1" color="gray">
                                Share one translation stream with teammates via an invite link.
                              </Text>
                            </Flex>
                          )}
                        </Flex>
                      </Card>
                    )}
                  </>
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
                    disabled={saving || hostingConflict}
                    style={{ cursor: saving ? 'wait' : hostingConflict ? 'not-allowed' : 'pointer' }}
                  >
                    {saving && <Spinner size="1" />}
                    <span>{saving ? 'Saving…' : 'Save'}</span>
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
                <Tooltip content="stt-rt-v6 (~$0.18/hr) + tts-rt-v2 (~$0.70/hr)">
                  <Text size="1" color="gray" style={{ cursor: 'default' }}>
                    Estimated · ~$0.88/hr active
                  </Text>
                </Tooltip>
              </Box>

              <Separator size="4" />

              <Flex align="center" justify="between">
                <Button
                  size="2"
                  variant="soft"
                  color="gray"
                  type="button"
                  disabled={resettingUsage}
                  onClick={() => setConfirmResetUsage(true)}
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

    <AlertDialog.Root open={confirmResetUsage} onOpenChange={setConfirmResetUsage}>
      <AlertDialog.Content maxWidth="360px" className="no-drag">
        <AlertDialog.Title>Reset usage counters?</AlertDialog.Title>
        <AlertDialog.Description size="2" color="gray">
          Clears session, today, and all-time totals.
        </AlertDialog.Description>
        <Flex gap="2" mt="4" justify="end">
          <AlertDialog.Cancel>
            <Button variant="soft" color="gray" style={{ cursor: 'pointer' }}>
              Cancel
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button
              variant="solid"
              color="red"
              disabled={resettingUsage}
              onClick={() => void handleConfirmResetUsage()}
              style={{ cursor: 'pointer' }}
            >
              Reset
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
    </>
  );
};
