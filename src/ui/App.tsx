import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Callout, Card, Flex, IconButton, Text, Theme } from '@radix-ui/themes';
import { AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import type { MediaController } from './mediaController';
import { TopBar } from './components/TopBar';
import { Stage } from './components/Stage';
import { StickyOverlay } from './components/StickyOverlay';
import { SettingsDialog } from './components/SettingsDialog';
import { RoomsDialog } from './components/RoomsDialog';

interface AppProps {
  controller: MediaController;
}

export const App: React.FC<AppProps> = ({ controller }) => {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'controls' | 'engine' | 'usage'>('controls');
  const [roomsOpen, setRoomsOpen] = useState(false);
  const [focusApiKeySeq, setFocusApiKeySeq] = useState(0);
  const [focusServerSeq, setFocusServerSeq] = useState(0);

  const isSticky = snapshot.viewMode === 'sticky';

  useEffect(() => {
    void controller.init();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    if (!isSticky) return;
    controller.setStickyBarExpanded(pickerOpen || langOpen || settingsOpen || roomsOpen);
  }, [isSticky, pickerOpen, langOpen, settingsOpen, roomsOpen, controller]);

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
      setSettingsOpen(false);
      setRoomsOpen(true);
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
      <div className="app-root">
        <TopBar
          controller={controller}
          snapshot={snapshot}
          pickerOpen={pickerOpen}
          onPickerOpenChange={setPickerOpen}
          onLangOpenChange={setLangOpen}
          onOpenSettings={handleOpenSettings}
          onOpenRooms={handleOpenRooms}
        />

        {isSticky ? (
          <StickyOverlay controller={controller} snapshot={snapshot} />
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
        />

        <RoomsDialog
          controller={controller}
          snapshot={snapshot}
          open={roomsOpen}
          onOpenChange={setRoomsOpen}
          focusServerSeq={focusServerSeq}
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
          <div className="toast-float no-drag" role="status" aria-live="polite">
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
                  aria-label="Dismiss notification"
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
    </Theme>
  );
};
