# Streaming translation

The Electron app has two ways to translate. **Start** translates the selected
app for you, with local video and lip-sync. **Rooms** shares one translation
stream per target language, so adding listeners does not add Soniox sessions.
Room playback is translated audio and captions only. Nothing is sent back
into the call. Leave the original call audio audible, and use headphones.

## Start the server and desktop

1. Set `SONIOX_API_KEY` in the server environment or local `.env`. Set a random
   `TRANSLATION_ACCESS_TOKEN` (at least 22 base64url characters), or use the
   token printed by the server at startup.
2. Run `npm run build`, then `npm run share:serve`. The default address is
   `http://127.0.0.1:8787`. In a separate terminal, run `npm start`.
3. In Electron, open **Settings > Engine & Keys**, choose **Translation Server**,
   and save the server address and access token to use server credentials when
   pressing **Start** (shared rooms use the same saved server). To use your own
   Soniox or Gemini credentials instead, choose **Own API Keys** in the same
   tab. **Rooms** also links straight to this view via **Set up in Settings** /
   **Manage in Settings**. Personal streams can use local video, source timing,
   and same-language passthrough. The server reads the same shared env config
   (`resolveSonioxEndpointEnv`) for Soniox/Cartesia TTS, voice ID, models, and
   default speed.

For callers on other machines, set `SHARE_ORIGIN` to your HTTPS origin. Put the
backend behind an HTTPS reverse proxy that forwards WebSocket upgrades and
preserves the browser `Origin` header. Use `SHARE_HOST` and `SHARE_PORT` for the
bind address and port. Keep the access token private: it can create rooms and
start paid personal translation. Only the server needs the shared Soniox key.

## Share a call

1. With personal translation stopped, create a room in **Rooms** and select
   its languages. **Copy listener link** lets colleagues use the browser
   player or paste the link into **Rooms > Join** in Electron. Listeners can
   switch between the room's languages.
2. Select the call app in the desktop app's app picker. In **Rooms**, choose
   the channel, confirm consent, and **Volunteer to publish**. Only share a
   call you are authorized to send to the server and Soniox. Keep the capture
   source separate from the translation player; for example, capture Zoom's
   desktop app rather than a browser containing both Zoom and the room player.
3. Send **Copy publisher invite** only to people authorized to capture the
   same call. They join in Electron, pick a source, and opt in. Backups check
   capture locally without muting or uploading anything.
4. Use **Hand off** before changing spoken languages. **Stop sharing my audio**
   releases this device immediately. **End channel for everyone** is an
   owner action and stops the language without a replacement. Leaving stops
   this device's playback and publishing, not the whole room.

Nghia can publish Vietnamese while Amanda publishes Chinese. Each publisher
captures what their own Zoom app receives. Amanda hears Nghia's Vietnamese
replies in Chinese, and hears original Chinese through Zoom. She does not hear
a synthesized repeat of her own speech. For a conversation, volunteer for a
channel only if you will listen or speak its target language. For a talk, a
silent audience member can also be a source.

The app cannot detect when the same process changes meetings. Stop sharing
before changing calls. Consent is released when changing the selected app,
changing the channel, losing capture, leaving, or disconnecting. A recovered
connection can listen again automatically, but requires fresh consent to
publish.

## Publisher election

The server maintains one lease and one active Soniox pipeline per room and
target language. It keeps a healthy publisher, then ranks available backups
by listening-only status, recent connection drops, round-trip latency, and
join order. The first candidate that confirms its capture is ready gets the
lease. A planned handoff waits for a short quiet interval or up to two seconds
after the backup becomes ready. A lost connection, capture failure, or expired
lease triggers another election; silence and provider outages do not.

Publishers renew their lease every second. The server rejects frames from
old generations and discards late provider results after a switch. Players
clear queued speech and captions and resume at the next phrase. Without a
backup, the channel waits on the same link. Handoffs do not change billing.

## Streaming API

The service uses a native WebSocket PCM protocol, not LiteLLM's request format.
Upgrade over `wss` (or loopback `ws`), send credentials in the first message,
and use 16 kHz mono signed Int16LE in 640-byte, 20 ms frames. Streaming replies
contain 24 kHz mono signed Int16LE PCM as base64.

| Path | Opening message | Audio and control |
| --- | --- | --- |
| `/v1/translate` | `{"type":"start","token":"…","language":"vi","rawPassthrough":true}` | Each binary frame is an 8-byte little-endian desktop epoch timestamp (`float64` milliseconds) plus 640 bytes of PCM. Control messages include `configure`, `onset`, `setLanguage`, and `resetSpeakers`. Replies include `provider` (with active `ttsProvider`), `language`, `audio`, `subtitle`, `same-language`, `telemetry`, and `fallback`. The audio reply includes mapped source timing when available. |
| `/stream` | `{"type":"create","token":"…","languages":["vi","zh"]}` | Returns a room ID and separate owner, listener, and publisher tokens. This request does not start translation. |
| `/stream` | `{"type":"join","room":"…","token":"…","role":"listen","language":"vi"}` | Returns channel state and live audio, scoped by generation. |
| `/stream` | `join` with `role:"publish"`, `consent:true`, and `speaking:"listen-only"` or `"target-language"` | Wait for a `grant`. Binary frames carry a 4-byte generation and 4-byte sequence (`uint32` LE), then PCM. |

Rooms are in memory, expire after eight hours, and are lost on server restart.
Owner access is retained in the creating desktop process for its current room;
it is not embedded in invites. No recording, transcript history, shared video,
account-level billing, or automatic meeting detection is included. Existing
terminal publishing and the preconfigured channels still work for diagnostics
(`npm run share:desktop -- list`).
