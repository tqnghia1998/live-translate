---
title: Troubleshooting
description: Quick fixes for the most common setup, audio, and browser issues.
---

## macOS: No sound or blank video window

1. Open **System Settings → Privacy & Security → Screen & System Audio Recording** and make sure **Electron** (or **Live Translator**) is turned **ON**.
2. Fully quit (`⌘Q`) and reopen the app.
3. Make sure your Mac is running **macOS 14.2 or newer**.

## Windows: Muting the app silences translation too

Don't mute the app in Windows Volume Mixer — Windows stops sending audio to loopback capture when muted. Instead, route the app to a silent virtual audio device using `TRANSLATOR_NULL_ENDPOINT_ID` in `.env` (see [OS Permissions & Audio](/live-translate/docs/getting-started/os-permissions/)).

## Chrome or Edge tabs aren't showing up

1. Run `npm run build`, then load `extensions/youtube-player` in `chrome://extensions` or `edge://extensions` with **Developer mode** enabled.
2. Click **Reload** on the extension if you already installed an older version.
3. Only normal web pages (`http://` or `https://`) appear in the tab list — for browser settings pages or local files, choose **Whole Window**.
4. Copy-protected streaming sites (like Netflix) block browser video capture, so the preview pauses while audio translation keeps running.

## Keep BGM switched back to Mute on its own

If your computer gets too busy to separate vocals in real time, Live Translator automatically switches back to **Mute Original** so translation doesn't lag behind. You can turn **Keep BGM** back on anytime.

## Audio paused for a while and reconnected

If a call or video stays silent for a long stretch, Live Translator automatically keeps the connection alive and reconnects quietly on its own if your Wi-Fi drops — no need to restart.
