import React, { useEffect, useRef, useState } from 'react';
import {
  AlertDialog,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Dialog,
  Flex,
  IconButton,
  Select,
  Separator,
  Slider,
  Text,
  TextField,
} from '@radix-ui/themes';
import {
  AlertCircle,
  Copy,
  Info,
  LogOut,
  Server,
  X,
} from 'lucide-react';
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from '../../config/constants';
import type { Speaking } from '../../share/protocol';
import type { MediaController, UISnapshot } from '../mediaController';
import { LANG_DISPLAY_NAMES } from '../mediaController';

interface RoomsDialogProps {
  controller: MediaController;
  snapshot: UISnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenServerSettings: () => void;
}

const ALL_LANGUAGES: SupportedLanguage[] = SUPPORTED_LANGUAGES.map((l) => l.code);

export const RoomsDialog: React.FC<RoomsDialogProps> = ({
  controller,
  snapshot,
  open,
  onOpenChange,
  onOpenServerSettings,
}) => {
  const { state, selectedApp, roomState, roomCaption } = snapshot;

  const [invite, setInvite] = useState('');
  const [selectedLangs, setSelectedLangs] = useState<SupportedLanguage[]>(['en']);
  const [resumeLang, setResumeLang] = useState<SupportedLanguage>('en');
  const [roomVol, setRoomVol] = useState(100);
  const [speaking, setSpeaking] = useState<Speaking>('listen-only');
  const [consent, setConsent] = useState(false);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeLevel, setNoticeLevel] = useState<'info' | 'error'>('info');
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [pendingChannelSwitch, setPendingChannelSwitch] = useState<SupportedLanguage | null>(null);

  const hydratedRef = useRef(false);
  const prevRoomLangRef = useRef<SupportedLanguage | null | undefined>(undefined);
  const prevConsentSourceRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      if (hydratedRef.current) {
        hydratedRef.current = false;
        setInvite('');
      }
      return;
    }
    if (hydratedRef.current || !state) return;
    hydratedRef.current = true;
    setInvite('');
    setNotice(roomState?.notice ?? '');
    setNoticeLevel('info');
    const fallback = state.targetLanguage ?? 'en';
    setSelectedLangs((prev) => (prev.length > 0 ? prev : [fallback]));
  }, [open, state, roomState?.notice]);

  useEffect(() => {
    if (!roomState) return;
    if (prevRoomLangRef.current !== roomState.language || roomState.publisher !== 'off') {
      setConsent(false);
    }
    prevRoomLangRef.current = roomState.language;
    if (roomState.ownedLanguages.length > 0 && !roomState.ownedLanguages.includes(resumeLang)) {
      setResumeLang(roomState.ownedLanguages[0]);
    }
    if (roomState.notice) {
      setNotice(roomState.notice);
      setNoticeLevel('info');
    }
  }, [roomState]);

  useEffect(() => {
    const sourceName = selectedApp?.name;
    if (prevConsentSourceRef.current !== sourceName) {
      prevConsentSourceRef.current = sourceName;
      setConsent(false);
    }
  }, [selectedApp?.name]);

  const runAction = async (action: () => Promise<void>, done?: string) => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    setNoticeLevel('info');
    try {
      await action();
      if (done) {
        setNotice(done);
        setNoticeLevel('info');
      }
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/,
        ''
      );
      setNotice(msg || 'Action failed.');
      setNoticeLevel('error');
    } finally {
      setBusy(false);
    }
  };

  const toggleLanguageChoice = (code: SupportedLanguage, checked: boolean) => {
    setSelectedLangs((prev) =>
      checked ? (prev.includes(code) ? prev : [...prev, code]) : prev.filter((c) => c !== code)
    );
  };

  const language = roomState?.language;
  const publisher = roomState?.publisher ?? 'off';
  const ended = roomState?.state === 'ended';
  const roomStatusLabel = ended
    ? 'Ended'
    : roomState?.state === 'waiting'
      ? 'Waiting'
      : roomState?.state === 'live'
        ? roomState.provider === 'ready'
          ? 'Live'
          : roomState.provider === 'unavailable'
            ? 'Unavailable'
            : 'Connecting'
        : 'Connecting';

  const statusColor: 'teal' | 'amber' | 'red' | 'gray' =
    ended || roomState?.provider === 'unavailable'
      ? 'red'
      : roomState?.state === 'live' && roomState.provider === 'ready'
        ? 'teal'
        : 'amber';

  const sourceName = selectedApp?.name;
  const consentText = sourceName
    ? `Send ${sourceName} audio to this room's server for translation.`
    : 'Choose a source app in the top bar first.';

  const handleSelectChannel = (nextLang: SupportedLanguage) => {
    if (publisher !== 'off') {
      setPendingChannelSwitch(nextLang);
      return;
    }
    void runAction(() => controller.selectRoomLanguage(nextLang));
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Content maxWidth="480px" className="no-drag">
          <Flex align="center" justify="between" mb="3">
            <Dialog.Title mb="0" size="4">
              Rooms
            </Dialog.Title>
            <Dialog.Close>
              <IconButton
                size="1"
                variant="ghost"
                color="gray"
                aria-label="Close rooms"
                style={{ cursor: 'pointer' }}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </IconButton>
            </Dialog.Close>
          </Flex>

          <Flex direction="column" gap="4">
            {!language ? (
              <>
                {roomState && roomState.ownedLanguages.length > 0 && (
                  <Card size="1" variant="surface">
                    <Flex align="center" justify="between" gap="2" wrap="wrap">
                      <Text size="2" weight="medium">
                        Your room
                      </Text>
                      <Flex align="center" gap="2">
                        <Select.Root
                          size="1"
                          value={resumeLang}
                          onValueChange={(val) => setResumeLang(val as SupportedLanguage)}
                        >
                          <Select.Trigger variant="soft" color="gray" />
                          <Select.Content position="popper">
                            {roomState.ownedLanguages.map((code) => (
                              <Select.Item key={code} value={code}>
                                {LANG_DISPLAY_NAMES[code]}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        <Button
                          size="1"
                          variant="soft"
                          color="teal"
                          disabled={busy}
                          onClick={() =>
                            void runAction(() => controller.selectRoomLanguage(resumeLang))
                          }
                          style={{ cursor: 'pointer' }}
                        >
                          Rejoin
                        </Button>
                      </Flex>
                    </Flex>
                  </Card>
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runAction(async () => {
                      await controller.joinRoom(invite);
                      setInvite('');
                    });
                  }}
                >
                  <Flex direction="column" gap="2">
                    <Text as="label" size="2" weight="medium" htmlFor="room-invite-input">
                      Join room
                    </Text>
                    <Flex gap="2">
                      <Box style={{ flex: 1 }}>
                        <TextField.Root
                          id="room-invite-input"
                          type="password"
                          required
                          autoComplete="off"
                          placeholder="Paste invite link"
                          value={invite}
                          onChange={(e) => setInvite(e.target.value)}
                        />
                      </Box>
                      <Button
                        type="submit"
                        variant="solid"
                        color="teal"
                        disabled={busy || !invite.trim()}
                        style={{ cursor: 'pointer' }}
                      >
                        Join
                      </Button>
                    </Flex>
                  </Flex>
                </form>

                <Separator size="4" />

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runAction(async () => {
                      if (!state?.serverOrigin) {
                        onOpenServerSettings();
                        return;
                      }
                      await controller.createRoom(selectedLangs);
                    });
                  }}
                >
                  <Flex direction="column" gap="3">
                    <Text size="2" weight="medium">
                      Create room
                    </Text>
                    <Flex gap="3" wrap="wrap">
                      {ALL_LANGUAGES.map((code) => (
                        <Text as="label" size="2" key={code} style={{ cursor: 'pointer' }}>
                          <Flex align="center" gap="2">
                            <Checkbox
                              checked={selectedLangs.includes(code)}
                              onCheckedChange={(checked) =>
                                toggleLanguageChoice(code, checked === true)
                              }
                            />
                            {LANG_DISPLAY_NAMES[code]}
                          </Flex>
                        </Text>
                      ))}
                    </Flex>
                    <Box>
                      <Button
                        type="submit"
                        variant="soft"
                        color="teal"
                        disabled={busy || selectedLangs.length === 0}
                        style={{ cursor: 'pointer' }}
                      >
                        Create Room
                      </Button>
                    </Box>
                  </Flex>
                </form>
              </>
            ) : (
              <>
                <Card size="2" variant="surface">
                  <Flex direction="column" gap="3">
                    <Flex align="center" justify="between" gap="2" wrap="wrap">
                      <Flex align="center" gap="2">
                        {roomState && roomState.languages.length > 1 ? (
                          <Select.Root
                            size="2"
                            value={language}
                            onValueChange={(val) =>
                              handleSelectChannel(val as SupportedLanguage)
                            }
                          >
                            <Select.Trigger variant="soft" color="gray" aria-label="Room channel" />
                            <Select.Content position="popper">
                              {roomState.languages.map((code) => (
                                <Select.Item key={code} value={code}>
                                  {LANG_DISPLAY_NAMES[code]}
                                </Select.Item>
                              ))}
                            </Select.Content>
                          </Select.Root>
                        ) : (
                          <Text size="3" weight="bold">
                            {LANG_DISPLAY_NAMES[language]}
                          </Text>
                        )}
                        <Badge size="1" variant="soft" color={statusColor}>
                          {roomStatusLabel}
                        </Badge>
                      </Flex>

                      <Button
                        size="1"
                        variant="soft"
                        color="gray"
                        disabled={busy}
                        onClick={() => void runAction(() => controller.leaveRoom())}
                        style={{ cursor: 'pointer' }}
                      >
                        <LogOut size={13} strokeWidth={1.75} aria-hidden="true" />
                        Leave
                      </Button>
                    </Flex>

                    <Flex gap="2" wrap="wrap">
                      {roomState?.canCopy && !ended && (
                        <Button
                          size="1"
                          variant="surface"
                          color="gray"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () => controller.copyRoomInvite('listen'),
                              'Listener link copied.'
                            )
                          }
                          style={{ cursor: 'pointer' }}
                        >
                          <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
                          Listener link
                        </Button>
                      )}
                      {roomState?.ownsChannel && !ended && (
                        <Button
                          size="1"
                          variant="surface"
                          color="gray"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () => controller.copyRoomInvite('publish'),
                              'Publisher link copied.'
                            )
                          }
                          style={{ cursor: 'pointer' }}
                        >
                          <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
                          Publisher link
                        </Button>
                      )}
                    </Flex>

                    <Flex direction="column" gap="1">
                      <Flex align="center" justify="between">
                        <Text size="1" color="gray">
                          Volume
                        </Text>
                        <Text size="1" color="gray" className="tabular-nums">
                          {roomVol}%
                        </Text>
                      </Flex>
                      <Slider
                        size="1"
                        min={0}
                        max={100}
                        value={[roomVol]}
                        onValueChange={([v]) => {
                          setRoomVol(v);
                          controller.setRoomVolume(v);
                        }}
                      />
                    </Flex>

                    {roomCaption && (
                      <Box
                        p="2"
                        style={{
                          borderRadius: 'var(--radius-3)',
                          background: 'var(--gray-a3)',
                        }}
                      >
                        <Text size="2">{roomCaption}</Text>
                      </Box>
                    )}
                  </Flex>
                </Card>

                {roomState?.canPublish && publisher === 'off' && !ended && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void runAction(() => controller.volunteerRoomPublisher(speaking, consent));
                    }}
                  >
                    <Flex direction="column" gap="3">
                      <Flex align="center" justify="between" gap="3">
                        <Text size="2" weight="medium">
                          Participation
                        </Text>
                        <Select.Root
                          size="2"
                          value={speaking}
                          onValueChange={(v) => setSpeaking(v as Speaking)}
                        >
                          <Select.Trigger variant="soft" color="gray" />
                          <Select.Content position="popper">
                            <Select.Item value="listen-only">Listen only</Select.Item>
                            <Select.Item value="target-language">
                              Speak only the channel language
                            </Select.Item>
                          </Select.Content>
                        </Select.Root>
                      </Flex>

                      <Text as="label" size="2" color="gray" style={{ cursor: 'pointer' }}>
                        <Flex align="start" gap="2">
                          <Checkbox
                            mt="1"
                            checked={consent}
                            onCheckedChange={(c) => setConsent(c === true)}
                          />
                          <span>{consentText}</span>
                        </Flex>
                      </Text>

                      <Box>
                        <Button
                          type="submit"
                          size="2"
                          variant="solid"
                          color="teal"
                          disabled={busy || !sourceName || !consent}
                          style={{ cursor: 'pointer' }}
                        >
                          Share audio
                        </Button>
                      </Box>
                    </Flex>
                  </form>
                )}

                {publisher !== 'off' && (
                  <Card size="1" variant="surface">
                    <Flex direction="column" gap="2">
                      <Text size="2" weight="medium">
                        {publisher === 'active'
                          ? `Sharing ${roomState?.source ?? 'app'} audio`
                          : publisher === 'backup'
                            ? `Backup ready: ${roomState?.source ?? 'app'}`
                            : 'Checking capture permissions'}
                      </Text>
                      <Flex gap="2" wrap="wrap">
                        {publisher === 'active' && (
                          <Button
                            size="1"
                            variant="soft"
                            color="gray"
                            disabled={busy}
                            onClick={() =>
                              void runAction(() => controller.sendRoomCommand('handoff'))
                            }
                            style={{ cursor: 'pointer' }}
                          >
                            Hand off
                          </Button>
                        )}
                        <Button
                          size="1"
                          variant="soft"
                          color="red"
                          disabled={busy}
                          onClick={() => void runAction(() => controller.withdrawRoomPublisher())}
                          style={{ cursor: 'pointer' }}
                        >
                          Stop sharing
                        </Button>
                      </Flex>
                    </Flex>
                  </Card>
                )}

                {roomState?.ownsChannel && !ended && (
                  <Box>
                    <Button
                      size="2"
                      variant="soft"
                      color="red"
                      disabled={busy}
                      onClick={() => setConfirmEndOpen(true)}
                      style={{ cursor: 'pointer' }}
                    >
                      End channel
                    </Button>
                  </Box>
                )}
              </>
            )}

            <Separator size="4" />

            {/* Translation server link (configured in Settings -> Engine & Keys) */}
            <Flex align="center" justify="between" gap="3">
              <Flex align="center" gap="2" minWidth="0">
                <Server size={14} strokeWidth={1.75} aria-hidden="true" />
                <Text size="2" weight="medium">
                  Server
                </Text>
                <Badge size="1" variant="soft" color={state?.useServer ? 'teal' : state?.serverOrigin ? 'gray' : 'amber'}>
                  {state?.useServer ? 'Active' : state?.serverOrigin ? 'Saved' : 'Not set'}
                </Badge>
              </Flex>
              <Button
                variant="soft"
                color="gray"
                size="1"
                type="button"
                onClick={onOpenServerSettings}
                style={{ cursor: 'pointer' }}
              >
                {state?.serverOrigin ? 'Configure' : 'Set up'}
              </Button>
            </Flex>

            {notice && (
              <Callout.Root size="1" color={noticeLevel === 'error' ? 'red' : 'teal'} variant="soft">
                <Callout.Icon>
                  {noticeLevel === 'error' ? (
                    <AlertCircle size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Info size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </Callout.Icon>
                <Callout.Text>{notice}</Callout.Text>
              </Callout.Root>
            )}
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      {/* Radix AlertDialog replacing window.confirm for ending a channel */}
      <AlertDialog.Root open={confirmEndOpen} onOpenChange={setConfirmEndOpen}>
        <AlertDialog.Content maxWidth="360px" className="no-drag">
          <AlertDialog.Title>End channel?</AlertDialog.Title>
          <AlertDialog.Description size="2" color="gray">
            Disconnects everyone in this channel immediately.
          </AlertDialog.Description>
          <Flex gap="2" mt="4" justify="end">
            <AlertDialog.Cancel>
              <Button variant="soft" color="gray" style={{ cursor: 'pointer' }}>
                Cancel
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button
                variant="solid"
                color="red"
                style={{ cursor: 'pointer' }}
                onClick={() => void runAction(() => controller.sendRoomCommand('end'))}
              >
                End Channel
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>

      {/* Radix AlertDialog replacing window.confirm for switching channels while publishing */}
      <AlertDialog.Root
        open={pendingChannelSwitch !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setPendingChannelSwitch(null);
        }}
      >
        <AlertDialog.Content maxWidth="360px" className="no-drag">
          <AlertDialog.Title>Switch channel?</AlertDialog.Title>
          <AlertDialog.Description size="2" color="gray">
            Stops sharing audio in the current channel and joins{' '}
            {pendingChannelSwitch ? LANG_DISPLAY_NAMES[pendingChannelSwitch] : 'another channel'}.
          </AlertDialog.Description>
          <Flex gap="2" mt="4" justify="end">
            <AlertDialog.Cancel>
              <Button variant="soft" color="gray" style={{ cursor: 'pointer' }}>
                Stay
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button
                variant="solid"
                color="teal"
                style={{ cursor: 'pointer' }}
                onClick={() => {
                  const target = pendingChannelSwitch;
                  setPendingChannelSwitch(null);
                  if (target) void runAction(() => controller.selectRoomLanguage(target));
                }}
              >
                Switch
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
};
