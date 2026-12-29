import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Callout, Card, Flex, IconButton, Spinner, Text, Theme } from '@radix-ui/themes';
import { AlertCircle, AlertTriangle, Info, Maximize2, Play, RefreshCw, X } from 'lucide-react';
import type { MediaController } from './mediaController';
import { TopBar } from './components/TopBar';
import { Stage } from './components/Stage';
import { StickyOverlay } from './components/StickyOverlay';
import { SettingsDialog } from './components/SettingsDialog';
import { RoomsDialog } from './components/RoomsDialog';
import { ErrorBoundary } from './components/ErrorBoundary';

interface AppProps {
  controller: MediaController;
}

export const App: React.FC<AppProps> = ({ controller }) => {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'controls' | 'engine' | 'usage'>('controls');
  const [roomsOpen, setRoomsOpen] = useState(false);
  const [focusApiKeySeq, setFocusApiKeySeq] = useState(0);
  const [focusServerSeq, setFocusServerSeq] = useState(0);

  const isSticky = snapshot.viewMode === 'sticky';
  const running = Boolean(snapshot.state?.running);
  const paused = Boolean(snapshot.state?.paused);
  const stickyPortalActive = isSticky && running;

  useEffect(() => {
    void controller.init();
    return () => controller.dispose();
  }, [controller]);

  // React to missing credentials prompts triggered by clicking Start
  useEffect(() => {
    const prompt = snapshot.needsCredentialsPrompt;
    if (!prompt) return;
    setPickerOpen(false);
    if (prompt.target === 'settings') {
      setRoomsOpen(false);
      setSettingsTab('engine');
      setSettingsOpen(true);
      setFocusApiKeySeq((n) => n + 1);
    } else {
      setRoomsOpen(false);
      setSettingsTab('engine');
      setSettingsOpen(true);
      setFocusServerSeq((n) => n + 1);
    }
    controller.clearCredentialsPrompt();
  }, [snapshot.needsCredentialsPrompt, controller]);

  const handleOpenSettings = (tab: 'controls' | 'engine' | 'usage' = 'controls') => {
    setPickerOpen(false);
    setRoomsOpen(false);
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const handleOpenRooms = () => {
    setPickerOpen(false);
    setSettingsOpen(false);
    setRoomsOpen(true);
  };

  const handleOpenServerSettings = () => {
    setPickerOpen(false);
    setRoomsOpen(false);
    setSettingsTab('engine');
    setSettingsOpen(true);
    setFocusServerSeq((n) => n + 1);
  };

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
            onOpenRooms={handleOpenRooms}
          />

          {stickyPortalActive ? (
            <>
              <StickyOverlay
                controller={controller}
                snapshot={snapshot}
                onOpenSettings={() => handleOpenSettings('controls')}
              />
              <main className="stage-shell stage-idle-bg no-drag" style={{ padding: 24 }}>
                <Flex direction="column" align="center" gap="3" style={{ maxWidth: 360, textAlign: 'center' }}>
                  {!paused && <Spinner size="3" />}
                  <Text size="3" weight="medium">
                    {paused
                      ? 'Paused'
                      : controller.isZoomApp(snapshot.selectedApp)
                        ? 'Waiting for Zoom…'
                        : 'Waiting for video…'}
                  </Text>
                  <Text size="2" color="gray">
                    {paused
                      ? 'Original audio active.'
                      : snapshot.stageMessage ||
                        (controller.isZoomApp(snapshot.selectedApp)
                          ? 'Show Zoom window to attach overlay.'
                          : 'Show browser video tab to attach overlay.')}
                  </Text>
                  <Flex align="center" gap="2" mt="1">
                    {paused && (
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
                      color="gray"
                      onClick={() => void controller.setViewMode('cinema')}
                      style={{ cursor: 'pointer' }}
                    >
                      <Maximize2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      Cinema
                    </Button>
                  </Flex>
                </Flex>
              </main>
            </>
          ) : (
            <Stage
              controller={controller}
              snapshot={snapshot}
              onOpenPicker={() => setPickerOpen(true)}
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
          />

          <RoomsDialog
            controller={controller}
            snapshot={snapshot}
            open={roomsOpen}
            onOpenChange={setRoomsOpen}
            onOpenServerSettings={handleOpenServerSettings}
          />

          {snapshot.roomCaption && !roomsOpen && (
            <aside className="room-caption-float no-drag" aria-label="Shared translation caption">
              <Card size="1" variant="surface">
                <Text size="2" align="center" as="p">
                  {snapshot.roomCaption}
                </Text>
              </Card>
            </aside>
          )}

          {snapshot.toast && (
            <div
              key={snapshot.toast.id}
              className="toast-float no-drag"
              role={snapshot.toast.level === 'error' ? 'alert' : 'status'}
              aria-live={snapshot.toast.level === 'error' ? 'assertive' : 'polite'}
              onMouseEnter={() => controller.pauseToastAutoDismiss()}
              onMouseLeave={() => controller.resumeToastAutoDismiss()}
            >
              <Callout.Root color={toastColor} variant="surface" size="1">
                <Callout.Icon>
                  {snapshot.toast.level === 'error' ? (
                    <AlertCircle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : snapshot.toast.level === 'warn' ? (
                    <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Info size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </Callout.Icon>
                <Flex align="center" justify="between" gap="3" style={{ width: '100%' }}>
                  <Callout.Text>{snapshot.toast.text}</Callout.Text>
                  <IconButton
                    size="1"
                    variant="ghost"
                    color={toastColor}
                    aria-label="Dismiss"
                    onClick={() => controller.dismissToast()}
                    style={{ cursor: 'pointer', flexShrink: 0 }}
                  >
                    <X size={13} strokeWidth={2} aria-hidden="true" />
                  </IconButton>
                </Flex>
              </Callout.Root>
            </div>
          )}
        </div>
      </ErrorBoundary>
    </Theme>
  );
};
