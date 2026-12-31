import React, { useState } from 'react';
import {
  Badge,
  Button,
  Flex,
  IconButton,
  Popover,
  Select,
  Separator,
  Spinner,
  Text,
  Tooltip,
} from '@radix-ui/themes';
import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Languages,
  Minus,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '../../config/constants';
import {
  AUDIO_SYNC_OFFSET_MAX_MS,
  AUDIO_SYNC_OFFSET_MIN_MS,
  AUDIO_SYNC_OFFSET_STEP_MS,
  formatAudioSyncOffset,
} from '../lipSyncMath';
import type { MediaController, UISnapshot } from '../mediaController';
import { LANG_DISPLAY_NAMES } from '../mediaController';
import { useDesktopUpdateState } from '../updater';
import type { SettingsTab } from './SettingsDialog';
import { SourcePicker } from './SourcePicker';

interface TopBarProps {
  controller: MediaController;
  snapshot: UISnapshot;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}

const LANGUAGES: SupportedLanguage[] = SUPPORTED_LANGUAGES.map((l) => l.code);

export const TopBar: React.FC<TopBarProps> = React.memo(({
  controller,
  snapshot,
  pickerOpen,
  onPickerOpenChange,
  onOpenSettings,
}) => {
  const [langBusy, setLangBusy] = useState(false);
  const desktopUpdateState = useDesktopUpdateState();
  const showUpdateReadyDot = desktopUpdateState.status === 'downloaded';

  const {
    state,
    startStopPending,
    pausePending,
    syncStatus,
    roomState,
    viewMode,
    audioSyncOffsetMs,
  } = snapshot;
  const running = Boolean(state?.running);
  const paused = Boolean(state?.paused);
  const isRoomMode = state?.engineMode === 'room';
  const hasOwnedRoom = state?.engineMode === 'server' && Boolean(roomState?.hasOwnedRoom);
  const availableLanguages =
    hasOwnedRoom && roomState?.ownedLanguage
      ? [roomState.ownedLanguage]
      : isRoomMode && roomState?.languages && roomState.languages.length > 0
        ? roomState.languages
        : isRoomMode && state?.roomInviteSummary?.languages && state.roomInviteSummary.languages.length > 0
          ? state.roomInviteSummary.languages
          : LANGUAGES;
  const isSticky = viewMode === 'sticky';
  const showStickyButton = state?.platform === 'darwin';
  const stickySupported = controller.appSupportsSticky(snapshot.selectedApp);
  const busy = startStopPending !== null || pausePending !== null;

  const badgeColor: 'red' | 'gray' = syncStatus.severity === 'lag' ? 'red' : 'gray';

  const handleLanguageChange = async (value: string) => {
    setLangBusy(true);
    try {
      await controller.setTargetLanguage(value as SupportedLanguage);
    } finally {
      setLangBusy(false);
    }
  };

  const handleStartStop = async () => {
    const result = await controller.toggleStartStop();
    if (result === 'need-source') {
      onPickerOpenChange(true);
    }
  };

  return (
    <header className="app-topbar" data-tauri-drag-region>
      {/* Left: Source selector */}
      <Flex align="center" gap="2" minWidth="0" className="app-topbar-left" data-tauri-drag-region>
        <SourcePicker
          controller={controller}
          snapshot={snapshot}
          open={pickerOpen}
          onOpenChange={onPickerOpenChange}
        />
      </Flex>

      {/* Right: Live status metrics + Language + Start/Stop + secondary tools */}
      <Flex align="center" justify="end" gap="2" className="app-topbar-right">
        {running && paused && (
          <>
            <Badge
              size="2"
              variant="soft"
              color="amber"
              className="no-drag"
              style={{ height: 32, padding: '0 10px', cursor: 'default' }}
            >
              <Pause size={12} strokeWidth={2} aria-hidden="true" />
              <span>Paused</span>
            </Badge>
            <Separator orientation="vertical" size="1" style={{ height: 16 }} />
          </>
        )}
        {!paused && syncStatus.visible && (
          <>
            <Flex align="center" gap="1" className="no-drag" style={{ flexShrink: 0 }}>
              {syncStatus.syncLabel && (
                <Popover.Root>
                  <Tooltip content={`${syncStatus.syncTooltip} · Click to nudge`}>
                    <Popover.Trigger>
                      <Button
                        type="button"
                        size="2"
                        variant="soft"
                        color={badgeColor}
                        className="tabular-nums"
                        aria-label="Audio sync status and timing"
                        style={{ height: 32, padding: '0 10px', cursor: 'pointer' }}
                      >
                        {syncStatus.severity === 'lag' ? (
                          <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" />
                        ) : (
                          <Check size={13} strokeWidth={2.1} aria-hidden="true" />
                        )}
                        <span>
                          {audioSyncOffsetMs !== 0
                            ? `${syncStatus.syncLabel} ${formatAudioSyncOffset(audioSyncOffsetMs)}`
                            : syncStatus.syncLabel}
                        </span>
                      </Button>
                    </Popover.Trigger>
                  </Tooltip>

                  <Popover.Content align="end" sideOffset={8} className="no-drag" style={{ padding: 12, width: 224 }}>
                    <Flex direction="column" gap="2">
                      <Flex align="center" justify="between" gap="2">
                        <Text size="1" weight="medium" color="gray">
                          Audio timing
                        </Text>
                        {audioSyncOffsetMs !== 0 && (
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="teal"
                            onClick={() => controller.resetAudioSyncOffset()}
                            style={{ cursor: 'pointer' }}
                          >
                            <RotateCcw size={11} strokeWidth={2} aria-hidden="true" />
                            Reset
                          </Button>
                        )}
                      </Flex>
                      <Flex align="center" justify="between" gap="2" role="group" aria-label="Audio timing offset">
                        <Tooltip content={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}>
                          <IconButton
                            type="button"
                            size="1"
                            variant="soft"
                            color="gray"
                            aria-label={`Click if audio late (−${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                            disabled={audioSyncOffsetMs <= AUDIO_SYNC_OFFSET_MIN_MS}
                            onClick={() => controller.adjustAudioSyncOffsetMs(-AUDIO_SYNC_OFFSET_STEP_MS)}
                            style={{ cursor: 'pointer' }}
                          >
                            <Minus size={13} strokeWidth={2} aria-hidden="true" />
                          </IconButton>
                        </Tooltip>
                        <Text size="2" weight="medium" className="tabular-nums">
                          {formatAudioSyncOffset(audioSyncOffsetMs)}
                        </Text>
                        <Tooltip content={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}>
                          <IconButton
                            type="button"
                            size="1"
                            variant="soft"
                            color="gray"
                            aria-label={`Click if audio early (+${(AUDIO_SYNC_OFFSET_STEP_MS / 1000).toFixed(1)}s)`}
                            disabled={audioSyncOffsetMs >= AUDIO_SYNC_OFFSET_MAX_MS}
                            onClick={() => controller.adjustAudioSyncOffsetMs(AUDIO_SYNC_OFFSET_STEP_MS)}
                            style={{ cursor: 'pointer' }}
                          >
                            <Plus size={13} strokeWidth={2} aria-hidden="true" />
                          </IconButton>
                        </Tooltip>
                      </Flex>
                    </Flex>
                  </Popover.Content>
                </Popover.Root>
              )}

              {syncStatus.delayLabel && (
                <Tooltip content={syncStatus.delayTooltip}>
                  <Badge
                    size="2"
                    variant="soft"
                    color="gray"
                    className="tabular-nums app-topbar-delay"
                    style={{ height: 32, padding: '0 10px', cursor: 'default' }}
                  >
                    <Clock size={13} strokeWidth={1.75} aria-hidden="true" style={{ opacity: 0.7 }} />
                    <span>{syncStatus.delayLabel}</span>
                  </Badge>
                </Tooltip>
              )}

              {syncStatus.fpsLabel && (
                <Tooltip content={syncStatus.fpsTooltip}>
                  <Badge
                    size="2"
                    variant="soft"
                    color="gray"
                    className="tabular-nums app-topbar-fps"
                    style={{ height: 32, padding: '0 10px', cursor: 'default' }}
                  >
                    <Activity size={13} strokeWidth={1.75} aria-hidden="true" style={{ opacity: 0.7 }} />
                    <span>{syncStatus.fpsLabel}</span>
                  </Badge>
                </Tooltip>
              )}
            </Flex>
            <Separator orientation="vertical" size="1" style={{ height: 16 }} />
          </>
        )}

        <Flex align="center" gap="2" className="no-drag" style={{ flexShrink: 0 }}>
          <Select.Root
            size="2"
            value={state?.targetLanguage ?? 'en'}
            onValueChange={(val) => void handleLanguageChange(val)}
            disabled={langBusy}
          >
            <Select.Trigger
              variant="soft"
              color="gray"
              aria-label="Target language"
              style={{ minWidth: 124, cursor: 'pointer' }}
            >
              <Flex align="center" gap="2">
                <Languages size={14} strokeWidth={1.75} aria-hidden="true" style={{ opacity: 0.7 }} />
                <span>{LANG_DISPLAY_NAMES[state?.targetLanguage ?? 'en']}</span>
              </Flex>
            </Select.Trigger>
            <Select.Content position="popper" sideOffset={6}>
              {availableLanguages.map((code) => (
                <Select.Item key={code} value={code}>
                  {LANG_DISPLAY_NAMES[code]}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>

          {running && (
            <Button
              size="2"
              variant={paused ? 'solid' : 'soft'}
              color={paused ? 'teal' : 'gray'}
              disabled={busy}
              onClick={() => void controller.togglePause()}
              style={{ cursor: busy ? 'wait' : 'pointer' }}
              aria-busy={pausePending !== null}
            >
              {pausePending ? (
                <Spinner size="1" />
              ) : paused ? (
                <Play size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
              ) : (
                <Pause size={13} strokeWidth={2} aria-hidden="true" />
              )}
              <span>
                {pausePending === 'pausing'
                  ? 'Pausing…'
                  : pausePending === 'resuming'
                    ? 'Resuming…'
                    : paused
                      ? 'Resume'
                      : 'Pause'}
              </span>
            </Button>
          )}

          <Tooltip content={running ? 'Stop (⌘⇧T)' : 'Start (⌘⇧T)'}>
            <Button
              size="2"
              variant="solid"
              color={running || startStopPending === 'stopping' ? 'red' : 'teal'}
              disabled={busy}
              onClick={() => void handleStartStop()}
              style={{ minWidth: 88, cursor: busy ? 'wait' : 'pointer' }}
              aria-busy={startStopPending !== null}
            >
              {startStopPending ? (
                <Spinner size="1" />
              ) : running ? (
                <Square size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
              ) : (
                <Play size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
              )}
              <span>
                {startStopPending === 'starting'
                  ? 'Starting…'
                  : startStopPending === 'stopping'
                    ? 'Stopping…'
                    : running
                      ? 'Stop'
                      : 'Start'}
              </span>
            </Button>
          </Tooltip>
        </Flex>

        <Separator orientation="vertical" size="1" style={{ height: 16 }} />

        {showStickyButton && (
          <Tooltip
            content={
              isSticky
                ? 'Cinema view (⌘⇧O)'
                : stickySupported
                  ? 'Stick to Video (⌘⇧O)'
                  : 'Stick to Video · Chrome, Edge, or Zoom'
            }
          >
            <span className="no-drag" style={{ display: 'inline-flex' }}>
              <IconButton
                size="2"
                variant={isSticky ? 'soft' : 'ghost'}
                color={isSticky ? 'teal' : 'gray'}
                disabled={!isSticky && !stickySupported}
                aria-label={isSticky ? 'Cinema view' : 'Stick to video'}
                onClick={() => void controller.setViewMode(isSticky ? 'cinema' : 'sticky')}
                style={{ cursor: !isSticky && !stickySupported ? 'not-allowed' : 'pointer' }}
              >
                <PictureInPicture2 size={16} strokeWidth={1.75} aria-hidden="true" />
              </IconButton>
            </span>
          </Tooltip>
        )}

        {hasOwnedRoom && (
          <Tooltip content="Copy room invite link">
            <Button
              size="2"
              variant="soft"
              color="teal"
              className="no-drag"
              onClick={() => void controller.copyRoomLink()}
              style={{ position: 'relative', cursor: 'pointer' }}
            >
              <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
              <span>Copy link</span>
              {running && (
                <span
                  className="live-dot"
                  style={{ width: 6, height: 6 }}
                />
              )}
            </Button>
          </Tooltip>
        )}

        <Tooltip
          content={
            showUpdateReadyDot
              ? `Settings · Update v${desktopUpdateState.version ?? ''} ready`
              : 'Settings'
          }
        >
          <IconButton
            size="2"
            variant="ghost"
            color="gray"
            className="no-drag"
            aria-label={showUpdateReadyDot ? 'Settings (update ready)' : 'Settings'}
            onClick={() => onOpenSettings(showUpdateReadyDot ? 'updates' : 'engine')}
            style={{ cursor: 'pointer', position: 'relative' }}
          >
            <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
            {showUpdateReadyDot && (
              <span
                className="update-ready-dot"
                role="status"
                aria-label="Update ready"
              />
            )}
          </IconButton>
        </Tooltip>
      </Flex>
    </header>
  );
});
