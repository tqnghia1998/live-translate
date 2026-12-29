---
title: Chrome, Edge & Zoom
description: Translate background browser tabs in Chrome or Edge, or follow Zoom's active Shared Screen automatically.
---

## Background tabs in Chrome and Edge (macOS)

You can translate any browser window out of the box using **Whole Window** (including Firefox and Safari). If you use **Google Chrome** or **Microsoft Edge**, adding our small local extension lets you pick any individual tab — and keeps translating its video even when you switch to another tab.

### One-time setup

1. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select:
   - **If building from source:** `extensions/youtube-player` inside the repository (after running `npm run build` once).
   - **If installed from the macOS `.dmg`:** `~/Library/Application Support/universal-live-translator/extensions/youtube-player` (created automatically the first time you open Live Translator).
4. After updating Live Translator, click **Reload** on the extension card.

### Picking a tab

- Click the **Source Picker** in the top-left of Live Translator and hover **Google Chrome** or **Microsoft Edge**.
- Pick any open web tab on the right — tabs currently playing audio sit at the top with a green dot.
- You can also click the **Live Translator** icon in your browser toolbar to switch tabs anytime.
- Live Translator remembers your last app and tab next time you open it.

:::note[Privacy & protected streams]
The extension talks only to Live Translator on your own computer (`127.0.0.1`) and never sends video outside your machine. Copy-protected streaming sites (like Netflix) block browser video capture, so the video preview pauses cleanly while audio translation keeps working.
:::

## Zoom Shared Screen (macOS)

Hover **Zoom** in the **Source Picker** to pick how you want to follow a call:

- **Shared Screen (recommended):** Automatically finds the active meeting or shared screen and ignores the Zoom lobby, Chat, and Settings windows. If someone stops sharing, the preview waits cleanly for the next share without interrupting audio.
- **Whole Window:** Follows the main Zoom window.
- **Specific window:** Locks onto any open Zoom window you choose.

When you turn on **Stick to Video** (`⌘⇧O`) during a Zoom call, Live Translator automatically crops to the meeting stage so Zoom's top bar, Chat/Participants sidebar, and bottom meeting buttons stay clickable.
