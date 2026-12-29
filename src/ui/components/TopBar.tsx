import React, { useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Flex,
  IconButton,
  Select,
  Separator,
  Spinner,
  Tooltip,
} from '@radix-ui/themes';
import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Languages,
  Minus,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Square,
  Users,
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
import { SourcePicker } from './SourcePicker';

interface TopBarProps {
  controller: MediaController;
  snapshot: UISnapshot;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onOpenSettings: (tab?: 'controls' | 'engine' | 'usage') => void;
  onOpenRooms: () => void;
}

const LANGUAGES: SupportedLanguage[] = SUPPORTED_LANGUAGES.map((l) => l.code);

export const TopBar: React.FC<TopBarProps> = ({
  controller,
  snapshot,
  pickerOpen,
  onPickerOpenChange,
  onOpenSettings,
  onOpenRooms,
}) => {
  const [langBusy, setLangBusy] = useState(false);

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
  const inRoom = Boolean(roomState?.language);
  const isSticky = viewMode === 'sticky';
  const showStickyButton = state?.platform === 'darwin';
  const busy = startStopPending !== null || pausePending !== null;

  const badgeColor: 'teal' | 'amber' | 'red' | 'gray' =
    syncStatus.severity === 'synced'
      ? 'teal'
      : syncStatus.severity === 'warn'
        ? 'amber'
        : syncStatus.severity === 'lag'
          ? 'red'
          : 'gray';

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
    <header className="app-topbar">
      {/* Left: Source selector */}
      <Flex align="center" gap="2" minWidth="0" className="app-topbar-left">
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
                <>
                  <Tooltip
                    content={
                      <Box style={{ whiteSpace: 'pre-line', fontSize: 11, lineHeight: 1.45 }}>
                        {syncStatus.syncTooltip}
                      </Box>
                    }
                  >
                    <Badge
                      size="2"
                      variant="soft"
                      color={badgeColor}
                      className="tabular-nums"
                      style={{ height: 32, padding: '0 10px', cursor: 'default' }}
                    >
                      {syncStatus.severity === 'synced' ? (
                        <Check size={13} strokeWidth={2.1} aria-hidden="true" />
                      ) : syncStatus.severity === 'warn' ? (
                        <RefreshCw size={12} strokeWidth={1.9} aria-hidden="true" />
                      ) : (
                        <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" />
                      )}
                      <span>{syncStatus.syncLabel}</span>
                    </Badge>
                  </Tooltip>

                  <Flex
                    align="center"
                    role="group"
                    aria-label="Audio timing offset"
                    style={{
                      height: 32,
                      padding: '0 2px',
                      gap: 2,
                      borderRadius: 'var(--radius-3)',
                      background: 'var(--gray-a3)',
                    }}
                  >
                    <Tooltip content="Click if Audio comes late">
                      <IconButton
                        type="button"
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="Click if Audio comes late"
                        disabled={audioSyncOffsetMs <= AUDIO_SYNC_OFFSET_MIN_MS}
                        onClick={() => controller.adjustAudioSyncOffsetMs(-AUDIO_SYNC_OFFSET_STEP_MS)}
                        style={{ margin: 0, width: 26, height: 26, cursor: 'pointer' }}
                      >
                        <Minus size={13} strokeWidth={2} aria-hidden="true" />
                      </IconButton>
                    </Tooltip>
                    <Tooltip
                      content={
                        audioSyncOffsetMs === 0
                          ? 'Audio timing offset (0.0s) — adjust if source audio is out of sync with video'
                          : `Reset audio timing offset (${formatAudioSyncOffset(audioSyncOffsetMs)} → 0.0s)`
                      }
                    >
                      <Button
                        type="button"
                        size="1"
                        variant={audioSyncOffsetMs !== 0 ? 'soft' : 'ghost'}
                        color={audioSyncOffsetMs !== 0 ? 'teal' : 'gray'}
                        className="tabular-nums"
                        disabled={audioSyncOffsetMs === 0}
                        onClick={() => controller.resetAudioSyncOffset()}
                        style={{
                          margin: 0,
                          height: 26,
                          padding: '0 7px',
                          gap: 4,
                          cursor: audioSyncOffsetMs !== 0 ? 'pointer' : 'default',
                        }}
                      >
                        {audioSyncOffsetMs !== 0 && (
                          <RotateCcw size={11} strokeWidth={2} aria-hidden="true" />
                        )}
                        <span>{formatAudioSyncOffset(audioSyncOffsetMs)}</span>
                      </Button>
                    </Tooltip>
                    <Tooltip content="Click if Audio comes early">
                      <IconButton
                        type="button"
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="Click if Audio comes early"
                        disabled={audioSyncOffsetMs >= AUDIO_SYNC_OFFSET_MAX_MS}
                        onClick={() => controller.adjustAudioSyncOffsetMs(AUDIO_SYNC_OFFSET_STEP_MS)}
                        style={{ margin: 0, width: 26, height: 26, cursor: 'pointer' }}
                      >
                        <Plus size={13} strokeWidth={2} aria-hidden="true" />
                      </IconButton>
                    </Tooltip>
                  </Flex>
                </>
              )}

              {syncStatus.delayLabel && (
                <Tooltip
                  content={
                    <Box style={{ whiteSpace: 'pre-line', fontSize: 11, lineHeight: 1.45 }}>
                      {syncStatus.delayTooltip}
                    </Box>
                  }
                >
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
                <Tooltip
                  content={
                    <Box style={{ whiteSpace: 'pre-line', fontSize: 11, lineHeight: 1.45 }}>
                      {syncStatus.fpsTooltip}
                    </Box>
                  }
                >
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
              {LANGUAGES.map((code) => (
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
        </Flex>

        <Separator orientation="vertical" size="1" style={{ height: 16 }} />

        {showStickyButton && (
          <Tooltip
            content={
              isSticky
                ? 'Back to Cinema window (⌘⇧O)'
                : 'Stick to Video overlay (⌘⇧O)'
            }
          >
            <IconButton
              size="2"
              variant={isSticky ? 'soft' : 'ghost'}
              color={isSticky ? 'teal' : 'gray'}
              className="no-drag"
              aria-label={isSticky ? 'Exit stick to video' : 'Stick to video'}
              onClick={() => void controller.setViewMode(isSticky ? 'cinema' : 'sticky')}
              style={{ cursor: 'pointer' }}
            >
              <PictureInPicture2 size={16} strokeWidth={1.75} aria-hidden="true" />
            </IconButton>
          </Tooltip>
        )}

        <Tooltip
          content={
            inRoom && roomState?.language
              ? `Room: ${LANG_DISPLAY_NAMES[roomState.language]}`
              : 'Translation Rooms'
          }
        >
          <IconButton
            size="2"
            variant={inRoom ? 'soft' : 'ghost'}
            color={inRoom ? 'teal' : 'gray'}
            className="no-drag"
            aria-label="Translation rooms"
            onClick={onOpenRooms}
            style={{ position: 'relative', cursor: 'pointer' }}
          >
            <Users size={16} strokeWidth={1.75} aria-hidden="true" />
            {inRoom && (
              <span
                className="live-dot"
                style={{ position: 'absolute', top: 4, right: 4, width: 6, height: 6 }}
              />
            )}
          </IconButton>
        </Tooltip>

        <Tooltip content="Settings & Usage">
          <IconButton
            size="2"
            variant="ghost"
            color="gray"
            className="no-drag"
            aria-label="Settings and usage"
            onClick={() => onOpenSettings('controls')}
            style={{ cursor: 'pointer' }}
          >
            <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </Tooltip>
      </Flex>
    </header>
  );
};
