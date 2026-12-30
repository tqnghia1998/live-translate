import React, { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Flex,
  IconButton,
  Popover,
  Separator,
  Spinner,
  Text,
  TextField,
  Tooltip,
} from '@radix-ui/themes';
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Globe,
  Monitor,
  MonitorPlay,
  RefreshCw,
  Search,
  Volume2,
} from 'lucide-react';
import type { AppInfo } from '../../audio/appDiscovery';
import type { MediaController, UISnapshot } from '../mediaController';
import { browserExtensionsUrl, browserShortName } from '../mediaController';

const MEDIA_BUNDLE_ID_PREFIXES: readonly string[] = [
  // Browsers
  'com.google.Chrome',
  'com.microsoft.edgemac',
  'org.mozilla.firefox',
  'com.apple.Safari',
  'com.citrolabs.ego',
  'company.thebrowser.Browser',
  'com.brave.Browser',
  'com.operasoftware.Opera',
  'com.vivaldi.Vivaldi',
  'org.chromium.Chromium',
  // Video & audio players
  'org.videolan.vlc',
  'com.apple.QuickTimePlayerX',
  'com.colliderli.iina',
  'io.mpv',
  'com.apple.TV',
  'com.firecore.infuse',
  'com.spotify.client',
  'com.apple.Music',
  'com.apple.podcasts',
  // Meetings & calls
  'us.zoom.xos',
  'com.microsoft.teams',
  'com.microsoft.teams2',
  'com.apple.FaceTime',
  'com.tinyspeck.slackmacgap',
  'com.hnc.Discord',
  'com.cisco.webexmeetingsapp',
  'com.webex.meetingmanager',
  'com.loom.desktop',
  'com.seagroup.seatalkmac',
  'ru.keepcoder.Telegram',
  'com.tdesktop.Telegram',
  'net.whatsapp.WhatsApp',
  'com.skype.skype',
];

const MEDIA_NAME_RE =
  /\b(?:chrome|edge|msedge|firefox|safari|ego(?:\s+lite|\s+browser)?|arc|brave|opera|vivaldi|chromium|vlc|quicktime|iina|mpv|potplayer|media\s+player|apple\s+tv|infuse|spotify|apple\s+music|podcasts|zoom|teams|facetime|slack|discord|webex|loom|seatalk|telegram|whatsapp|skype)\b/i;

function isMediaApp(app: AppInfo): boolean {
  const bundle = (app.bundleId || '').trim();
  if (bundle) {
    // Skip installed browser PWAs (e.g. com.google.Chrome.app.*) unless user clicks "Show all apps"
    if (bundle.startsWith('com.google.Chrome.app.') || bundle.startsWith('com.microsoft.edgemac.app.')) {
      return false;
    }
    if (MEDIA_BUNDLE_ID_PREFIXES.some((prefix) => bundle === prefix || bundle.startsWith(`${prefix}.`))) {
      return true;
    }
  }
  return MEDIA_NAME_RE.test(app.name || '');
}

