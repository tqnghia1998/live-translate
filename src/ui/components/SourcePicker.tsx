import React, { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Flex,
  Popover,
  Separator,
  Text,
  TextField,
} from '@radix-ui/themes';
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Monitor,
  MonitorPlay,
  Search,
  Volume2,
} from 'lucide-react';
import type { AppInfo } from '../../audio/appDiscovery';
import type { MediaController, UISnapshot } from '../mediaController';
import { browserExtensionsUrl, browserShortName } from '../mediaController';

interface SourcePickerProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const SourcePicker: React.FC<SourcePickerProps> = ({
  controller,
  snapshot,
  open,
  onOpenChange,
}) => {
  const [query, setQuery] = useState('');
  const [submenuAppPid, setSubmenuAppPid] = useState<number | null>(null);

  const { apps, selectedApp, rememberedApp, selectedSourceSubtitle } = snapshot;

  useEffect(() => {
    controller.setPickerOpen(open);
    if (open) {
      setQuery('');
      const initial =
        selectedApp && controller.appHasSubmenu(selectedApp) ? selectedApp.pid : null;
      setSubmenuAppPid(initial);
      if (initial !== null && selectedApp) {
        controller.inspectSubmenuApp(selectedApp);
      }
    } else {
      setSubmenuAppPid(null);
    }
  }, [open, controller]);

  const filteredApps = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return apps;
    return apps.filter(
      (app) =>
        app.name.toLowerCase().includes(trimmed) ||
        (app.windowTitle && app.windowTitle.toLowerCase().includes(trimmed))
    );
  }, [apps, query]);

  const submenuApp: AppInfo | null = useMemo(() => {
    if (submenuAppPid === null) return null;
    const found = apps.find((a) => a.pid === submenuAppPid) ?? null;
    return found && controller.appHasSubmenu(found) ? found : null;
  }, [apps, submenuAppPid, controller]);

  const handleInspect = (app: AppInfo | null) => {
    if (app && controller.appHasSubmenu(app)) {
      setSubmenuAppPid(app.pid);
      controller.inspectSubmenuApp(app);
    } else {
      setSubmenuAppPid(null);
      controller.inspectSubmenuApp(null);
    }
  };

  const handlePickApp = (app: AppInfo) => {
    onOpenChange(false);
    void controller.selectApp(app, true);
  };

  const primaryLabel = selectedApp?.name ?? rememberedApp?.name ?? 'Choose Source';

  const renderSubmenu = (app: AppInfo) => {
    if (controller.isZoomApp(app)) {
      const wins =
        snapshot.zoomWindowsPid === app.pid ? snapshot.zoomWindowsSnapshot.windows : [];
      const shareId =
        snapshot.zoomWindowsPid === app.pid
          ? snapshot.zoomWindowsSnapshot.sharedScreenWindowId
          : null;
      const isZoomSelected = selectedApp?.pid === app.pid;

      return (
        <Flex direction="column" style={{ width: 270, flexShrink: 0 }}>
          <Flex
            align="center"
            justify="between"
            px="3"
            py="2"
            style={{ borderBottom: '1px solid var(--gray-a4)' }}
          >
            <Text size="1" weight="medium" color="gray">
              Zoom Source
            </Text>
            <Badge size="1" variant="soft" color={shareId !== null ? 'teal' : 'gray'}>
              {shareId !== null
                ? 'Share ready'
                : wins.length > 0
                  ? `${wins.length} ${wins.length === 1 ? 'window' : 'windows'}`
                  : 'No meeting'}
            </Badge>
          </Flex>
          <div className="source-list-scroll">
              <button
                type="button"
                className="source-row"
                data-selected={
                  isZoomSelected &&
                  snapshot.zoomPreset === 'shared-screen' &&
                  snapshot.selectedZoomWindowId === null
                }
                onClick={() => {
                  onOpenChange(false);
                  void controller.chooseZoomSource(app, 'shared-screen', null);
                }}
              >
                <MonitorPlay size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span className="source-row-label">Shared Screen</span>
                {shareId !== null ? (
                  <span className="live-dot" title="Shared screen detected" />
                ) : (
                  <Text size="1" color="gray" style={{ flexShrink: 0 }}>
                    Auto
                  </Text>
                )}
              </button>

              <button
                type="button"
                className="source-row"
                data-selected={
                  isZoomSelected &&
                  snapshot.zoomPreset === 'window' &&
                  snapshot.selectedZoomWindowId === null
                }
                onClick={() => {
                  onOpenChange(false);
                  void controller.chooseZoomSource(app, 'window', null);
                }}
              >
                <Monitor size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span className="source-row-label">Whole Window</span>
              </button>

              <Separator size="4" my="1" />
              <Box px="2" py="1">
                <Text size="1" weight="medium" color="gray">
                  Zoom Windows
                </Text>
              </Box>

              {wins.length === 0 ? (
                <Box px="2" py="3">
                  <Text size="1" color="gray" align="center" as="p">
                    Join a Zoom meeting or open a shared screen window to select it directly.
                  </Text>
                </Box>
              ) : (
                wins.map((win) => {
                  const isWinSelected =
                    isZoomSelected && snapshot.selectedZoomWindowId === win.windowId;
                  const title = win.title.trim() || `Zoom Window (${win.width}×${win.height})`;
                  return (
                    <button
                      key={win.windowId}
                      type="button"
                      className="source-row"
                      data-selected={isWinSelected}
                      title={`${title} — ${win.width}×${win.height}`}
                      onClick={() => {
                        onOpenChange(false);
                        void controller.chooseZoomSource(app, 'shared-screen', win.windowId);
                      }}
                    >
                      <span className="source-row-label">{title}</span>
                      {win.windowId === shareId ? (
                        <span className="live-dot" title="Detected shared screen" />
                      ) : (
                        <Text size="1" color="gray" className="tabular-nums" style={{ flexShrink: 0 }}>
                          {win.width}×{win.height}
                        </Text>
                      )}
                    </button>
                  );
                })
              )}
          </div>
        </Flex>
      );
    }

    const bundle = controller.browserBundleForApp(app);
    if (!bundle) return null;
    const bState = controller.getBrowserTabState(bundle);
    const shortName = browserShortName(bundle);
    const isAppSelected = selectedApp?.pid === app.pid;
    const activeTabId =
      bState.selectedTabId ?? snapshot.preferredBrowserTabByBundle[bundle] ?? null;

    return (
      <Flex direction="column" style={{ width: 280, flexShrink: 0 }}>
        <Flex
          align="center"
          justify="between"
          px="3"
          py="2"
          style={{ borderBottom: '1px solid var(--gray-a4)' }}
        >
          <Text size="1" weight="medium" color="gray">
            {shortName} Source
          </Text>
          <Badge size="1" variant="soft" color={bState.extensionConnected ? 'teal' : 'gray'}>
            {bState.extensionConnected
              ? `${bState.tabs.length} ${bState.tabs.length === 1 ? 'tab' : 'tabs'}`
              : 'Extension offline'}
          </Badge>
        </Flex>
        <div className="source-list-scroll">
            <button
              type="button"
              className="source-row"
              data-selected={isAppSelected && snapshot.videoPreset === 'window'}
              onClick={() => {
                onOpenChange(false);
                void controller.chooseBrowserSource(app, 'window');
              }}
            >
              <Monitor size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span className="source-row-label">Whole Window</span>
              {isAppSelected && snapshot.videoPreset === 'window' && (
                <Check size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
              )}
            </button>

            <Separator size="4" my="1" />
            <Box px="2" py="1">
              <Text size="1" weight="medium" color="gray">
                {shortName} Tabs
              </Text>
            </Box>

            {!bState.extensionConnected ? (
              <Box px="2" py="3">
                <Text size="1" color="gray" as="p">
                  Load or reload the extension in {browserExtensionsUrl(bundle)}, or click Live
                  Translator in {shortName}.
                </Text>
              </Box>
            ) : bState.tabs.length === 0 ? (
              <Box px="2" py="3">
                <Text size="1" color="gray" as="p">
                  No open {shortName} web tabs found.
                </Text>
              </Box>
            ) : (
              bState.tabs.map((tab) => {
                const isTabSelected =
                  isAppSelected && snapshot.videoPreset === 'player' && activeTabId === tab.id;
                const title = tab.title.trim() || tab.url;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className="source-row"
                    data-selected={isTabSelected}
                    title={tab.title ? `${tab.title}\n${tab.url}` : tab.url}
                    onClick={() => {
                      onOpenChange(false);
                      void controller.chooseBrowserSource(app, 'player', tab.id);
                    }}
                  >
                    <Globe size={14} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0, opacity: 0.7 }} />
                    <span className="source-row-label">{title}</span>
                    {tab.audible ? (
                      <Volume2
                        size={13}
                        strokeWidth={2}
                        color="var(--teal-10)"
                        aria-label="Playing audio"
                        style={{ flexShrink: 0 }}
                      />
                    ) : tab.active ? (
                      <Text size="1" color="gray" style={{ flexShrink: 0 }}>
                        Active
                      </Text>
                    ) : null}
                  </button>
                );
              })
            )}
        </div>
      </Flex>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger>
        <Button
          variant="soft"
          color="gray"
          size="2"
          className="no-drag"
          style={{
            flex: '0 1 260px',
            width: 260,
            minWidth: 110,
            maxWidth: '100%',
            justifyContent: 'space-between',
            cursor: 'pointer',
          }}
          title={
            selectedSourceSubtitle
              ? `${primaryLabel} — ${selectedSourceSubtitle}`
              : `${primaryLabel} (switches live while running)`
          }
        >
          <Flex align="center" gap="2" minWidth="0" style={{ flex: 1 }}>
            {selectedApp?.iconDataUrl ? (
              <img src={selectedApp.iconDataUrl} alt="" className="app-icon-sm" />
            ) : (
              <AppWindow size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
            )}
            <Text size="2" weight="medium" truncate>
              {selectedSourceSubtitle ? `${primaryLabel} · ${selectedSourceSubtitle}` : primaryLabel}
            </Text>
          </Flex>
          <ChevronDown
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            style={{ flexShrink: 0, opacity: 0.65 }}
          />
        </Button>
      </Popover.Trigger>

      <Popover.Content
        align="start"
        sideOffset={8}
        className="no-drag"
        style={{ padding: 0, overflow: 'hidden', maxWidth: 'calc(100vw - 24px)' }}
      >
        <Flex align="stretch">
          <Flex
            direction="column"
            style={{
              width: 'var(--radix-popover-trigger-width)',
              minWidth: 'var(--radix-popover-trigger-width)',
              flexShrink: 0,
            }}
          >
            <Flex
              align="center"
              justify="between"
              px="3"
              py="2"
              style={{ borderBottom: '1px solid var(--gray-a4)' }}
            >
              <Text size="1" weight="medium" color="gray">
                Applications
              </Text>
              <Badge size="1" variant="soft" color="teal">
                Live switch
              </Badge>
            </Flex>

            {apps.length > 6 && (
              <Box px="2" pt="2">
                <TextField.Root
                  size="1"
                  placeholder="Filter apps…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                >
                  <TextField.Slot>
                    <Search size={13} strokeWidth={1.75} aria-hidden="true" />
                  </TextField.Slot>
                </TextField.Root>
              </Box>
            )}

            <div className="source-list-scroll">
                {filteredApps.length === 0 ? (
                  <Box px="2" py="4">
                    <Text size="2" color="gray" align="center" as="p">
                      {apps.length === 0
                        ? 'No running applications found.'
                        : 'No matching applications.'}
                    </Text>
                  </Box>
                ) : (
                  filteredApps.map((app) => {
                    const hasSub = controller.appHasSubmenu(app);
                    const isSelected = selectedApp?.pid === app.pid;
                    const isSubOpen = hasSub && submenuApp?.pid === app.pid;
                    return (
                      <button
                        key={app.pid}
                        type="button"
                        className="source-row"
                        data-selected={isSelected}
                        data-highlighted={isSubOpen}
                        onMouseEnter={() => handleInspect(app)}
                        onFocus={() => handleInspect(app)}
                        onClick={() => handlePickApp(app)}
                      >
                        {app.iconDataUrl ? (
                          <img src={app.iconDataUrl} alt="" className="app-icon-sm" />
                        ) : (
                          <AppWindow
                            size={15}
                            strokeWidth={1.75}
                            aria-hidden="true"
                            style={{ flexShrink: 0, opacity: 0.7 }}
                          />
                        )}
                        <span className="source-row-label">
                          {app.windowTitle ? `${app.name} — ${app.windowTitle}` : app.name}
                        </span>
                        {app.isProducingAudio && (
                          <span className="live-dot" title="Playing audio" />
                        )}
                        {hasSub && (
                          <ChevronRight
                            size={14}
                            strokeWidth={1.75}
                            aria-hidden="true"
                            style={{ flexShrink: 0, opacity: 0.55 }}
                          />
                        )}
                      </button>
                    );
                  })
                )}
            </div>
          </Flex>

          {submenuApp && (
            <>
              <Separator orientation="vertical" size="4" />
              {renderSubmenu(submenuApp)}
            </>
          )}
        </Flex>
      </Popover.Content>
    </Popover.Root>
  );
};
