import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Callout, Flex, IconButton, Text, Theme } from '@radix-ui/themes';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Info,
  Maximize2,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { MediaController } from './mediaController';
import { TopBar } from './components/TopBar';
import { Stage } from './components/Stage';
import { StickyOverlay } from './components/StickyOverlay';
import { SettingsDialog, type SettingsTab } from './components/SettingsDialog';
import { ErrorBoundary } from './components/ErrorBoundary';

interface AppProps {
  controller: MediaController;
}

export const App: React.FC<AppProps> = ({ controller }) => {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('engine');
  const [focusApiKeySeq, setFocusApiKeySeq] = useState(0);
  const [focusServerSeq, setFocusServerSeq] = useState(0);
  const [focusRoomSeq, setFocusRoomSeq] = useState(0);
  const [toastCopied, setToastCopied] = useState(false);
  const toastCopyTimerRef = useRef<number | null>(null);

  const isSticky = snapshot.viewMode === 'sticky';
  const running = Boolean(snapshot.state?.running);
  const paused = Boolean(snapshot.state?.paused);
  const stickyPortalActive = isSticky && running;

  useEffect(() => {
    void controller.init();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    setToastCopied(false);
    if (toastCopyTimerRef.current !== null) {
      window.clearTimeout(toastCopyTimerRef.current);
      toastCopyTimerRef.current = null;
    }
  }, [snapshot.toast?.id]);

  useEffect(() => {
    return () => {
      if (toastCopyTimerRef.current !== null) {
        window.clearTimeout(toastCopyTimerRef.current);
      }
    };
  }, []);

  const handleCopyToast = async () => {
    const text = snapshot.toast?.text;
    if (!text) return;
    const ok = await controller.copyText(text);
    if (!ok) return;
    setToastCopied(true);
    if (toastCopyTimerRef.current !== null) {
      window.clearTimeout(toastCopyTimerRef.current);
    }
    toastCopyTimerRef.current = window.setTimeout(() => {
      toastCopyTimerRef.current = null;
      setToastCopied(false);
    }, 1500);
  };

  // React to missing credentials prompts triggered by clicking Start
  useEffect(() => {
    const prompt = snapshot.needsCredentialsPrompt;
    if (!prompt) return;
    setPickerOpen(false);
    setSettingsTab('engine');
    setSettingsOpen(true);
    if (prompt.target === 'settings') {
      setFocusApiKeySeq((n) => n + 1);
    } else if (prompt.target === 'room') {
      setFocusRoomSeq((n) => n + 1);
    } else {
      setFocusServerSeq((n) => n + 1);
    }
    controller.clearCredentialsPrompt();
  }, [snapshot.needsCredentialsPrompt, controller]);

  useEffect(() => {
    controller.setSettingsOpen(settingsOpen);
  }, [controller, settingsOpen]);

  const handleOpenSettings = useCallback((tab: SettingsTab = 'engine') => {
    setPickerOpen(false);
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const handleOpenControlsSettings = useCallback(() => {
    handleOpenSettings('controls');
  }, [handleOpenSettings]);

  const handleOpenRoomSettings = useCallback(() => {
    setPickerOpen(false);
    setSettingsTab('engine');
    setSettingsOpen(true);
    setFocusRoomSeq((n) => n + 1);
  }, []);

  const handleOpenPicker = useCallback(() => {
    setPickerOpen(true);
  }, []);

  const toastColor: 'teal' | 'amber' | 'red' =
    snapshot.toast?.level === 'error'
      ? 'red'
      : snapshot.toast?.level === 'warn'
        ? 'amber'
        : 'teal';

  return (
    <Theme
      className="app-theme-root"
      appearance="dark"
      accentColor="teal"
      grayColor="slate"
      radius="large"
      scaling="100%"
      panelBackground="solid"
    >
      <ErrorBoundary>
        <div className="app-root">
          <TopBar
            controller={controller}
            snapshot={snapshot}
            pickerOpen={pickerOpen}
            onPickerOpenChange={setPickerOpen}
            onOpenSettings={handleOpenSettings}
          />

          {stickyPortalActive ? (
            <>
              <StickyOverlay
                controller={controller}
                snapshot={snapshot}
                onOpenSettings={handleOpenControlsSettings}
              />
              <main className="stage-shell stage-idle-bg no-drag" style={{ padding: 24 }}>
                <Flex direction="column" align="center" gap="3" style={{ maxWidth: 400, textAlign: 'center' }}>
                  <PictureInPicture2
                    size={28}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    style={{ color: paused ? 'var(--gray-10)' : 'var(--accent-10)' }}
                  />
                  <Text size="4" weight="medium">
                    {paused ? 'Sticky mode paused' : "You're in Sticky mode"}
                  </Text>
                  <Text size="2" color="gray">
                    {paused
                      ? `Original audio is active. Resume to reattach the overlay on ${snapshot.selectedApp?.name || snapshot.state?.selectedAppName || 'your app'}.`
                      : snapshot.screenRecordingBlocked || snapshot.showYoutubeRetry
                        ? snapshot.stageMessage
                        : `Live translation is floating over ${snapshot.selectedApp?.name || snapshot.state?.selectedAppName || 'your video'}. Switch back to it to view the overlay, or switch to Cinema view here.`}
                  </Text>
                  <Flex align="center" gap="2" mt="1">
                    {paused ? (
                      <Button
                        size="2"
                        variant="solid"
                        color="teal"
                        disabled={snapshot.pausePending !== null || snapshot.startStopPending !== null}
                        onClick={() => void controller.togglePause()}
                        style={{ cursor: 'pointer' }}
                      >
                        <Play size={13} strokeWidth={2.2} fill="currentColor" aria-hidden="true" />
                        {snapshot.pausePending === 'resuming' ? 'Resuming…' : 'Resume'}
                      </Button>
                    ) : (
                      <Button
                        size="2"
                        variant="soft"
                        color="gray"
                        disabled={snapshot.pausePending !== null || snapshot.startStopPending !== null}
                        onClick={() => void controller.togglePause()}
                        style={{ cursor: 'pointer' }}
                      >
                        <Pause size={13} strokeWidth={2} aria-hidden="true" />
                        {snapshot.pausePending === 'pausing' ? 'Pausing…' : 'Pause'}
                      </Button>
                    )}
                    {!paused && snapshot.screenRecordingBlocked && (
                      <>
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
                      </>
                    )}
                    {!paused && snapshot.showYoutubeRetry && (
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
                    <Button
                      size="2"
                      variant="soft"
                      color="teal"
                      onClick={() => void controller.setViewMode('cinema')}
                      style={{ cursor: 'pointer' }}
                    >
                      <Maximize2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      Switch to Cinema
                    </Button>
                  </Flex>
                </Flex>
              </main>
            </>
          ) : (
            <Stage
              controller={controller}
              snapshot={snapshot}
              onOpenPicker={handleOpenPicker}
              onOpenEngineSettings={handleOpenRoomSettings}
              onOpenPermissionsSettings={handleOpenControlsSettings}
            />
          )}

          <SettingsDialog
            controller={controller}
            snapshot={snapshot}
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            activeTab={settingsTab}
            onTabChange={setSettingsTab}
            focusApiKeySeq={focusApiKeySeq}
            focusServerSeq={focusServerSeq}
            focusRoomSeq={focusRoomSeq}
          />

          {snapshot.toast && (
            <div
              key={snapshot.toast.id}
              className="toast-float no-drag"
              role={snapshot.toast.level === 'error' ? 'alert' : 'status'}
              aria-live={snapshot.toast.level === 'error' ? 'assertive' : 'polite'}
              onMouseEnter={() => controller.pauseToastAutoDismiss()}
              onMouseLeave={() => controller.resumeToastAutoDismiss()}
            >
              <Callout.Root className="toast-callout" color={toastColor} variant="surface" size="1">
                <Callout.Icon>
                  {snapshot.toast.level === 'error' ? (
                    <AlertCircle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : snapshot.toast.level === 'warn' ? (
                    <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Info size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </Callout.Icon>
                <Flex className="toast-body" align="start" justify="between" gap="2">
                  <Callout.Text className="toast-text">{snapshot.toast.text}</Callout.Text>
                  <Flex align="center" gap="1" style={{ flexShrink: 0 }}>
                    {snapshot.toast.level !== 'info' && (
                      <IconButton
                        size="1"
                        variant="ghost"
                        color={toastColor}
                        aria-label={toastCopied ? 'Copied' : 'Copy message'}
                        title={toastCopied ? 'Copied' : 'Copy message'}
                        onClick={() => void handleCopyToast()}
                        style={{ cursor: 'pointer' }}
                      >
                        {toastCopied ? (
                          <Check size={13} strokeWidth={2} aria-hidden="true" />
                        ) : (
                          <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
                        )}
                      </IconButton>
                    )}
                    <IconButton
                      size="1"
                      variant="ghost"
                      color={toastColor}
                      aria-label="Dismiss"
                      title="Dismiss"
                      onClick={() => controller.dismissToast()}
                      style={{ cursor: 'pointer' }}
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                    </IconButton>
                  </Flex>
                </Flex>
              </Callout.Root>
            </div>
          )}
        </div>
      </ErrorBoundary>
    </Theme>
  );
};
