import React, { useEffect, useRef } from 'react';
import {
  Badge,
  Box,
  Button,
  Card,
  Flex,
  Heading,
  Progress,
  Spinner,
  Text,
  Tooltip,
} from '@radix-ui/themes';
import {
  AppWindow,
  Copy,
  Headphones,
  Monitor,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { MediaController, UISnapshot } from '../mediaController';
import { LANG_DISPLAY_NAMES } from '../mediaController';

interface StageProps {
  controller: MediaController;
  snapshot: UISnapshot;
  onOpenPicker: () => void;
  onOpenEngineSettings?: () => void;
  onOpenPermissionsSettings?: () => void;
}

interface PausedNoticeProps {
  busy: boolean;
  resuming: boolean;
  onResume: () => void;
  onStop: () => void;
}

const PausedNotice: React.FC<PausedNoticeProps> = ({ busy, resuming, onResume, onStop }) => (
  <Flex direction="column" align="center" gap="3" style={{ maxWidth: 360, textAlign: 'center' }}>
    <Badge size="2" variant="soft" color="amber">
      <Flex align="center" gap="1">
        <Pause size={12} strokeWidth={2} aria-hidden="true" />
        <span>Paused</span>
      </Flex>
    </Badge>
    <Text size="2" color="gray">
      Original audio active.
    </Text>
    <Flex align="center" gap="2">
      <Button
        size="2"
        variant="solid"
        color="teal"
        disabled={busy}
        onClick={onResume}
        style={{ cursor: 'pointer' }}
      >
        {resuming ? (
          <Spinner size="1" />
        ) : (
          <Play size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
        )}
        <span>{resuming ? 'Resuming…' : 'Resume'}</span>
      </Button>
      <Button
        size="2"
        variant="soft"
        color="gray"
        disabled={busy}
        onClick={onStop}
        style={{ cursor: 'pointer' }}
      >
        <Square size={12} strokeWidth={2} fill="currentColor" aria-hidden="true" />
        <span>Stop</span>
      </Button>
    </Flex>
  </Flex>
);

export const Stage: React.FC<StageProps> = React.memo(({
  controller,
  snapshot,
  onOpenPicker,
  onOpenEngineSettings,
  onOpenPermissionsSettings,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    controller.attachCanvas(canvasRef.current);
    return () => controller.attachCanvas(null);
  }, [controller, snapshot.cinemaOpen]);

  const {
    state,
    selectedApp,
    selectedSourceSubtitle,
    rememberedApp,
    cinemaOpen,
    captionsEnabled,
    stageMode,
    stageMessage,
    screenRecordingBlocked,
    bufferPct,
    showYoutubeRetry,
    sourceCaption,
    sourceCaptionFaded,
    translatedCaption,
    translatedCaptionFaded,
    startStopPending,
    pausePending,
  } = snapshot;

  const running = Boolean(state?.running);
  const paused = Boolean(state?.paused);
  const isRoomMode = state?.engineMode === 'room';
  const roomReady = isRoomMode && Boolean(state?.roomInviteConfigured);
  const hasOwnedRoom = state?.engineMode === 'server' && Boolean(snapshot.roomState?.hasOwnedRoom);
  const targetLangName = LANG_DISPLAY_NAMES[state?.targetLanguage ?? 'en'];
  const soundMode: 'mute' | 'mix' | 'bgm' = state?.playback.removeVoiceOnly
    ? 'bgm'
    : state?.playback.mixOriginal && !state.playback.originalMuted
      ? 'mix'
      : 'mute';
  const nextSoundMode: 'mute' | 'mix' | 'bgm' =
    soundMode === 'mute' ? 'mix' : soundMode === 'mix' ? 'bgm' : 'mute';
  const busy = startStopPending !== null || pausePending !== null;
  const canStartAudioOnly = Boolean(selectedApp) || roomReady;

  const handleHeroPrimary = async () => {
    if (isRoomMode && !roomReady) {
      onOpenEngineSettings?.();
      return;
    }
    if (!selectedApp && (cinemaOpen || !roomReady)) {
      onOpenPicker();
      return;
    }
    const res = await controller.toggleStartStop();
    if (res === 'need-source') onOpenPicker();
  };

  if (!cinemaOpen) {
    return (
      <main
        className={`stage-shell ${!running ? 'stage-idle-bg' : ''}`}
        style={{ padding: '24px 32px' }}
      >
        {!running ? (
          <Flex direction="column" align="center" gap="3" style={{ maxWidth: 420, textAlign: 'center' }}>
            <Flex align="center" gap="2">
              {selectedApp?.iconDataUrl ? (
                <img src={selectedApp.iconDataUrl} alt="" className="app-icon-sm" />
              ) : isRoomMode ? (
                <Users size={18} strokeWidth={1.75} color="var(--teal-10)" aria-hidden="true" />
              ) : (
                <Headphones size={18} strokeWidth={1.75} color="var(--teal-10)" aria-hidden="true" />
              )}
              <Heading size="4" weight="medium">
                {isRoomMode
                  ? selectedApp
                    ? `${selectedApp.name} · Shared Audio`
                    : 'Shared Audio'
                  : selectedApp
                    ? selectedApp.name
                    : rememberedApp
                      ? `Waiting for ${rememberedApp.name}`
                      : 'Choose an app'}
              </Heading>
            </Flex>
            <Text size="2" color="gray">
              {isRoomMode && !roomReady
                ? 'Paste a room invite link to connect'
                : `Audio only · ${targetLangName}`}
            </Text>
            <Button
              size="2"
              variant="solid"
              color="teal"
              disabled={startStopPending !== null}
              onClick={() => void handleHeroPrimary()}
              style={{ cursor: 'pointer', minWidth: 136 }}
            >
              {startStopPending ? (
                <Spinner size="1" />
              ) : isRoomMode && !roomReady ? (
                <Users size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : canStartAudioOnly ? (
                <Play size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
              ) : (
                <AppWindow size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span>
                {startStopPending === 'starting'
                  ? 'Starting…'
                  : isRoomMode && !roomReady
                    ? 'Paste Invite Link'
                    : canStartAudioOnly
                      ? 'Start'
                      : 'Choose Source'}
              </span>
            </Button>
          </Flex>
        ) : paused ? (
          <PausedNotice
            busy={busy}
            resuming={pausePending === 'resuming'}
            onResume={() => void controller.togglePause()}
            onStop={() => void controller.toggleStartStop()}
          />
        ) : captionsEnabled ? (
          <Flex direction="column" justify="center" gap="3" style={{ width: '100%', maxWidth: 780 }}>
            <Text
              size="3"
              color="gray"
              className={sourceCaptionFaded ? 'subtitle-faded' : undefined}
              style={{
                lineHeight: 1.45,
                minHeight: '1.45em',
              }}
            >
              {sourceCaption || `Listening to ${selectedApp?.name ?? 'audio'}…`}
            </Text>
            <Text
              size="6"
              weight="bold"
              className={translatedCaptionFaded ? 'subtitle-faded' : undefined}
              style={{
                lineHeight: 1.35,
                color: 'var(--gray-12)',
                minHeight: '1.35em',
              }}
            >
              {translatedCaption || 'Listening for speech…'}
            </Text>
          </Flex>
        ) : (
          <Flex align="center" gap="2">
            <Headphones size={18} strokeWidth={1.75} color="var(--teal-10)" aria-hidden="true" />
            <Text size="3" color="gray">
              Translating {selectedApp?.name ?? 'audio'} into {targetLangName}
            </Text>
          </Flex>
        )}
      </main>
    );
  }

  const hasSubtitles = Boolean(sourceCaption || translatedCaption);

  return (
    <section className={`stage-shell no-drag ${stageMode === 'idle' ? 'stage-idle-bg' : ''}`}>
      <canvas
        ref={canvasRef}
        className={`video-canvas${stageMode !== 'live' ? ' video-canvas-hidden' : ''}`}
      />

      {showYoutubeRetry && (
        <div className="video-retry-corner">
          <Button
            size="2"
            variant="surface"
            color="gray"
            onClick={() => controller.retryYoutubeCapture()}
            style={{ cursor: 'pointer' }}
          >
            <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}

      {stageMode === 'idle' && (
        <div className="stage-overlay">
          <Flex
            direction="column"
            align="center"
            gap="4"
            style={{ maxWidth: 380, textAlign: 'center' }}
          >
            <Flex
              align="center"
              justify="center"
              style={{
                width: 60,
                height: 60,
                borderRadius: 'var(--radius-4)',
                background: 'var(--gray-2)',
                border: '1px solid var(--gray-a4)',
              }}
            >
              {selectedApp?.iconDataUrl ? (
                <img src={selectedApp.iconDataUrl} alt="" className="app-icon-lg" />
              ) : (
                <Headphones size={26} strokeWidth={1.6} color="var(--teal-10)" aria-hidden="true" />
              )}
            </Flex>

            <Flex direction="column" align="center" gap="1">
              <Heading size="5" weight="medium" trim="both">
                {selectedApp
                  ? selectedApp.name
                  : isRoomMode
                    ? 'Shared Audio'
                    : rememberedApp
                      ? `Waiting for ${rememberedApp.name}`
                      : 'Translate live'}
              </Heading>
              <Text size="2" color="gray" style={{ maxWidth: 340, textWrap: 'balance' }}>
                {isRoomMode && !roomReady
                  ? 'Paste a room invite link, then click Start.'
                  : selectedApp
                    ? isRoomMode
                      ? `Shared audio · ${targetLangName}`
                      : selectedSourceSubtitle
                        ? `${selectedSourceSubtitle} · ${targetLangName}`
                        : targetLangName
                    : isRoomMode
                      ? 'Pick Zoom for lip-sync, or switch to Audio Only.'
                      : stageMessage}
              </Text>
            </Flex>

            <Button
              size="3"
              variant="solid"
              color="teal"
              disabled={startStopPending !== null}
              onClick={() => void handleHeroPrimary()}
              style={{ cursor: 'pointer', minWidth: 152 }}
            >
              {startStopPending ? (
                <Spinner size="2" />
              ) : isRoomMode && !roomReady ? (
                <Users size={15} strokeWidth={1.8} aria-hidden="true" />
              ) : selectedApp ? (
                <Play size={15} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
              ) : (
                <AppWindow size={15} strokeWidth={1.8} aria-hidden="true" />
              )}
              <span>
                {startStopPending === 'starting'
                  ? 'Starting…'
                  : isRoomMode && !roomReady
                    ? 'Paste Invite Link'
                    : selectedApp
                      ? 'Start'
                      : 'Choose Source'}
              </span>
            </Button>

            <Flex align="center" justify="center" gap="2" wrap="wrap">
              {isRoomMode && (
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  color="teal"
                  onClick={() => onOpenEngineSettings?.()}
                  style={{ cursor: 'pointer' }}
                >
                  <Users size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>{roomReady ? 'Shared Audio · Ready' : 'Shared Audio'}</span>
                </Button>
              )}
              {hasOwnedRoom && (
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  color="teal"
                  onClick={() => void controller.copyRoomLink()}
                  style={{ cursor: 'pointer' }}
                >
                  <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>Copy room link</span>
                </Button>
              )}
              {snapshot.viewMode === 'sticky' && (
                <Badge size="1" variant="soft" color="teal">
                  <Flex align="center" gap="1">
                    <PictureInPicture2 size={12} strokeWidth={1.8} aria-hidden="true" />
                    <span>Stick armed</span>
                  </Flex>
                </Badge>
              )}
              <Tooltip content="Cycle original audio: Muted → Mix → Keep BGM (⌘⇧M)">
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  color={soundMode === 'mute' ? 'gray' : 'teal'}
                  onClick={() => void controller.setSoundMode(nextSoundMode)}
                  style={{ cursor: 'pointer' }}
                >
                  {soundMode === 'mute' ? (
                    <VolumeX size={12} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <Volume2 size={12} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span>
                    {soundMode === 'bgm'
                      ? 'Keep BGM'
                      : soundMode === 'mix'
                        ? `Mix ${snapshot.preferredMixVolumePct}%`
                        : 'Muted'}
                  </span>
                </Button>
              </Tooltip>
            </Flex>
          </Flex>
        </div>
      )}

      {stageMode === 'buffering' && (
        <div className="stage-overlay stage-overlay-scrim">
          <Card size="2" style={{ width: 320 }}>
            <Flex direction="column" gap="3">
              <Flex align="center" justify="between" gap="2">
                <Flex align="center" gap="2">
                  <Spinner size="2" />
                  <Text size="2" weight="medium">
                    {stageMessage}
                  </Text>
                </Flex>
                <Text size="1" color="gray" className="tabular-nums">
                  {bufferPct}%
                </Text>
              </Flex>
              <Progress value={bufferPct} color="teal" size="2" />
            </Flex>
          </Card>
        </div>
      )}

      {stageMode === 'status' && paused && (
        <div className="stage-overlay stage-overlay-scrim">
          <Card size="2" style={{ maxWidth: 420 }}>
            <PausedNotice
              busy={busy}
              resuming={pausePending === 'resuming'}
              onResume={() => void controller.togglePause()}
              onStop={() => void controller.toggleStartStop()}
            />
          </Card>
        </div>
      )}

      {stageMode === 'status' && !paused && (
        <div className="stage-overlay stage-overlay-scrim">
          <Card size="2" style={{ maxWidth: 380 }}>
            <Flex direction="column" align="center" gap="3" style={{ textAlign: 'center' }}>
              <Flex align="center" gap="2">
                {(stageMessage.startsWith('Connecting') || stageMessage.startsWith('Waiting for video frames')) && (
                  <Spinner size="2" />
                )}
                <Text size="2" color="gray">
                  {stageMessage}
                </Text>
              </Flex>
              {stageMessage.startsWith('Waiting for video frames') && (
                <Text size="1" color="gray">
                  Play the video, or switch to Whole Window.
                </Text>
              )}
              {screenRecordingBlocked && (
                <Flex align="center" gap="2" wrap="wrap" justify="center">
                  <Button
                    size="2"
                    variant="solid"
                    color="teal"
                    onClick={() => void controller.requestPermission('screenRecording')}
                    style={{ cursor: 'pointer' }}
                  >
                    <ShieldAlert size={14} strokeWidth={1.85} aria-hidden="true" />
                    Grant Permission
                  </Button>
                  {onOpenPermissionsSettings && (
                    <Button
                      size="2"
                      variant="soft"
                      color="gray"
                      onClick={onOpenPermissionsSettings}
                      style={{ cursor: 'pointer' }}
                    >
                      Settings
                    </Button>
                  )}
                  <Button
                    size="2"
                    variant="soft"
                    color="gray"
                    onClick={() => controller.retryNativeVideoCapture()}
                    style={{ cursor: 'pointer' }}
                  >
                    <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                    Retry
                  </Button>
                </Flex>
              )}
              {(showYoutubeRetry ||
                (stageMessage.startsWith('Waiting for video frames') &&
                  selectedApp &&
                  controller.browserBundleForApp(selectedApp) &&
                  snapshot.videoPreset === 'player')) && (
                <Flex align="center" gap="2">
                  {showYoutubeRetry && (
                    <Button
                      size="2"
                      variant="soft"
                      color="teal"
                      onClick={() => controller.retryYoutubeCapture()}
                      style={{ cursor: 'pointer' }}
                    >
                      <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                      Retry
                    </Button>
                  )}
                  {stageMessage.startsWith('Waiting for video frames') &&
                    selectedApp &&
                    controller.browserBundleForApp(selectedApp) &&
                    snapshot.videoPreset === 'player' && (
                      <Button
                        size="2"
                        variant="soft"
                        color="gray"
                        onClick={() => void controller.chooseBrowserSource(selectedApp, 'window')}
                        style={{ cursor: 'pointer' }}
                      >
                        <Monitor size={14} strokeWidth={1.75} aria-hidden="true" />
                        Whole Window
                      </Button>
                    )}
                </Flex>
              )}
            </Flex>
          </Card>
        </div>
      )}

      {captionsEnabled && hasSubtitles && (
        <Box className="cinema-subtitles">
          {sourceCaption && (
            <div className={`cinema-subtitle-source${sourceCaptionFaded ? ' subtitle-faded' : ''}`}>
              {sourceCaption}
            </div>
          )}
          {translatedCaption && (
            <div
              className={`cinema-subtitle-translated${translatedCaptionFaded ? ' subtitle-faded' : ''}`}
            >
              {translatedCaption}
            </div>
          )}
        </Box>
      )}
    </section>
  );
});
