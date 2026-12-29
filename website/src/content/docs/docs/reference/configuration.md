---
title: Configuration & Usage
description: Optional .env settings, local privacy, and how live usage tracking works.
---

## Optional `.env` settings

Most people only need to paste their Soniox key in the in-app **Settings** window. If you prefer a `.env` file (or are running a Shared Rooms server), these options are available:

| Variable | Default | What it controls |
| --- | --- | --- |
| `SONIOX_API_KEY` | *(required for direct mode)* | Your Soniox API key. Overrides any key saved inside Settings when set. |
| `DEFAULT_TARGET_LANGUAGE` | `en` | Starting target language: `en`, `zh`, `id`, or `vi`. |
| `SONIOX_TTS_SPEED` | `1.15` | Default speaking speed (`0.7` to `1.3`). |
| `VOCAL_MODEL_DIR` | OS app support folder | Custom folder for the downloaded `Keep BGM` voice-removal model. |
| `NODE_BIN` | Auto-detected | Optional Node.js binary path for faster CPU vocal separation. |
| `TRANSLATOR_NULL_ENDPOINT_ID` | *(Windows only)* | Silent output device ID for muting the original app on Windows. |
| `TRANSLATION_ACCESS_TOKEN` | Auto-generated | Private access token for the optional Shared Rooms server (`npm run share:serve`). |
| `SHARE_HOST` / `SHARE_PORT` | `127.0.0.1` / `8787` | Address and port for the Shared Rooms server. |
| `SHARE_ORIGIN` | *(unset)* | Public HTTPS URL when hosting Shared Rooms for remote teammates. |

## Local storage & privacy

Everything stays privately on your computer inside your app data folder:

- Your settings, saved API key, custom glossary, and last-selected app/tab are stored in a private local file readable only by your user account.
- Live Translator never collects telemetry, analytics, or recordings.

## Live usage & cost tracking

Open **Settings → Usage** to check how much audio you have translated during **This Session**, **Today**, and **All Time**:

- Estimated live rates follow Soniox pricing (around `$0.18/hr` for speech translation and `$0.70/hr` for voice synthesis).
- Joining a teammate's **Shared Audio** room uses zero personal API quota.
