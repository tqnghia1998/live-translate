# Streaming translation

The Electron app supports three connection modes inside **Settings > Engine & Keys** (first tab):

1. **Shared Audio** — Join a teammate's shared translation room with an invite link (no API key or server token required). Nothing plays until you click **Start**. Select **Zoom** (or another app) for full Cinema / Stick-to-Video lip-sync, or use **Audio Only** for zero-delay two-way calls.
2. **Translation Server** — Translate through your team's shared server. You can also **Share Room** from this tab so one host shares a single Soniox session with any number of listeners.
3. **Own API Keys** — Translate directly with your own Soniox API key and optional custom glossary.

Adding listeners to a shared room does not add Soniox sessions. Nothing is sent back into the call.

## Start the server and desktop

1. Set `SONIOX_API_KEY` in the server environment or local `.env`. Set a random
   `TRANSLATION_ACCESS_TOKEN` (at least 22 base64url characters), or use the
   token printed by the server at startup.
2. Run `npm run build`, then `npm run share:serve`. The default address is
   `http://127.0.0.1:8787`. In a separate terminal, run `npm start`.
3. In desktop Settings, open **Settings > Engine & Keys**, choose **Translation Server**,
   and save the server address and access token. The server reads the shared env config
   (`resolveSonioxEndpointEnv`) for `SONIOX_API_KEY`, optional Inworld TTS-2
   (`TTS_PROVIDER=inworld`, `INWORLD_API_KEY`, `INWORLD_TTS_MODEL`), and `SONIOX_TTS_SPEED`
   (all configurable in the hosted admin UI). Custom glossary terms stay per-user in the
   desktop **Settings > Glossary** tab and are forwarded to the server on session start,
   live updates, and room creation.

For callers on other machines, set `SHARE_ORIGIN` to your HTTPS origin. Put the
backend behind an HTTPS reverse proxy that forwards WebSocket upgrades and
preserves the browser `Origin` header. Use `SHARE_HOST` and `SHARE_PORT` for the
bind address and port. Keep the access token private: it can create rooms and
start paid personal translation. Only the server needs the shared Soniox key.

## Share a call (single host)

1. In **Settings > Engine & Keys > Translation Server**, go to **Share Room**,
   choose the target language, and click **Create Room**.
2. Click **Copy invite link** (also available from the **Copy link** button in
   the top bar) and share it with teammates.
3. Select the call app (for example, **Zoom**) in the top bar and click **Start**.
   Your desktop app captures and shares that app's audio with the room while
   playing the translated stream (and lip-synced video in Cinema / Stick mode) on
   your main stage.
4. Teammates open **Settings > Engine & Keys > Shared Audio**, paste the invite
   link, click **Save**, optionally select **Zoom** for lip-sync (or switch to
   **Audio Only**), and click **Start**. Listeners without the desktop app can
   also open the same link in a browser for audio and captions.
5. Click **Stop** to pause/stop sharing (the room stays open so you can click
   **Start** again), or click **End room** in **Settings > Engine & Keys** to
   close the room for all listeners.

The app cannot detect when the same process changes meetings. Stop sharing or
end the room before changing calls. Keep the capture source separate from any
browser playing the room link.

## Lip-sync for desktop room listeners

Room audio broadcasts include `latencyMs` and relative `same-language` timing
windows (`ageStartMs` / `ageEndMs`), allowing desktop listeners in Cinema or
Stick-to-Video mode to drive `LiveLipSyncMath` and delayed local same-language
passthrough from the single shared Soniox session. Browser listeners ignore
these extra timing fields and play audio and captions directly.

## Streaming API

The service uses a native WebSocket PCM protocol, not LiteLLM's request format.
Upgrade over `wss` (or loopback `ws`), send credentials in the first message,
and use 16 kHz mono signed Int16LE in 640-byte, 20 ms frames. Streaming replies
contain 24 kHz mono signed Int16LE PCM as base64.

| Path | Opening message | Audio and control |
| --- | --- | --- |
| `/v1/translate` | `{"type":"start","token":"…","language":"vi","rawPassthrough":true}` | Each binary frame is an 8-byte little-endian desktop epoch timestamp (`float64` milliseconds) plus 640 bytes of PCM. Control messages include `configure`, `onset`, `setLanguage`, and `resetSpeakers`. Replies include `provider`, `language`, `audio`, `subtitle`, `same-language`, and `telemetry`. The audio reply includes mapped source timing when available. |
| `/stream` | `{"type":"create","token":"…","languages":["vi"]}` | Returns a room ID and owner/listener tokens. This request does not start translation. |
| `/stream` | `{"type":"join","room":"…","token":"…","role":"listen","language":"vi"}` | Returns channel state, live audio (`pcm`, `phraseStart`, `text`, optional `latencyMs`), and relative `same-language` windows, scoped by generation. |
| `/stream` | `join` with `role:"publish"`, owner token, `consent:true`, and `speaking:"target-language"` | Wait for a `grant`. Binary frames carry a 4-byte generation and 4-byte sequence (`uint32` LE), then PCM. |

Rooms are in memory, expire after eight hours, and are lost on server restart.
Owner access is retained in the creating desktop process for its current room;
it is not embedded in shared invite links. No recording, transcript history,
shared video, account-level billing, or automatic meeting detection is included.
