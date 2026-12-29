---
title: OS Permissions & Audio
description: One-time macOS permission setup, Windows mute tip, and how Live Translator always restores your app's sound.
---

## macOS (14.2 or newer)

The first time you translate an app on macOS, the system asks for **Screen & System Audio Recording** permission. macOS uses this single switch for both per-app audio and clean window capture.

1. Open **System Settings → Privacy & Security → Screen & System Audio Recording**.
2. Turn the switch **ON** for **Live Translator** (or your terminal when running `npm run dev` from source).
3. Quit and reopen the app if macOS prompts you to restart.

Live Translator only listens to the single app you select and never records or uploads your screen.

## Windows (10 / 11)

Per-app audio capture works out of the box on Windows 10 (Build 20348+) and Windows 11.

### Muting the original app on Windows

Because Windows captures an app's audio *after* its volume slider, muting the app in Windows Volume Mixer would also silence the audio Live Translator needs to hear.

If you want to silence the original app on your speakers while still translating it:

1. Set up a silent virtual audio output device on Windows.
2. Copy its device ID into `TRANSLATOR_NULL_ENDPOINT_ID` inside `.env`.

Live Translator sends the app's original sound to that silent output while translating and switches it right back when you stop.

## Always restores your app's sound

You never have to worry about an app getting stuck on mute:

- Clicking **Stop**, clicking **Pause**, closing the window, or quitting the app immediately restores the original app's sound.
- Even if the app closes unexpectedly, the background audio helper detects it right away and unmutes your app automatically.
