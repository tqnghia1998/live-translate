import { describe, expect, it } from 'vitest';
import type { AppWindowInfo } from '../src/video/windowCapture';
import {
  isExplicitZoomShareTitle,
  isZoomLobbyOrUtilityTitle,
  pickZoomSharedScreenWindow,
  sortZoomWindowsForMenu,
} from '../src/video/zoomWindows';

function win(windowId: number, title: string, width: number, height: number): AppWindowInfo {
  return { windowId, title, width, height, x: 0, y: 0 };
}

describe('Zoom shared screen window selection', () => {
  it('prefers explicit shared-screen windows over Zoom Meeting and Zoom Workplace', () => {
    const lobby = win(1, 'Zoom Workplace', 1400, 900);
    const meeting = win(2, 'Zoom Meeting', 1280, 720);
    const share = win(3, "Viewing Alice's screen", 1200, 700);
    expect(isExplicitZoomShareTitle(share.title)).toBe(true);
    expect(isExplicitZoomShareTitle('共享屏幕')).toBe(true);
    expect(pickZoomSharedScreenWindow([lobby, meeting, share])).toEqual(share);
  });

  it('picks the larger Zoom Meeting window in dual-monitor mode and ignores lobby/chat/participants', () => {
    const lobby = win(10, 'Zoom Workplace', 1920, 1080);
    const chat = win(11, 'Meeting Chat', 400, 700);
    const participants = win(12, 'Participants (14)', 360, 680);
    const gallery = win(13, 'Zoom Meeting', 800, 600);
    const stage = win(14, 'Zoom Meeting', 1600, 900);

    expect(isZoomLobbyOrUtilityTitle(lobby.title)).toBe(true);
    expect(isZoomLobbyOrUtilityTitle(chat.title)).toBe(true);
    expect(isZoomLobbyOrUtilityTitle(participants.title)).toBe(true);
    expect(pickZoomSharedScreenWindow([lobby, chat, participants, gallery, stage])).toEqual(stage);
  });

  it('returns null when only the Zoom Workplace lobby or utility panels are open', () => {
    const lobby = win(20, 'Zoom Workplace', 1440, 900);
    const settings = win(21, 'Settings', 800, 600);
    const chat = win(22, 'Chat', 420, 640);
    expect(pickZoomSharedScreenWindow([lobby, settings, chat])).toBeNull();
  });

  it('filters out Zoom Workplace lobby/utility windows and sorts shared screens before meetings', () => {
    const lobby = win(1, 'Zoom Workplace', 1920, 1080);
    const chat = win(4, 'Meeting Chat', 420, 680);
    const tiny = win(5, 'Zoom Meeting', 180, 100);
    const meeting = win(2, 'Zoom Meeting', 1280, 720);
    const share = win(3, 'Screen Share', 1280, 720);
    expect(sortZoomWindowsForMenu([lobby, chat, tiny, meeting, share]).map((w) => w.windowId)).toEqual([
      3, 2,
    ]);
  });

  it('hides a lone untitled window but keeps multiple large untitled windows', () => {
    const loneUntitled = win(30, '', 1440, 900);
    expect(sortZoomWindowsForMenu([loneUntitled])).toEqual([]);

    const stage = win(31, '', 1600, 900);
    const gallery = win(32, '', 1200, 800);
    const smallOverlay = win(33, '', 300, 200);
    expect(sortZoomWindowsForMenu([smallOverlay, gallery, stage]).map((w) => w.windowId)).toEqual([
      31, 32,
    ]);
  });
});
