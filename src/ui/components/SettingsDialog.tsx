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
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  BookOpen,
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Minus,
  Monitor,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import {
  formatTranslationTermsText,
  INWORLD_CONFIG,
  isSupportedLanguage,
  MAX_TRANSLATION_TERMS,
  parseTranslationTermsText,
  SUPPORTED_LANGUAGES,
  validateGlossaryTerms,
  validateTranslationTermsText,
  type InworldTtsModel,
  type SupportedLanguage,
  type TranslationTerm,
  type TtsProviderId,
} from '../../config/constants';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  AUDIO_SYNC_OFFSET_STEP_MS,
  formatAudioSyncOffset,
} from '../lipSyncMath';
import type { EngineMode, PermissionKind, PermissionStatus } from '../../preload';
import type { MediaController, UISnapshot } from '../mediaController';
import { LANG_DISPLAY_NAMES } from '../mediaController';
import { useDesktopUpdateState } from '../updater';
import { DesktopUpdateSection } from './DesktopUpdateSection';

export type SettingsTab = 'controls' | 'engine' | 'glossary' | 'usage' | 'updates';

interface SettingsDialogProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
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

export function engineGlossarySaveFields(
  savedTerms: readonly TranslationTerm[],
  listTerms: readonly TranslationTerm[],
  bulkText?: string,
): { translationTerms?: TranslationTerm[] } {
  if (bulkText !== undefined) {
    if (bulkText === formatTranslationTermsText(savedTerms)) return {};
    validateTranslationTermsText(bulkText);
    return { translationTerms: parseTranslationTermsText(bulkText) };
  }

  const glossaryChanged = listTerms.length !== savedTerms.length ||
    listTerms.some(({ source, target }, index) =>
      source !== savedTerms[index].source || target !== savedTerms[index].target
    );
  return glossaryChanged ? { translationTerms: validateGlossaryTerms(listTerms) } : {};
}

interface SettingsDialogInnerProps extends SettingsDialogProps {
  lastFocusedApiKeySeqRef: React.MutableRefObject<number>;
  lastFocusedServerSeqRef: React.MutableRefObject<number>;
  lastFocusedRoomSeqRef: React.MutableRefObject<number>;
}

