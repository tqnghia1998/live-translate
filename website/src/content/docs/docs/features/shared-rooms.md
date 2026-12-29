---
title: Shared Audio Rooms
description: Share one live translation session with your whole team via an invite link — no API keys needed for listeners.
---

## Three ways to connect

Open **Settings → Engine & Keys** to choose how you connect:

1. **Shared Audio:** Paste a teammate's room invite link and click **Save** — no API key or server password needed. Pick **Zoom** (for lip-synced video) or **Audio Only**, then click **Start**.
2. **Translation Server:** Connect to your team's shared server, or **Create Room** as a host to share your call's translation with teammates.
3. **Own API Keys:** Translate directly using your personal Soniox API key.

Adding more teammates to a shared room **does not** cost extra Soniox sessions, and nothing is played back into the call.

## Host a shared room for a team call

### 1. Start the team server (one time)

Set `SONIOX_API_KEY` in `.env` (plus a private `TRANSLATION_ACCESS_TOKEN`, or copy the random token printed at startup), then run:

```bash
npm run build
npm run share:serve
```

By default it runs at `http://127.0.0.1:8787`. For teammates on other computers, set `SHARE_ORIGIN` to your HTTPS address behind a reverse proxy that supports WebSockets.

### 2. Share your call

1. In **Settings → Engine & Keys → Translation Server**, enter your server address and access token.
2. Under **Share Room**, pick the target language and click **Create Room**.
3. Click **Copy link** (also shown right in the top bar) and send it to your team.
4. Pick **Zoom** (or any call app) in the top bar and click **Start**.

### 3. Teammates join

- **With the desktop app:** Paste the link under **Settings → Engine & Keys → Shared Audio**, pick **Zoom** (for Cinema or Stick-to-Video lip-sync) or **Audio Only**, and click **Start**.
- **Without installing anything:** Open the same invite link directly in any web browser for live translated audio and captions.

Click **Stop** to pause sharing, or **End room** in Settings when the meeting is over. Rooms live in memory, expire automatically after 8 hours, and keep zero recordings or chat logs.