interface SourcePickerProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const SourcePicker: React.FC<SourcePickerProps> = React.memo(({
  controller,
  snapshot,
  open,
  onOpenChange,
}) => {
  const [query, setQuery] = useState('');
  const [showAllApps, setShowAllApps] = useState(false);
  const [activeAppPid, setActiveAppPid] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const { apps, selectedApp, selectedSourceSubtitle } = snapshot;

  const baseApps = useMemo(() => {
    if (showAllApps) return apps;
    return apps.filter((app) => isMediaApp(app) || selectedApp?.pid === app.pid);
  }, [apps, showAllApps, selectedApp?.pid]);

  const hiddenCount = apps.length - baseApps.length;

  const hasAnySubmenu = useMemo(
    () => baseApps.some((a) => controller.appHasSubmenu(a)),
    [baseApps, controller]
  );

  useEffect(() => {
    controller.setPickerOpen(open);
    if (open) {
      setQuery('');
      setShowAllApps(false);
      setActiveAppPid(selectedApp?.pid ?? null);
    } else {
      setActiveAppPid(null);
    }
  }, [open, controller]);

  const filteredApps = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return baseApps;
    return baseApps.filter(
      (app) =>
        app.name.toLowerCase().includes(trimmed) ||
        (app.windowTitle && app.windowTitle.toLowerCase().includes(trimmed))
    );
  }, [baseApps, query]);

  const activeApp: AppInfo | null = useMemo(() => {
    if (activeAppPid !== null) {
      const found = baseApps.find((a) => a.pid === activeAppPid);
      if (found) return found;
    }
    return selectedApp ?? filteredApps[0] ?? null;
  }, [baseApps, activeAppPid, selectedApp, filteredApps]);

  useEffect(() => {
    if (!open) return;
    controller.inspectSubmenuApp(
      activeApp && controller.appHasSubmenu(activeApp) ? activeApp : null
    );
  }, [open, activeApp, controller]);

  const handleInspect = (app: AppInfo | null) => {
    setActiveAppPid(app?.pid ?? null);
  };

  const handlePickApp = (app: AppInfo) => {
    onOpenChange(false);
    void controller.selectApp(app, true);
  };

  const handleRefreshApps = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await controller.refreshApps();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCopyExtensionsUrl = async (url: string) => {
    const copied = await controller.copyText(url);
    if (copied) {
      controller.showToast('info', `Copied ${url}`);
    } else {
      controller.showToast('warn', `Open ${url}`);
    }
  };

  const primaryLabel = selectedApp?.name ?? 'Choose Source';

  const renderSubmenu = (app: AppInfo) => {
    if (controller.isZoomApp(app)) {
      const wins =
        snapshot.zoomWindowsPid === app.pid ? snapshot.zoomWindowsSnapshot.windows : [];
      const shareId =
        snapshot.zoomWindowsPid === app.pid
          ? snapshot.zoomWindowsSnapshot.sharedScreenWindowId
          : null;
      const isZoomSelected = selectedApp?.pid === app.pid;
      const isSharedSelected =
        isZoomSelected &&
        snapshot.zoomPreset === 'shared-screen' &&
        snapshot.selectedZoomWindowId === null;
      const isWholeSelected =
        isZoomSelected &&
        snapshot.zoomPreset === 'window' &&
        snapshot.selectedZoomWindowId === null;
      const detectedShareWin =
        shareId !== null ? wins.find((w) => w.windowId === shareId) ?? null : null;
      // Only show individual meeting windows when there are multiple choices (e.g. dual-monitor
      // or pop-out share), an unrecognized non-lobby window, or an explicitly pinned window.
      const showWindowList =
        wins.length > 1 ||
        (wins.length === 1 && wins[0].windowId !== shareId) ||
        (isZoomSelected && snapshot.selectedZoomWindowId !== null && wins.length > 0);

      return (
        <Flex direction="column" style={{ flex: '1 1 auto', minWidth: 260 }}>
          <Flex
            align="center"
            justify="between"
            px="3"
            style={{ height: 38, flexShrink: 0, borderBottom: '1px solid var(--gray-a4)' }}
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
                data-selected={isSharedSelected}
                title={detectedShareWin?.title.trim() || undefined}
                onClick={() => {
                  onOpenChange(false);
                  void controller.chooseZoomSource(app, 'shared-screen', null);
                }}
              >
                <MonitorPlay size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span className="source-row-label">Shared Screen</span>
                {isSharedSelected ? (
                  <Check size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                ) : shareId !== null ? (
                  <span className="live-dot" aria-label="Share active" />
                ) : (
                  <Text size="1" color="gray" style={{ flexShrink: 0 }}>
                    Auto
                  </Text>
                )}
              </button>

              <button
                type="button"
                className="source-row"
                data-selected={isWholeSelected}
                onClick={() => {
                  onOpenChange(false);
                  void controller.chooseZoomSource(app, 'window', null);
                }}
              >
                <Monitor size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
                <span className="source-row-label">Whole Window</span>
                {isWholeSelected && (
                  <Check size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                )}
              </button>

              {showWindowList && (
                <>
                  <Separator size="4" my="1" />
                  <Box px="2" py="1">
                    <Text size="1" weight="medium" color="gray">
                      Meeting Windows
                    </Text>
                  </Box>

                  {wins.map((win) => {
                    const isWinSelected =
                      isZoomSelected && snapshot.selectedZoomWindowId === win.windowId;
                    const title = win.title.trim() || `Zoom Window (${win.width}×${win.height})`;
                    return (
                      <button
                        key={win.windowId}
                        type="button"
                        className="source-row"
                        data-selected={isWinSelected}
                        title={title}
                        onClick={() => {
                          onOpenChange(false);
                          void controller.chooseZoomSource(app, 'shared-screen', win.windowId);
                        }}
                      >
                        <span className="source-row-label">{title}</span>
                        {isWinSelected ? (
                          <Check size={14} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0 }} />
                        ) : win.windowId === shareId ? (
                          <span className="live-dot" aria-label="Shared screen" />
                        ) : (
                          <Text size="1" color="gray" className="tabular-nums" style={{ flexShrink: 0 }}>
                            {win.width}×{win.height}
                          </Text>
                        )}
                      </button>
                    );
                  })}
                </>
              )}
          </div>
        </Flex>
      );
    }

    const bundle = controller.browserBundleForApp(app);
    if (!bundle) {
      return (
        <Flex direction="column" style={{ flex: '1 1 auto', minWidth: 260 }}>
          <Flex
            align="center"
            justify="between"
            px="3"
            style={{ height: 38, flexShrink: 0, borderBottom: '1px solid var(--gray-a4)' }}
          >
            <Text size="1" weight="medium" color="gray">
              Source
            </Text>
            {app.isProducingAudio ? (
              <Badge size="1" variant="soft" color="teal">
                Audio
              </Badge>
            ) : (
              <Badge size="1" variant="soft" color="gray">
                Window
              </Badge>
            )}
          </Flex>
          <Flex
            direction="column"
            align="center"
            justify="center"
            gap="3"
            px="5"
            style={{ height: 300, textAlign: 'center' }}
          >
            {app.iconDataUrl ? (
              <img src={app.iconDataUrl} alt="" className="app-icon-lg" />
            ) : (
              <AppWindow size={36} strokeWidth={1.5} aria-hidden="true" style={{ opacity: 0.5 }} />
            )}
            <Flex direction="column" align="center" gap="1">
              <Text size="3" weight="medium">
                {app.name}
              </Text>
              <Text size="1" color="gray">
                Audio &amp; window
              </Text>
            </Flex>
            <Button
              size="2"
              variant={selectedApp?.pid === app.pid ? 'soft' : 'solid'}
              color={selectedApp?.pid === app.pid ? 'gray' : 'teal'}
              onClick={() => handlePickApp(app)}
              style={{ cursor: 'pointer' }}
            >
              {selectedApp?.pid === app.pid ? 'Selected' : 'Select'}
            </Button>
          </Flex>
        </Flex>
      );
    }
    const bState = controller.getBrowserTabState(bundle);
    const shortName = browserShortName(bundle);
    const isAppSelected = selectedApp?.pid === app.pid;
    const activeTabId =
      bState.selectedTabId ?? snapshot.preferredBrowserTabByBundle[bundle] ?? null;

    return (
      <Flex direction="column" style={{ flex: '1 1 auto', minWidth: 280 }}>
        <Flex
          align="center"
          justify="between"
          px="3"
          style={{ height: 38, flexShrink: 0, borderBottom: '1px solid var(--gray-a4)' }}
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
              <Flex direction="column" align="start" gap="2" px="2" py="3">
                <Text size="1" color="gray">
                  Enable the Live Translator extension in {shortName}.
                </Text>
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  color="gray"
                  onClick={() => void handleCopyExtensionsUrl(browserExtensionsUrl(bundle))}
                  style={{ cursor: 'pointer' }}
                >
                  <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
                  Copy {browserExtensionsUrl(bundle)}
                </Button>
              </Flex>
            ) : bState.tabs.length === 0 ? (
              <Box px="2" py="3">
                <Text size="1" color="gray" as="p">
                  No open tabs.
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
                    title={title}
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
      <Tooltip
        content={
          selectedApp
            ? selectedSourceSubtitle
              ? `${selectedApp.name} · ${selectedSourceSubtitle}`
              : selectedApp.name
            : 'Choose source'
        }
      >
        <Popover.Trigger>
          <Button
            variant="ghost"
            color="gray"
            size="2"
            className="no-drag"
            style={{
              margin: 0,
              height: 32,
              padding: '0 10px',
              flex: '0 1 auto',
              minWidth: 0,
              maxWidth: hasAnySubmenu ? 580 : 280,
              justifyContent: 'flex-start',
              cursor: 'pointer',
            }}
          >
            <Flex align="center" gap="2" minWidth="0">
              {selectedApp?.iconDataUrl ? (
                <img src={selectedApp.iconDataUrl} alt="" className="app-icon-sm" />
              ) : (
                <AppWindow size={15} strokeWidth={1.75} aria-hidden="true" style={{ flexShrink: 0 }} />
              )}
              <Text size="2" weight="medium" truncate>
                {selectedApp ? selectedSourceSubtitle || primaryLabel : 'Choose Source'}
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
      </Tooltip>

      <Popover.Content
        align="start"
        sideOffset={8}
        className="no-drag"
        onOpenAutoFocus={(e) => e.preventDefault()}
        style={{
          padding: 0,
          overflow: 'hidden',
          minWidth: 0,
          width: hasAnySubmenu ? 580 : 256,
          maxWidth: 'calc(100vw - 24px)',
        }}
      >
        {open && (
        <Flex align="stretch" style={{ width: '100%' }}>
          <Flex
            direction="column"
            style={{
              width: hasAnySubmenu ? 228 : '100%',
              minWidth: hasAnySubmenu ? 210 : undefined,
              flexShrink: 0,
            }}
          >
            <Flex
              align="center"
              justify="between"
              px="3"
              style={{ height: 38, flexShrink: 0, borderBottom: '1px solid var(--gray-a4)' }}
            >
              <Text size="1" weight="medium" color="gray">
                Apps
              </Text>
              <Tooltip content="Refresh apps">
                <IconButton
                  type="button"
                  size="1"
                  variant="ghost"
                  color="gray"
                  aria-label="Refresh apps"
                  disabled={refreshing}
                  onClick={() => void handleRefreshApps()}
                  style={{ cursor: 'pointer' }}
                >
                  {refreshing ? (
                    <Spinner size="1" />
                  ) : (
                    <RefreshCw size={12} strokeWidth={1.9} aria-hidden="true" />
                  )}
                </IconButton>
              </Tooltip>
            </Flex>

            <div className="source-list-scroll">
                {baseApps.length > 6 && (
                  <Box
                    style={{
                      position: 'sticky',
                      top: -6,
                      zIndex: 1,
                      marginTop: -6,
                      paddingTop: 6,
                      paddingBottom: 8,
                      background: 'var(--color-panel-solid)',
                      flexShrink: 0,
                    }}
                  >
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
                {filteredApps.length === 0 ? (
                  <Box px="2" py="4">
                    <Text size="2" color="gray" align="center" as="p">
                      {baseApps.length === 0
                        ? 'No media apps running.'
                        : 'No matches.'}
                    </Text>
                  </Box>
                ) : (
                  filteredApps.map((app) => {
                    const hasSub = controller.appHasSubmenu(app);
                    const isSelected = selectedApp?.pid === app.pid;
                    const isActive = activeApp?.pid === app.pid;
                    return (
                      <button
                        key={app.pid}
                        type="button"
                        className="source-row"
                        data-selected={isSelected}
                        data-highlighted={isActive && !isSelected}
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
                          <span className="live-dot" aria-label="Playing audio" />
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
                {(hiddenCount > 0 || showAllApps) && (
                  <Box pt="2" mt="auto" style={{ flexShrink: 0 }}>
                    <Separator size="4" mb="2" />
                    <button
                      type="button"
                      className="source-row"
                      onClick={() => {
                        setShowAllApps((prev) => !prev);
                        setQuery('');
                      }}
                    >
                      <span className="source-row-label" style={{ opacity: 0.72 }}>
                        {showAllApps ? 'Media only' : `Show all (${apps.length})`}
                      </span>
                    </button>
                  </Box>
                )}
            </div>
          </Flex>

          {hasAnySubmenu && (
            <>
              <div
                aria-hidden="true"
                style={{ width: 1, background: 'var(--gray-a4)', flexShrink: 0 }}
              />
              {activeApp ? (
                renderSubmenu(activeApp)
              ) : (
                <Flex
                  align="center"
                  justify="center"
                  style={{ flex: '1 1 auto', minWidth: 260, height: 338 }}
                >
                  <Text size="2" color="gray">
                    Select an app
                  </Text>
                </Flex>
              )}
            </>
          )}
        </Flex>
        )}
      </Popover.Content>
    </Popover.Root>
  );
});