const SettingsDialogContent: React.FC<SettingsDialogInnerProps> = ({
  controller,
  snapshot,
  open,
  onOpenChange,
  activeTab,
  onTabChange,
  focusApiKeySeq,
  focusServerSeq = 0,
  focusRoomSeq = 0,
  lastFocusedApiKeySeqRef,
  lastFocusedServerSeqRef,
  lastFocusedRoomSeqRef,
}) => {
  const {
    state,
    usage,
    permissions,
    roomState,
    viewMode,
    captionsEnabled,
    preferredBgmVolumePct,
    preferredMixVolumePct,
    translatedVolumePct,
    audioSyncOffsetMs,
  } = snapshot;

  const [engineSource, setEngineSource] = useState<EngineMode>('local');
  const [roomInvite, setRoomInvite] = useState('');
  const [shareRoomLang, setShareRoomLang] = useState<SupportedLanguage>('en');
  const [roomActionBusy, setRoomActionBusy] = useState(false);
  const [serverOrigin, setServerOrigin] = useState('');
  const [serverToken, setServerToken] = useState('');
  const [serverError, setServerError] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [ttsProvider, setTtsProvider] = useState<TtsProviderId>('soniox');
  const [inworldApiKey, setInworldApiKey] = useState('');
  const [inworldModel, setInworldModel] = useState<InworldTtsModel>(INWORLD_CONFIG.DEFAULT_TTS_MODEL);
  const [ttsSpeed, setTtsSpeed] = useState('1.15');
  const [listTerms, setListTerms] = useState<TranslationTerm[]>([]);
  const [translationTermsText, setTranslationTermsText] = useState('');
  const [glossaryMode, setGlossaryMode] = useState<'list' | 'bulk'>('list');
  const [newTermSource, setNewTermSource] = useState('');
  const [newTermTarget, setNewTermTarget] = useState('');
  const [glossaryError, setGlossaryError] = useState('');
  const [savingGlossary, setSavingGlossary] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmResetUsage, setConfirmResetUsage] = useState(false);
  const [resettingUsage, setResettingUsage] = useState(false);
  const [checkingPermissions, setCheckingPermissions] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState<PermissionKind | null>(null);
  const desktopUpdateState = useDesktopUpdateState();
  const isUpdateReady = desktopUpdateState.status === 'downloaded';
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const inworldApiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const serverOriginInputRef = useRef<HTMLInputElement | null>(null);
  const roomInviteInputRef = useRef<HTMLInputElement | null>(null);
  const newTermSourceRef = useRef<HTMLInputElement | null>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;
      setApiKey('');
      setInworldApiKey('');
      setServerToken('');
      setRoomInvite('');
      setServerError('');
      setNewTermSource('');
      setNewTermTarget('');
      setGlossaryError('');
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
    setTtsProvider(state.ttsProvider === 'inworld' ? 'inworld' : 'soniox');
    setInworldApiKey('');
    setInworldModel(
      state.inworldModel === INWORLD_CONFIG.TTS_MODEL_STANDARD
        ? INWORLD_CONFIG.TTS_MODEL_STANDARD
        : INWORLD_CONFIG.DEFAULT_TTS_MODEL
    );
    setListTerms(state.translationTerms ?? []);
    setTranslationTermsText('');
    setGlossaryMode('list');
    setNewTermSource('');
    setNewTermTarget('');
    setGlossaryError('');
    void controller.refreshUsage();
    void controller.refreshPermissions();
  }, [open, state, controller]);

  useEffect(() => {
    if (!open) return;
    const handleFocus = () => {
      void controller.refreshPermissions();
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [open, controller]);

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

  const soundMode: 'mute' | 'mix' | 'bgm' = state?.playback.removeVoiceOnly
    ? 'bgm'
    : state?.playback.mixOriginal && !state.playback.originalMuted
      ? 'mix'
      : 'mute';
  const serverConnected = Boolean(
    state?.useServer &&
    (state.connectionState === 'connected' || state.connectionState === 'reconnecting')
  );
  const canEditGlossary = engineSource === 'local' || engineSource === 'server';
  const persistedMode: EngineMode = state?.engineMode ?? (state?.useServer ? 'server' : 'local');
  const engineHasEdits = Boolean(
    engineSource !== persistedMode ||
    serverOrigin.trim() !== (state?.serverOrigin ?? '') ||
    serverToken.trim() || roomInvite.trim() || apiKey.trim() || inworldApiKey.trim() ||
    ttsProvider !== (state?.ttsProvider ?? 'soniox') ||
    inworldModel !== (state?.inworldModel ?? INWORLD_CONFIG.DEFAULT_TTS_MODEL) ||
    Number(ttsSpeed) !== (state?.ttsSpeed ?? 1.15)
  );
  const engineHasEditsRef = useRef(engineHasEdits);
  useEffect(() => {
    engineHasEditsRef.current = engineHasEdits;
  }, [engineHasEdits]);
  const glossaryTerms = glossaryMode === 'list' ? listTerms : parseTranslationTermsText(translationTermsText);
  const hostingConflict = Boolean(roomState?.hasOwnedRoom && engineSource !== 'server');
  const speedPresets = ['1', '1.15', '1.3'];

  const handleGlossaryModeChange = (value: string) => {
    if (value === glossaryMode) return;
    try {
      if (value === 'bulk') {
        setTranslationTermsText(formatTranslationTermsText(listTerms));
        setGlossaryMode('bulk');
      } else {
        // An unchanged Bulk view can return to List even with legacy over-limit terms.
        if (translationTermsText !== formatTranslationTermsText(listTerms)) {
          validateTranslationTermsText(translationTermsText);
          setListTerms(glossaryTerms);
        }
        setGlossaryMode('list');
      }
      setNewTermSource('');
      setNewTermTarget('');
      setGlossaryError('');
    } catch (err) {
      setGlossaryError((err as Error).message);
    }
  };

  const pendingSource = newTermSource.trim();
  const pendingTarget = newTermTarget.trim();
  const listHasPendingTerm = glossaryMode === 'list' && Boolean(pendingSource && pendingTarget);
  const glossarySaveFields = () => {
    if (glossaryMode === 'bulk') {
      validateTranslationTermsText(translationTermsText);
      return { translationTerms: parseTranslationTermsText(translationTermsText) };
    }
    return {
      translationTerms: validateGlossaryTerms(listHasPendingTerm
        ? [...listTerms, { source: pendingSource, target: pendingTarget }]
        : listTerms),
    };
  };

  const handleAddGlossaryTerm = () => {
    if (!listHasPendingTerm) {
      setGlossaryError('Enter both source term and target translation.');
      return;
    }
    try {
      setListTerms(glossarySaveFields().translationTerms);
    } catch (err) {
      setGlossaryError((err as Error).message);
      return;
    }
    setNewTermSource('');
    setNewTermTarget('');
    setGlossaryError('');
    newTermSourceRef.current?.focus();
  };

  const handleRemoveGlossaryTerm = (sourceToRemove: string) => {
    setListTerms(listTerms.filter((t) => t.source !== sourceToRemove));
    setGlossaryError('');
  };

  const handleSaveEngine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setServerError('');
    const prevMode = persistedMode;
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

      const glossary = engineGlossarySaveFields(
        state?.translationTerms ?? [],
        listTerms,
        glossaryMode === 'bulk' ? translationTermsText : undefined,
      );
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
          ...glossary,
          forServer: true,
        });
        if (!ok) return;
        if (glossaryMode === 'bulk' && glossary.translationTerms) setListTerms(glossary.translationTerms);
        onOpenChange(false);
        return;
      }

      if (!apiKey.trim() && !state?.hasApiKey) {
        setServerError('Enter your Soniox API key to use Own API Keys.');
        apiKeyInputRef.current?.focus();
        return;
      }

      if (ttsProvider === 'inworld' && !inworldApiKey.trim() && !state?.hasInworldApiKey) {
        setServerError('Enter your Inworld API key to use Inworld Realtime TTS-2.');
        inworldApiKeyInputRef.current?.focus();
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
        ttsProvider,
        inworldApiKey,
        inworldModel,
        ttsSpeed: Number(ttsSpeed) || 1.15,
        ...glossary,
        forServer: false,
      });
      if (!ok) return;

      if (glossaryMode === 'bulk' && glossary.translationTerms) setListTerms(glossary.translationTerms);
      setApiKey('');
      setInworldApiKey('');
      onOpenChange(false);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveGlossary = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingGlossary || !canEditGlossary) return;
    setGlossaryError('');
    const isServer = persistedMode === 'server';
    if (
      persistedMode === 'room' ||
      (isServer ? !state?.serverOrigin : !state?.hasApiKey ||
        (state.ttsProvider === 'inworld' && !state.hasInworldApiKey))
    ) {
      setGlossaryError('Save your connection in Engine & Keys before saving the glossary.');
      return;
    }
    setSavingGlossary(true);
    try {
      const { translationTerms } = glossarySaveFields();
      if (listHasPendingTerm) {
        setListTerms(translationTerms);
        setNewTermSource('');
        setNewTermTarget('');
      }
      const ok = await controller.saveCredentials({
        translationTerms,
        forServer: isServer,
      });
      if (!ok) return;
      if (glossaryMode === 'bulk') setListTerms(translationTerms);
      if (!engineHasEditsRef.current) onOpenChange(false);
    } catch (err) {
      setGlossaryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingGlossary(false);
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
    <Flex align="center" justify="between" gap="4">
      <Tooltip content="Playback speed for translated speech">
        <Text size="2" weight="medium" style={{ cursor: 'default' }}>
          {label}
        </Text>
      </Tooltip>
      <SegmentedControl.Root
        size="1"
        aria-label={label}
        value={ttsSpeed}
        onValueChange={(next) => {
          setTtsSpeed(next);
          void controller.setTtsSpeed(Number(next) || 1.15);
        }}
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

  const handleRefreshPermissions = async () => {
    if (checkingPermissions) return;
    setCheckingPermissions(true);
    try {
      await controller.refreshPermissions();
    } finally {
      setCheckingPermissions(false);
    }
  };

  const handleGrantPermission = async (kind: PermissionKind) => {
    if (requestingPermission !== null) return;
    setRequestingPermission(kind);
    try {
      await controller.requestPermission(kind);
    } finally {
      setRequestingPermission(null);
    }
  };

  const isMissingPermission = (status: PermissionStatus | undefined): boolean =>
    status === 'denied' || status === 'notDetermined';

  const missingPermissionsCount = permissions?.supported
    ? Number(isMissingPermission(permissions.systemAudio)) +
      Number(isMissingPermission(permissions.screenRecording))
    : 0;

  const renderPermissionRow = (
    kind: PermissionKind,
    title: string,
    description: string,
    status: PermissionStatus,
    icon: React.ReactNode
  ) => {
    const granted = status === 'granted';
    const denied = status === 'denied';
    const busy = requestingPermission === kind;
    return (
      <Flex align="center" justify="between" gap="3">
        <Flex align="start" gap="2" style={{ minWidth: 0, flex: 1 }}>
          <Box mt="1" style={{ flexShrink: 0, opacity: 0.8 }}>
            {icon}
          </Box>
          <Flex direction="column" gap="0" style={{ minWidth: 0 }}>
            <Text size="2" weight="medium">
              {title}
            </Text>
            <Text size="1" color="gray">
              {description}
            </Text>
          </Flex>
        </Flex>
        <Box style={{ flexShrink: 0 }}>
          {granted ? (
            <Badge size="1" variant="soft" color="teal">
              <Flex align="center" gap="1">
                <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                <span>Granted</span>
              </Flex>
            </Badge>
          ) : (
            <Tooltip
              content={
                denied
                  ? 'Open macOS System Settings to enable this permission'
                  : 'Request macOS permission'
              }
            >
              <Button
                type="button"
                size="1"
                variant="soft"
                color="teal"
                disabled={requestingPermission !== null}
                onClick={() => void handleGrantPermission(kind)}
                style={{ cursor: requestingPermission !== null ? 'wait' : 'pointer' }}
              >
                {busy ? (
                  <Spinner size="1" />
                ) : denied ? (
                  <ExternalLink size={12} strokeWidth={1.85} aria-hidden="true" />
                ) : null}
                <span>{busy ? 'Requesting…' : 'Grant'}</span>
              </Button>
            </Tooltip>
          )}
        </Box>
      </Flex>
    );
  };

  return (
    <>
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="960px" className="settings-dialog-content no-drag">
        <Flex align="center" justify="between" className="settings-dialog-header">
          <Dialog.Title mb="0" size="4">
            Settings
          </Dialog.Title>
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
          className="settings-layout"
          orientation="vertical"
          value={activeTab}
          onValueChange={(val) => onTabChange(val as SettingsTab)}
        >
          <Tabs.List className="settings-nav">
            <Tabs.Trigger value="engine" style={{ cursor: 'pointer' }}>
              <Flex align="center" gap="2" width="100%">
                <KeyRound size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Engine &amp; Keys</span>
              </Flex>
            </Tabs.Trigger>
            <Tabs.Trigger value="controls" style={{ cursor: 'pointer' }}>
              <Flex align="center" justify="between" gap="2" width="100%">
                <Flex align="center" gap="2">
                  <SlidersHorizontal size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>Audio &amp; View</span>
                </Flex>
                {missingPermissionsCount > 0 && (
                  <Badge size="1" variant="soft" color="amber" radius="full">
                    {missingPermissionsCount}
                  </Badge>
                )}
              </Flex>
            </Tabs.Trigger>
            <Tabs.Trigger value="glossary" style={{ cursor: 'pointer' }}>
              <Flex align="center" justify="between" gap="2" width="100%">
                <Flex align="center" gap="2">
                  <BookOpen size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>Glossary</span>
                </Flex>
                {glossaryTerms.length > 0 && (
                  <Badge size="1" variant="soft" color="teal" radius="full">
                    {glossaryTerms.length}
                  </Badge>
                )}
              </Flex>
            </Tabs.Trigger>
            <Tabs.Trigger value="usage" style={{ cursor: 'pointer' }}>
              <Flex align="center" gap="2" width="100%">
                <BarChart3 size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Usage</span>
              </Flex>
            </Tabs.Trigger>
            <Tabs.Trigger value="updates" style={{ cursor: 'pointer' }}>
              <Flex align="center" justify="between" gap="2" width="100%">
                <Flex align="center" gap="2">
                  <Download size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>Updates</span>
                </Flex>
                {isUpdateReady && (
                  <span
                    className="settings-nav-update-dot"
                    role="status"
                    aria-label="Update ready"
                  />
                )}
              </Flex>
            </Tabs.Trigger>
          </Tabs.List>

          <div className="settings-pane">
          {/* Tab 2: Audio & View */}
          <Tabs.Content value="controls">
            <Flex direction="column" gap="4">
              <Card size="2" variant="surface">
                <Flex direction="column" gap="4">
                  <Text className="settings-eyebrow">Audio</Text>

                  <Flex align="center" justify="between" gap="4">
                    <Tooltip content="Mute app, mix original audio with translation, or keep background music">
                      <Text size="2" weight="medium" style={{ cursor: 'default' }}>
                        Original Audio
                      </Text>
                    </Tooltip>
                    <SegmentedControl.Root
                      size="1"
                      value={soundMode}
                      onValueChange={(val) => {
                        if (val === 'bgm' || val === 'mix' || val === 'mute') {
                          void controller.setSoundMode(val);
                        }
                      }}
                    >
                      <SegmentedControl.Item value="mute" style={{ cursor: 'pointer' }}>
                        Mute
                      </SegmentedControl.Item>
                      <SegmentedControl.Item value="mix" style={{ cursor: 'pointer' }}>
                        Mix
                      </SegmentedControl.Item>
                      <SegmentedControl.Item value="bgm" style={{ cursor: 'pointer' }}>
                        Keep BGM
                      </SegmentedControl.Item>
                    </SegmentedControl.Root>
                  </Flex>

                  {soundMode === 'mix' && (
                    <Flex direction="column" gap="2">
                      <Flex align="center" justify="between">
                        <Text size="2" color="gray">
                          Original Volume
                        </Text>
                        <Text size="1" color="gray" className="tabular-nums">
                          {preferredMixVolumePct}%
                        </Text>
                      </Flex>
                      <Slider
                        size="1"
                        min={10}
                        max={100}
                        step={1}
                        aria-label="Original Volume"
                        value={[preferredMixVolumePct]}
                        onValueChange={([val]) => controller.setMixVolumePct(val, false)}
                        onValueCommit={([val]) => controller.setMixVolumePct(val, true)}
                      />
                    </Flex>
                  )}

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
                        aria-label="BGM Volume"
                        value={[preferredBgmVolumePct]}
                        onValueChange={([val]) => controller.setBgmVolumePct(val, false)}
                        onValueCommit={([val]) => controller.setBgmVolumePct(val, true)}
                      />
                    </Flex>
                  )}

                  <Separator size="4" />

                  {renderSwitchRow(
                    'Voice Output',
                    'Play translated speech',
                    state?.playback.playTranslatedVoice !== false,
                    (checked) => void controller.setPlayTranslatedVoice(checked)
                  )}
                  {state?.playback.playTranslatedVoice !== false && (
                    <Flex direction="column" gap="2">
                      <Flex align="center" justify="between">
                        <Text size="2" color="gray">
                          Translated Volume
                        </Text>
                        <Text size="1" color="gray" className="tabular-nums">
                          {translatedVolumePct}%
                        </Text>
                      </Flex>
                      <Slider
                        size="1"
                        min={10}
                        max={100}
                        step={1}
                        aria-label="Translated Volume"
                        value={[translatedVolumePct]}
                        onValueChange={([val]) => controller.setTranslatedVolumePct(val)}
                      />
                    </Flex>
                  )}

                  {persistedMode !== 'room' && (
                    <>
                      <Separator size="4" />
                      {renderVoiceSpeed(
                        serverConnected ? 'Server Voice Speed' : 'Voice Speed'
                      )}
                    </>
                  )}

                  <Separator size="4" />

                  {renderSwitchRow(
                    'Multi-Speaker Voices',
                    'Match voice pitch per speaker',
                    state?.multiSpeakerVoices !== false,
                    (checked) => void controller.setMultiSpeakerVoices(checked)
                  )}
                </Flex>
              </Card>

              <Card size="2" variant="surface">
                <Flex direction="column" gap="4">
                  <Text className="settings-eyebrow">Display</Text>

                  <Flex align="center" justify="between" gap="4">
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
                    <>
                      <Separator size="4" />
                      <Flex align="center" justify="between" gap="4">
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
                    </>
                  )}

                  <Separator size="4" />

                  {renderSwitchRow(
                    'Live Captions',
                    'Show subtitles on stage',
                    captionsEnabled,
                    (checked) => controller.setCaptionsEnabled(checked)
                  )}

                  <Separator size="4" />

                  {renderSwitchRow(
                    'Always on Top',
                    'Float above other windows',
                    Boolean(state?.pinned),
                    () => void controller.togglePin()
                  )}
                </Flex>
              </Card>

              {permissions?.supported && (
                <Card size="2" variant="surface">
                  <Flex direction="column" gap="4">
                    <Flex align="center" justify="between" gap="2">
                      <Flex align="center" gap="2">
                        {missingPermissionsCount > 0 ? (
                          <ShieldAlert
                            size={14}
                            strokeWidth={1.85}
                            color="var(--amber-10)"
                            aria-hidden="true"
                          />
                        ) : (
                          <ShieldCheck
                            size={14}
                            strokeWidth={1.85}
                            color="var(--teal-10)"
                            aria-hidden="true"
                          />
                        )}
                        <Text className="settings-eyebrow">Permissions</Text>
                      </Flex>
                      <Flex align="center" gap="2">
                        {missingPermissionsCount > 0 && (
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            onClick={() => void controller.openPermissionSettings('screenRecording')}
                            style={{ cursor: 'pointer' }}
                          >
                            <span>System Settings</span>
                            <ExternalLink size={11} strokeWidth={1.85} aria-hidden="true" />
                          </Button>
                        )}
                        <Tooltip content="Re-check permissions">
                          <IconButton
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            aria-label="Re-check permissions"
                            disabled={checkingPermissions}
                            onClick={() => void handleRefreshPermissions()}
                            style={{ cursor: checkingPermissions ? 'wait' : 'pointer' }}
                          >
                            {checkingPermissions ? (
                              <Spinner size="1" />
                            ) : (
                              <RefreshCw size={13} strokeWidth={1.85} aria-hidden="true" />
                            )}
                          </IconButton>
                        </Tooltip>
                      </Flex>
                    </Flex>

                    {permissions.systemAudio !== 'unsupported' &&
                      renderPermissionRow(
                        'systemAudio',
                        'System Audio Recording',
                        'Capture app audio for live translation',
                        permissions.systemAudio,
                        <Volume2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      )}
                    {permissions.systemAudio !== 'unsupported' &&
                      permissions.screenRecording !== 'unsupported' && <Separator size="4" />}
                    {permissions.screenRecording !== 'unsupported' &&
                      renderPermissionRow(
                        'screenRecording',
                        'Screen Recording',
                        'Capture app windows for lip-sync video',
                        permissions.screenRecording,
                        <Monitor size={14} strokeWidth={1.75} aria-hidden="true" />
                      )}

                    {missingPermissionsCount > 0 && (
                      <Text size="1" color="gray">
                        After enabling in System Settings, reopen the app if status does not update.
                      </Text>
                    )}
                  </Flex>
                </Card>
              )}

              <Flex align="center" gap="4" wrap="wrap" px="1">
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
              <Flex direction="column" gap="4">
                <SegmentedControl.Root
                  size="2"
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
                    <Card size="2" variant="surface">
                      <Flex direction="column" gap="4">
                        <Flex align="center" justify="between" gap="2">
                          <Flex align="center" gap="2">
                            <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                            <Text className="settings-eyebrow">Join Shared Audio</Text>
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

                        <Flex direction="column" gap="2">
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
                  <Card size="2" variant="surface">
                    <Flex direction="column" gap="4">
                      <Flex align="center" justify="between" gap="2">
                        <Flex align="center" gap="2">
                          <Server size={14} strokeWidth={1.75} aria-hidden="true" />
                          <Text className="settings-eyebrow">Server Credentials</Text>
                        </Flex>
                        {state?.serverOrigin && (
                          <Badge size="1" variant="soft" color={state.useServer ? 'teal' : 'gray'}>
                            {state.useServer ? 'Active' : 'Saved'}
                          </Badge>
                        )}
                      </Flex>

                      <Flex direction="column" gap="2">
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

                      <Flex direction="column" gap="2">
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
                  <Card size="2" variant="surface">
                    <Flex direction="column" gap="4">
                      <Flex align="center" justify="between" gap="2">
                        <Flex align="center" gap="2">
                          <Text className="settings-eyebrow">Soniox</Text>
                          <Badge size="1" variant="soft" color="gray">
                            {ttsProvider === 'inworld' ? 'stt-rt-v6' : 'stt-rt-v6 + tts-rt-v2'}
                          </Badge>
                        </Flex>
                        {state?.hasApiKey && (
                          <Badge size="1" variant="soft" color="teal">
                            Saved
                          </Badge>
                        )}
                      </Flex>

                      <Flex direction="column" gap="2">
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

                      <Separator size="4" />

                      <Flex align="center" justify="between" gap="3">
                        <Tooltip content="Soniox handles STT + translation. Optionally swap TTS voice synthesis to Inworld Realtime TTS-2.">
                          <Text size="2" weight="medium" style={{ cursor: 'default' }}>
                            Voice Engine (TTS)
                          </Text>
                        </Tooltip>
                        <SegmentedControl.Root
                          size="1"
                          aria-label="TTS voice engine"
                          value={ttsProvider}
                          onValueChange={(val) => {
                            setServerError('');
                            setTtsProvider(val === 'inworld' ? 'inworld' : 'soniox');
                          }}
                        >
                          <SegmentedControl.Item value="soniox" style={{ cursor: 'pointer' }}>
                            Soniox (Default)
                          </SegmentedControl.Item>
                          <SegmentedControl.Item value="inworld" style={{ cursor: 'pointer' }}>
                            Inworld TTS-2
                          </SegmentedControl.Item>
                        </SegmentedControl.Root>
                      </Flex>

                      {ttsProvider === 'inworld' && (
                        <Flex direction="column" gap="2">
                          <Flex align="center" justify="between" gap="2">
                            <Text as="label" size="1" color="gray" htmlFor="inworld-api-key">
                              Inworld API Key
                            </Text>
                            {state?.hasInworldApiKey && (
                              <Badge size="1" variant="soft" color="teal">
                                Saved
                              </Badge>
                            )}
                          </Flex>
                          <TextField.Root
                            ref={inworldApiKeyInputRef}
                            id="inworld-api-key"
                            type="password"
                            autoComplete="off"
                            value={inworldApiKey}
                            onChange={(e) => {
                              setServerError('');
                              setInworldApiKey(e.target.value);
                            }}
                            placeholder={
                              state?.hasInworldApiKey
                                ? 'Saved (enter to replace)'
                                : 'Inworld API key (Basic credential)'
                            }
                          />

                          <Flex align="center" justify="between" gap="2" pt="1">
                            <Text size="1" color="gray">
                              Model
                            </Text>
                            <Select.Root
                              size="1"
                              value={inworldModel}
                              onValueChange={(val) =>
                                setInworldModel(
                                  val === INWORLD_CONFIG.TTS_MODEL_STANDARD
                                    ? INWORLD_CONFIG.TTS_MODEL_STANDARD
                                    : INWORLD_CONFIG.TTS_MODEL_FLASH
                                )
                              }
                            >
                              <Select.Trigger
                                variant="soft"
                                color="gray"
                                aria-label="Inworld TTS model"
                                style={{ cursor: 'pointer' }}
                              />
                              <Select.Content position="popper">
                                <Select.Item value={INWORLD_CONFIG.TTS_MODEL_FLASH}>
                                  TTS-2 Flash · Ultra-fast (~$15/1M chars)
                                </Select.Item>
                                <Select.Item value={INWORLD_CONFIG.TTS_MODEL_STANDARD}>
                                  TTS-2 · Best quality (~$25/1M chars)
                                </Select.Item>
                              </Select.Content>
                            </Select.Root>
                          </Flex>
                        </Flex>
                      )}
                    </Flex>
                  </Card>
                )}

                {engineSource === 'server' && state?.serverOrigin && (
                  <Card size="2" variant="surface">
                    {roomState?.hasOwnedRoom ? (
                      <Flex direction="column" gap="3">
                        <Flex align="center" justify="between" gap="2">
                          <Flex align="center" gap="2">
                            <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                            <Text className="settings-eyebrow">Share Room</Text>
                          </Flex>
                          <Badge size="1" variant="soft" color={roomState.hosting ? 'teal' : 'amber'}>
                            {roomState.hosting ? 'Live' : 'Ready'}
                          </Badge>
                        </Flex>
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
                        {roomState.notice && (
                          <Callout.Root size="1" color="amber" variant="soft" role="status" className="selectable-text">
                            <Callout.Text>{roomState.notice}</Callout.Text>
                          </Callout.Root>
                        )}
                      </Flex>
                    ) : (
                      <Flex align="center" justify="between" gap="4" wrap="wrap">
                        <Flex direction="column" gap="1" style={{ minWidth: 0, flex: '1 1 220px' }}>
                          <Flex align="center" gap="2">
                            <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                            <Text className="settings-eyebrow">Share Room</Text>
                          </Flex>
                          <Text size="1" color="gray">
                            Share one translation stream with teammates via an invite link.
                          </Text>
                        </Flex>
                        <Flex align="center" gap="2" style={{ flexShrink: 0 }}>
                          <Select.Root
                            size="2"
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
                            size="2"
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
                      </Flex>
                    )}
                  </Card>
                )}

                {serverError && (
                  <Callout.Root size="1" color="red" variant="soft" className="selectable-text">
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

          {/* Tab 3: Glossary */}
          <Tabs.Content value="glossary">
            {canEditGlossary ? (
              <form onSubmit={(e) => void handleSaveGlossary(e)}>
                <Flex direction="column" gap="4">
                  <Flex align="center" justify="between" gap="2">
                    <Flex align="center" gap="2">
                      <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                      <Text className="settings-eyebrow">Custom Terms</Text>
                      <Badge size="1" variant="soft" color="gray" className="tabular-nums">
                        {glossaryTerms.length} / {MAX_TRANSLATION_TERMS}
                      </Badge>
                    </Flex>
                    <SegmentedControl.Root
                      size="1"
                      aria-label="Glossary editor mode"
                      value={glossaryMode}
                      onValueChange={handleGlossaryModeChange}
                    >
                      <SegmentedControl.Item value="list" style={{ cursor: 'pointer' }}>
                        List
                      </SegmentedControl.Item>
                      <SegmentedControl.Item value="bulk" style={{ cursor: 'pointer' }}>
                        Bulk
                      </SegmentedControl.Item>
                    </SegmentedControl.Root>
                  </Flex>

                  {glossaryMode === 'list' ? (
                    <Flex direction="column" gap="2">
                      <Flex align="center" gap="2">
                        <TextField.Root
                          ref={newTermSourceRef}
                          size="2"
                          aria-label="Source term"
                          placeholder="Source (e.g. 熔断)"
                          value={newTermSource}
                          onChange={(e) => {
                            setGlossaryError('');
                            setNewTermSource(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newTermSource.trim() && newTermTarget.trim()) {
                              e.preventDefault();
                              handleAddGlossaryTerm();
                            }
                          }}
                          style={{ flex: 1 }}
                        />
                        <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0, opacity: 0.6 }} />
                        <TextField.Root
                          size="2"
                          aria-label="Target translation"
                          placeholder="Target (e.g. circuit breaking)"
                          value={newTermTarget}
                          onChange={(e) => {
                            setGlossaryError('');
                            setNewTermTarget(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddGlossaryTerm();
                            }
                          }}
                          style={{ flex: 1 }}
                        />
                        <Button
                          type="button"
                          size="2"
                          variant="soft"
                          color="teal"
                          onClick={handleAddGlossaryTerm}
                          disabled={!newTermSource.trim() || !newTermTarget.trim()}
                          style={{ cursor: 'pointer', flexShrink: 0 }}
                        >
                          <Plus size={14} strokeWidth={2} aria-hidden="true" />
                          Add
                        </Button>
                      </Flex>

                      <Card size="2" variant="surface">
                        {glossaryTerms.length === 0 ? (
                          <Flex direction="column" align="center" justify="center" gap="2" py="5">
                            <Text size="2" color="gray">
                              No custom terms yet
                            </Text>
                            <Text size="1" color="gray" align="center">
                              Pin product names, acronyms, or domain jargon so Soniox translates them consistently.
                            </Text>
                          </Flex>
                        ) : (
                          <Flex
                            direction="column"
                            gap="1"
                            style={{ maxHeight: '420px', overflowY: 'auto' }}
                          >
                            {glossaryTerms.map((term) => (
                              <Flex
                                key={term.source}
                                align="center"
                                justify="between"
                                gap="2"
                                px="2"
                                py="1"
                                style={{
                                  borderRadius: 'var(--radius-2)',
                                  backgroundColor: 'var(--gray-a2)',
                                }}
                              >
                                <Flex align="center" gap="2" style={{ minWidth: 0, flex: 1 }}>
                                  <Text size="2" weight="medium" truncate>
                                    {term.source}
                                  </Text>
                                  <ArrowRight
                                    size={12}
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                    style={{ flexShrink: 0, opacity: 0.5 }}
                                  />
                                  <Text size="2" color="teal" truncate>
                                    {term.target}
                                  </Text>
                                </Flex>
                                <IconButton
                                  type="button"
                                  size="1"
                                  variant="ghost"
                                  color="gray"
                                  aria-label={`Remove ${term.source}`}
                                  onClick={() => handleRemoveGlossaryTerm(term.source)}
                                  style={{ cursor: 'pointer', flexShrink: 0 }}
                                >
                                  <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                                </IconButton>
                              </Flex>
                            ))}
                          </Flex>
                        )}
                      </Card>
                    </Flex>
                  ) : (
                    <Flex direction="column" gap="2">
                      <Text as="label" size="1" color="gray" htmlFor="soniox-translation-terms">
                        One mapping per line (<Code size="1">source -&gt; target</Code>). Blank lines and <Code size="1">#</Code> comments are ignored.
                      </Text>
                      <TextArea
                        id="soniox-translation-terms"
                        size="2"
                        rows={16}
                        value={translationTermsText}
                        onChange={(e) => {
                          setGlossaryError('');
                          setTranslationTermsText(e.target.value);
                        }}
                        placeholder={'熔断 -> circuit breaking\n限流 -> rate limiting'}
                        style={{ resize: 'vertical' }}
                      />
                    </Flex>
                  )}

                  {glossaryError && (
                    <Callout.Root size="1" color="red" variant="soft" className="selectable-text">
                      <Callout.Text>{glossaryError}</Callout.Text>
                    </Callout.Root>
                  )}

                  <Separator size="4" />

                  <Flex align="center" justify="between" gap="2">
                    <Box>
                      {glossaryTerms.length > 0 && (
                        <Button
                          type="button"
                          size="2"
                          variant="ghost"
                          color="gray"
                          onClick={() => {
                            setListTerms([]);
                            setTranslationTermsText('');
                            setGlossaryError('');
                          }}
                          style={{ cursor: 'pointer' }}
                        >
                          Clear all
                        </Button>
                      )}
                    </Box>
                    <Flex gap="2">
                      <Dialog.Close>
                        <Button variant="soft" color="gray" type="button" style={{ cursor: 'pointer' }}>
                          Cancel
                        </Button>
                      </Dialog.Close>
                      <Button
                        variant="solid"
                        color="teal"
                        type="submit"
                        disabled={savingGlossary}
                        style={{ cursor: savingGlossary ? 'wait' : 'pointer' }}
                      >
                        {savingGlossary && <Spinner size="1" />}
                        <span>{savingGlossary ? 'Saving…' : 'Save'}</span>
                      </Button>
                    </Flex>
                  </Flex>
                </Flex>
              </form>
            ) : (
              <Flex direction="column" gap="3">
                <Callout.Root size="2" color="gray" variant="surface">
                  <Callout.Icon>
                    <BookOpen size={15} strokeWidth={1.75} aria-hidden="true" />
                  </Callout.Icon>
                  <Flex direction="column" gap="2">
                    <Callout.Text>
                      Custom glossary terms apply in <strong>Own API Keys</strong> and{' '}
                      <strong>Translation Server</strong> modes. Shared Audio listeners receive the
                      host’s translated stream.
                    </Callout.Text>
                    <Box>
                      <Button
                        type="button"
                        size="1"
                        variant="soft"
                        color="teal"
                        onClick={() => onTabChange('engine')}
                        style={{ cursor: 'pointer' }}
                      >
                        Go to Engine &amp; Keys
                      </Button>
                    </Box>
                  </Flex>
                </Callout.Root>
              </Flex>
            )}
          </Tabs.Content>

          {/* Tab 4: Usage & Estimated Cost */}
          <Tabs.Content value="usage">
            <Flex direction="column" gap="4">
              <Text className="settings-eyebrow">Estimated Usage</Text>
              <Grid columns="3" gap="4">
                {[
                  { label: 'Session', bucket: usage?.session },
                  { label: 'Today', bucket: usage?.today },
                  { label: 'All-Time', bucket: usage?.allTime },
                ].map(({ label, bucket }) => (
                  <Card key={label} size="2" variant="surface">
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
                {(() => {
                  const isInworld = state?.ttsProvider === 'inworld';
                  const isStandard = state?.inworldModel === INWORLD_CONFIG.TTS_MODEL_STANDARD;
                  const tooltipText = isInworld
                    ? isStandard
                      ? 'stt-rt-v6 (~$0.18/hr) + inworld-tts-2 (~$25/1M chars)'
                      : 'stt-rt-v6 (~$0.18/hr) + inworld-tts-2-flash (~$15/1M chars)'
                    : 'stt-rt-v6 (~$0.18/hr) + tts-rt-v2 (~$0.70/hr)';
                  const hourly = isInworld
                    ? isStandard
                      ? '$1.53'
                      : '$0.99'
                    : '$0.88';
                  return (
                    <Tooltip content={tooltipText}>
                      <Text size="1" color="gray" style={{ cursor: 'default' }}>
                        Estimated · ~{hourly}/hr active
                      </Text>
                    </Tooltip>
                  );
                })()}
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

          {/* Tab 5: App Updates */}
          <Tabs.Content value="updates">
            <DesktopUpdateSection />
          </Tabs.Content>
          </div>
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

export const SettingsDialog: React.FC<SettingsDialogProps> = React.memo((props) => {
  const lastFocusedApiKeySeqRef = useRef(0);
  const lastFocusedServerSeqRef = useRef(0);
  const lastFocusedRoomSeqRef = useRef(0);
  if (!props.open) return null;
  return (
    <SettingsDialogContent
      {...props}
      lastFocusedApiKeySeqRef={lastFocusedApiKeySeqRef}
      lastFocusedServerSeqRef={lastFocusedServerSeqRef}
      lastFocusedRoomSeqRef={lastFocusedRoomSeqRef}
    />
  );
});
