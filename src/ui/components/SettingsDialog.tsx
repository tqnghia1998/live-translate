import React, { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Card,
  Code,
  Dialog,
  Flex,
  Grid,
  IconButton,
  Kbd,
  SegmentedControl,
  Separator,
  Slider,
  Switch,
  Tabs,
  Text,
  TextField,
} from '@radix-ui/themes';
import { ExternalLink, RotateCcw, X } from 'lucide-react';
import type { TtsProvider } from '../../config/constants';
import type { MediaController, UISnapshot } from '../mediaController';

interface SettingsDialogProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: 'controls' | 'engine' | 'usage';
  onTabChange: (tab: 'controls' | 'engine' | 'usage') => void;
  focusApiKeySeq: number;
}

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

export const SettingsDialog: React.FC<SettingsDialogProps> = ({
  controller,
  snapshot,
  open,
  onOpenChange,
  activeTab,
  onTabChange,
  focusApiKeySeq,
}) => {
  const { state, usage, viewMode, captionsEnabled, preferredBgmVolumePct } = snapshot;

  const [apiKey, setApiKey] = useState('');
  const [cartesiaKey, setCartesiaKey] = useState('');
  const [ttsProvider, setTtsProvider] = useState<TtsProvider>('soniox');
  const [ttsSpeed, setTtsSpeed] = useState('1.15');
  const [saving, setSaving] = useState(false);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false;
      return;
    }
    if (hydratedRef.current || !state) return;
    hydratedRef.current = true;
    setTtsProvider(state.ttsProvider ?? 'soniox');
    const savedSpeed = state.ttsSpeed ?? 1.15;
    setTtsSpeed(String(savedSpeed));
    setApiKey('');
    setCartesiaKey('');
    void controller.refreshUsage();
  }, [open, state, controller]);

  useEffect(() => {
    if (open && activeTab === 'engine' && focusApiKeySeq > 0) {
      const id = window.setTimeout(() => apiKeyInputRef.current?.focus(), 60);
      return () => window.clearTimeout(id);
    }
  }, [open, activeTab, focusApiKeySeq]);

  useEffect(() => {
    if (open && activeTab === 'usage') {
      void controller.refreshUsage();
    }
  }, [open, activeTab, controller]);

  const soundMode = state?.playback.removeVoiceOnly ? 'bgm' : 'mute';

  const handleSaveEngine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const ok = await controller.saveCredentials({
        apiKey,
        ttsProvider,
        cartesiaApiKey: cartesiaKey,
        ttsSpeed: Number(ttsSpeed) || 1.15,
      });
      if (ok) {
        setApiKey('');
        setCartesiaKey('');
        onOpenChange(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const renderSwitchRow = (
    label: string,
    hint: string,
    checked: boolean,
    onCheckedChange: (next: boolean) => void
  ) => (
    <Flex align="center" justify="between" gap="4">
      <Flex direction="column" gap="1">
        <Text size="2" weight="medium">
          {label}
        </Text>
        <Text size="1" color="gray">
          {hint}
        </Text>
      </Flex>
      <Switch checked={checked} onCheckedChange={onCheckedChange} style={{ cursor: 'pointer' }} />
    </Flex>
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="460px" className="no-drag">
        <Flex align="center" justify="between" mb="3">
          <Flex align="center" gap="2">
            <Dialog.Title mb="0" size="4">
              Settings
            </Dialog.Title>
            {state?.providerLabel && (
              <Badge size="1" variant="soft" color="teal">
                {state.providerLabel}
              </Badge>
            )}
          </Flex>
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
          value={activeTab}
          onValueChange={(val) => onTabChange(val as 'controls' | 'engine' | 'usage')}
        >
          <Tabs.List mb="4">
            <Tabs.Trigger value="controls" style={{ cursor: 'pointer' }}>
              Audio &amp; View
            </Tabs.Trigger>
            <Tabs.Trigger value="engine" style={{ cursor: 'pointer' }}>
              Engine &amp; Keys
            </Tabs.Trigger>
            <Tabs.Trigger value="usage" style={{ cursor: 'pointer' }}>
              Usage
            </Tabs.Trigger>
          </Tabs.List>

          {/* Tab 1: Audio & View */}
          <Tabs.Content value="controls">
            <Flex direction="column" gap="4">
              <Flex direction="column" gap="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Original Audio
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    value={soundMode}
                    onValueChange={(val) => {
                      if (val === 'bgm' || val === 'mute') {
                        void controller.setSoundMode(val);
                      }
                    }}
                  >
                    <SegmentedControl.Item value="bgm" style={{ cursor: 'pointer' }}>
                      Keep BGM
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="mute" style={{ cursor: 'pointer' }}>
                      Mute
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>
                <Text size="1" color="gray">
                  {soundMode === 'bgm'
                    ? 'AI removes original speech while preserving music and background sound.'
                    : 'Mutes the captured app completely so only translated speech plays.'}
                </Text>
              </Flex>

              <Flex direction="column" gap="2" style={{ opacity: soundMode === 'bgm' ? 1 : 0.45 }}>
                <Flex align="center" justify="between">
                  <Text size="2" weight="medium">
                    Background Volume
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
                  disabled={soundMode !== 'bgm'}
                  value={[preferredBgmVolumePct]}
                  onValueChange={([val]) => controller.setBgmVolumePct(val)}
                />
              </Flex>

              <Separator size="4" />

              <Flex direction="column" gap="2">
                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Display Mode
                  </Text>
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
                        Stick to Video
                      </SegmentedControl.Item>
                    )}
                    <SegmentedControl.Item value="audio" style={{ cursor: 'pointer' }}>
                      Audio Only
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>
                <Text size="1" color="gray">
                  {viewMode === 'sticky'
                    ? 'Pins a click-through video overlay onto Chrome/Edge players with hover controls inside the video.'
                    : viewMode === 'cinema'
                      ? 'Shows lip-synced delayed video inside the Live Translator window.'
                      : 'Compact audio and captions view without delayed video relay.'}
                </Text>
              </Flex>

              <Flex direction="column" gap="3">
                {renderSwitchRow(
                  'Live Captions',
                  'Display source and translated subtitles on stage',
                  captionsEnabled,
                  (checked) => controller.setCaptionsEnabled(checked)
                )}
                {renderSwitchRow(
                  'Voice Output',
                  'Speak translated audio aloud in real time',
                  state?.playback.playTranslatedVoice !== false,
                  (checked) => void controller.setPlayTranslatedVoice(checked)
                )}
                {renderSwitchRow(
                  'Multi-Speaker Voices',
                  'Detect speakers and assign pitch-matched voices',
                  state?.multiSpeakerVoices !== false,
                  (checked) => void controller.setMultiSpeakerVoices(checked)
                )}
                {renderSwitchRow(
                  'Always on Top',
                  'Keep Live Translator floating above other windows',
                  Boolean(state?.pinned),
                  () => void controller.togglePin()
                )}
              </Flex>

              <Separator size="4" />

              <Flex align="center" justify="between">
                <Flex align="center" gap="3">
                  <Text size="1" color="gray">
                    <Kbd size="1">⌘⇧T</Kbd> Start / Stop
                  </Text>
                  <Text size="1" color="gray">
                    <Kbd size="1">⌘⇧M</Kbd> Mute / BGM
                  </Text>
                  {state?.platform === 'darwin' && (
                    <Text size="1" color="gray">
                      <Kbd size="1">⌘⇧O</Kbd> Stick
                    </Text>
                  )}
                </Flex>
              </Flex>
            </Flex>
          </Tabs.Content>

          {/* Tab 2: Engine & Keys */}
          <Tabs.Content value="engine">
            <form onSubmit={(e) => void handleSaveEngine(e)}>
              <Flex direction="column" gap="4">
                <Flex direction="column" gap="1">
                  <Text as="label" size="2" weight="medium" htmlFor="soniox-api-key">
                    Soniox API Key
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
                        ? '•••••••• (saved — enter new key to replace)'
                        : 'Enter SONIOX_API_KEY'
                    }
                  />
                </Flex>

                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Voice Engine
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    value={ttsProvider}
                    onValueChange={(val) =>
                      setTtsProvider(val === 'cartesia' ? 'cartesia' : 'soniox')
                    }
                  >
                    <SegmentedControl.Item value="soniox" style={{ cursor: 'pointer' }}>
                      Soniox (tts-rt-v2)
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="cartesia" style={{ cursor: 'pointer' }}>
                      Cartesia (Sonic 3.6)
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>

                {ttsProvider === 'cartesia' && (
                  <Flex direction="column" gap="1">
                    <Text as="label" size="2" weight="medium" htmlFor="cartesia-api-key">
                      Cartesia API Key
                    </Text>
                    <TextField.Root
                      id="cartesia-api-key"
                      type="password"
                      autoComplete="off"
                      value={cartesiaKey}
                      onChange={(e) => setCartesiaKey(e.target.value)}
                      placeholder={
                        state?.hasCartesiaKey
                          ? '•••••••• (saved — enter new key to replace)'
                          : 'Enter CARTESIA_API_KEY'
                      }
                    />
                  </Flex>
                )}

                <Flex align="center" justify="between" gap="3">
                  <Text size="2" weight="medium">
                    Voice Speed
                  </Text>
                  <SegmentedControl.Root
                    size="1"
                    value={ttsSpeed}
                    onValueChange={setTtsSpeed}
                  >
                    {!['1', '1.15', '1.3'].includes(ttsSpeed) && (
                      <SegmentedControl.Item value={ttsSpeed} style={{ cursor: 'pointer' }}>
                        {ttsSpeed}x
                      </SegmentedControl.Item>
                    )}
                    <SegmentedControl.Item value="1" style={{ cursor: 'pointer' }}>
                      1.0x
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="1.15" style={{ cursor: 'pointer' }}>
                      1.15x
                    </SegmentedControl.Item>
                    <SegmentedControl.Item value="1.3" style={{ cursor: 'pointer' }}>
                      1.3x
                    </SegmentedControl.Item>
                  </SegmentedControl.Root>
                </Flex>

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
                    disabled={saving}
                    style={{ cursor: 'pointer' }}
                  >
                    {saving ? 'Saving…' : 'Save Changes'}
                  </Button>
                </Flex>
              </Flex>
            </form>
          </Tabs.Content>

          {/* Tab 3: Usage & Estimated Cost */}
          <Tabs.Content value="usage">
            <Flex direction="column" gap="4">
              <Grid columns="3" gap="3">
                {[
                  { label: 'Session', bucket: usage?.session },
                  { label: 'Today', bucket: usage?.today },
                  { label: 'All-Time', bucket: usage?.allTime },
                ].map(({ label, bucket }) => (
                  <Card key={label} size="1" variant="surface">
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
                <Text size="1" color="gray">
                  Estimated from <Code size="1">stt-rt-v6</Code> (~$0.18/hr) +{' '}
                  <Code size="1">tts-rt-v2</Code> (~$0.60/hr).
                </Text>
              </Box>

              <Separator size="4" />

              <Flex align="center" justify="between">
                <Button
                  size="2"
                  variant="soft"
                  color="gray"
                  type="button"
                  onClick={() => void controller.resetUsage()}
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
        </Tabs.Root>
      </Dialog.Content>
    </Dialog.Root>
  );
};
