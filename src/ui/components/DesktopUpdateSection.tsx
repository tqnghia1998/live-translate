import React, { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Callout,
  Card,
  Flex,
  Progress,
  Text,
} from '@radix-ui/themes';
import { AlertCircle, CheckCircle2, Info, RefreshCw, RotateCw } from 'lucide-react';
import { isTauriRuntime } from '../tauriBridge';
import {
  checkDesktopForUpdates,
  getAppVersion,
  installDesktopUpdate,
  useDesktopUpdateState,
} from '../updater';

export const DesktopUpdateSection: React.FC = () => {
  const desktopUpdateState = useDesktopUpdateState();
  const [appVersion, setAppVersion] = useState('');
  const [actionError, setActionError] = useState('');
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void getAppVersion().then(setAppVersion);
  }, []);

  useEffect(() => {
    if (desktopUpdateState.status !== 'error') {
      setActionError('');
    }
  }, [desktopUpdateState.status]);

  if (!isTauriRuntime()) return null;

  const isChecking = desktopUpdateState.status === 'checking';
  const isDownloading =
    desktopUpdateState.status === 'available' ||
    desktopUpdateState.status === 'downloading';
  const isReady = desktopUpdateState.status === 'downloaded';

  const errorMessage =
    actionError ||
    (desktopUpdateState.status === 'error'
      ? desktopUpdateState.errorMessage || 'Failed to check for updates.'
      : '');

  const progressPercent = Math.max(
    0,
    Math.min(100, Math.round(desktopUpdateState.progressPercent ?? 0)),
  );

  const handleCheck = async () => {
    setActionError('');
    try {
      await checkDesktopForUpdates();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to check for updates.',
      );
    }
  };

  const handleRestartToUpdate = async () => {
    setRestarting(true);
    setActionError('');
    try {
      await installDesktopUpdate();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to install update and restart.',
      );
      setRestarting(false);
    }
  };

  const statusText = errorMessage
    ? errorMessage
    : isReady
      ? `Version v${desktopUpdateState.version ?? ''} is ready. Restart to install it.`
      : isDownloading
        ? `Downloading v${desktopUpdateState.version ?? ''}… ${progressPercent}%`
        : isChecking
          ? 'Checking for updates…'
          : desktopUpdateState.status === 'not-available'
            ? 'You are on the latest version.'
            : desktopUpdateState.version
              ? `New version v${desktopUpdateState.version} is available.`
              : '';

  const calloutColor: 'red' | 'teal' | 'green' = errorMessage
    ? 'red'
    : isChecking || isDownloading
      ? 'teal'
      : 'green';

  const buttonLabel = restarting
    ? 'Restarting…'
    : isReady
      ? 'Restart to Update'
      : isDownloading
        ? 'Downloading…'
        : isChecking
          ? 'Checking…'
          : 'Check for Updates';

  return (
    <Flex direction="column" gap="4">
      <Card size="2" variant="surface">
        <Flex direction="column" gap="4">
          <Flex align="center" justify="between" gap="3" wrap="wrap">
            <Flex direction="column" gap="1">
              <Text className="settings-eyebrow">App Version</Text>
              <Text size="2" weight="medium" color="gray" className="tabular-nums settings-version-mono">
                v{appVersion || '…'}
              </Text>
            </Flex>
            <Button
              type="button"
              size="2"
              variant={isReady ? 'solid' : 'soft'}
              color={isReady ? 'teal' : 'gray'}
              disabled={isChecking || isDownloading || restarting}
              onClick={() => void (isReady ? handleRestartToUpdate() : handleCheck())}
              style={{
                cursor: isChecking || isDownloading || restarting ? 'wait' : 'pointer',
              }}
            >
              {isReady ? (
                <RotateCw
                  size={14}
                  strokeWidth={1.9}
                  className={restarting ? 'icon-spin' : undefined}
                  aria-hidden="true"
                />
              ) : (
                <RefreshCw
                  size={14}
                  strokeWidth={1.75}
                  className={isChecking || isDownloading ? 'icon-spin' : undefined}
                  aria-hidden="true"
                />
              )}
              <span>{buttonLabel}</span>
            </Button>
          </Flex>

          {(desktopUpdateState.status !== 'idle' || Boolean(errorMessage)) && statusText && (
            <Callout.Root
              size="1"
              color={calloutColor}
              variant="soft"
              className="selectable-text"
            >
              <Callout.Icon>
                {errorMessage ? (
                  <AlertCircle size={14} strokeWidth={1.75} aria-hidden="true" />
                ) : isChecking || isDownloading ? (
                  <Info size={14} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
              </Callout.Icon>
              <Callout.Text>{statusText}</Callout.Text>
            </Callout.Root>
          )}

          {isDownloading && (
            <Flex direction="column" gap="1">
              <Flex align="center" justify="between">
                <Text size="1" color="gray">
                  Downloading update…
                </Text>
                <Text size="1" color="gray" className="tabular-nums">
                  {progressPercent}%
                </Text>
              </Flex>
              <Progress size="1" color="teal" value={progressPercent} max={100} />
            </Flex>
          )}

          {desktopUpdateState.body &&
            desktopUpdateState.status !== 'not-available' &&
            !errorMessage && (
              <Box className="settings-release-notes">
                <Flex direction="column" gap="1">
                  <Text size="1" weight="bold">
                    Release Notes
                  </Text>
                  <Text
                    size="1"
                    color="gray"
                    className="selectable-text"
                    style={{ whiteSpace: 'pre-wrap' }}
                  >
                    {desktopUpdateState.body}
                  </Text>
                </Flex>
              </Box>
            )}
        </Flex>
      </Card>

      <Text size="1" color="gray">
        Signed updates are checked automatically on launch and every 30 minutes, then downloaded
        in the background so you can restart when ready.
      </Text>
    </Flex>
  );
};
