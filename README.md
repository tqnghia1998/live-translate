<div align="center">

<img src="assets/icon.png" width="88" height="88" alt="Live Translator icon" />

# Live Translator

**Translate any app's audio and video in real time — with natural voices, background music, and auto lip-sync.**

[![License: MIT](https://img.shields.io/badge/License-MIT-14b8a6.svg)](LICENSE)
[![CI](https://github.com/tqnghia1998/live-translate/actions/workflows/ci.yml/badge.svg)](https://github.com/tqnghia1998/live-translate/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/Platform-macOS%2014.2%2B%20%7C%20Windows%2010%2F11-1e293b.svg)](#platform-support)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2%20%2B%20Rust-24c8db.svg)](https://v2.tauri.app/)
[![Powered by Soniox](https://img.shields.io/badge/Powered%20by-Soniox-0f766e.svg)](https://soniox.com)

[Website](https://tqnghia1998.github.io/live-translate/) · [Download (macOS Apple Silicon)](https://github.com/tqnghia1998/live-translate/releases/latest) · [Documentation](https://tqnghia1998.github.io/live-translate/docs/) · [Quick Start](#quick-start) · [Shared Rooms](docs/streaming-translation.md) · [License](LICENSE)

</div>

---

Pick any running app on your computer — **Zoom, Chrome, Edge, VLC, Teams, or anything else**. **Live Translator** mutes the original voice (or removes only the human voice while keeping background music), speaks the translation aloud with natural voices, and gently delays the video so lips and speech arrive together.

<div align="center">
  <img src="assets/sync-demo.gif" width="860" alt="Animation showing how Live Translator pairs live speech translation with auto video delay so lips and voice arrive in sync" />
</div>

---

## Features

- **Translate one app at a time:** Captures audio directly from the app you pick without changing system audio settings. Always restores your app's original sound when you stop, close, or quit.
- **Auto lip-sync & movie subtitles:** Smoothly aligns video timing with the translated voice so speech matches the speaker's lips, paired with clean dual-line subtitles and one-click audio timing nudge.
- **Keep background music (`Keep BGM`):** Optionally removes only the human voice on your computer so background music and sound effects stay crisp and in sync.
- **Distinct voice per speaker:** Automatically detects multiple speakers and gives each person their own natural male or female voice. When someone already speaks your target language, you hear their real voice.
- **Switch live without stopping:** Change apps, switch target languages, adjust speaking speed, or add custom glossary words mid-session without restarting.
- **Stick to Video, Chrome/Edge tabs & Zoom:** Pin a click-through translated overlay right over Chrome, Edge, or Zoom (macOS), capture background browser tabs, or auto-focus Zoom's active Shared Screen.
- **Shared Audio Rooms:** Host one translation session and invite teammates via link. Desktop listeners still get lip-synced video, and browser listeners can join with zero installation and no API key. See [docs/streaming-translation.md](docs/streaming-translation.md).
- **Private & transparent:** API keys, settings, and live usage/cost stats stay privately on your computer.

---

## View & Audio Modes

| Mode | Best For | What You See & Hear |
| --- | --- | --- |
| **Cinema Mode** | Watching YouTube, talks, films, webinars | Full-bleed lip-synced video with movie-style subtitles |
| **Stick to Video** *(macOS)* | Staying inside Chrome, Edge, or Zoom | Pinned overlay over the video/stage while keeping seek bars and Zoom controls clickable |
| **Audio Only** | Two-way calls or background listening | Compact caption window with minimum audio delay |
| **Mute Original** *(default)* | Meetings, podcasts, clean voiceovers | Mutes the app's sound and plays translated speech only |
| **Keep BGM** | Movies, YouTube, music-backed talks | Removes only the human voice locally and keeps background music & SFX |

---

## Platform Support

| Feature | macOS 14.2+ (Apple Silicon & Intel) | Windows 10 (20348+) / Windows 11 |
| --- | --- | --- |
| Per-app audio translation | Supported | Supported |
| Keep background music (`Keep BGM`) | Local acceleration (CoreML / CPU) | Local acceleration (DirectML / CPU) |
| Window lip-sync video | Cursor-free hardware capture (up to 4K@60) | Window capture (up to 4K@60) |
| Chrome / Edge background tabs & Stick to Video | Supported | Whole Window mode |
| Zoom Shared Screen auto-crop | Supported | Whole Window mode |

---

## Supported Languages

Auto-detects **any spoken language** and translates live into:

| Code | Target Language | Default Voice | Additional Multi-Speaker Voices |
| --- | --- | --- | --- |
| `en` | English | Brooke | Nina, Emma, Grace, Logan, Daniel, Mateo, Oliver |
| `zh` | Chinese | Meilin | Colleen, Sloane, Wei, Haoran, Zihan |
| `id` | Indonesian | Sari | Colleen, Grace, Bayu, Rizky, Wahyu, Gilang |
| `vi` | Vietnamese | Huong | Linh, Mai, Logan, Daniel, Wei |

---

## Quick Start

### Option 1: Download for macOS (Apple Silicon)

Download the prebuilt `.dmg` for **Apple Silicon Macs (M1–M4, macOS 14.2+)** from **[GitHub Releases](https://github.com/tqnghia1998/live-translate/releases/latest)**, open it, and drag **Live Translator** into **Applications**.

> **First-time open note (unsigned open-source build):** If macOS says it cannot verify the developer, run once in Terminal and reopen:
> ```bash
> xattr -cr "/Applications/Live Translator.app"
> ```
> **Using an Intel Mac or Windows?** Prebuilt `.dmg` releases currently target Apple Silicon only — build from source below in three commands.

### Option 2: Build from Source (Intel Mac, Windows, or Developers)

#### Prerequisites

- **Node.js 20+** (22 LTS recommended) & **Rust** (`rustup` stable toolchain)
- **macOS 14.2+** with Xcode Command Line Tools (`xcode-select --install`) **or** **Windows 10/11** with Visual Studio 2022 + CMake
- A **Soniox API key** from [console.soniox.com](https://console.soniox.com) — or an invite link to a teammate's [Shared Audio Room](docs/streaming-translation.md) (no key required)

### 2. Install & Launch

```bash
git clone https://github.com/tqnghia1998/live-translate.git
cd live-translate
npm install
cp .env.example .env
```

Paste your `SONIOX_API_KEY` into `.env` (or enter it in-app under **Settings → Engine & Keys**), then launch:

```bash
npm run dev
```

Or build and start separately:

```bash
npm run build
npm start
```

> **Good to know:**
> - Turning on **Keep BGM** for the first time downloads the local voice-removal model (`59 MB`, SHA-256 verified) once.
> - Powered by **Tauri v2 + Rust** — uses the native OS WebView (no bundled Chromium) for fast startup and tiny installers.

### 3. OS Setup Notes

- **macOS:** On first run, enable **Screen & System Audio Recording** in **System Settings → Privacy & Security → Screen & System Audio Recording**, then restart if prompted.
- **Windows:** To mute the original app from your speakers while capturing its audio, set `TRANSLATOR_NULL_ENDPOINT_ID` in `.env` to a silent/null audio output device ID.

### 4. Browser Tab Capture & Zoom (macOS)

- **Chrome / Edge Tabs:** After `npm run build`, open `chrome://extensions` or `edge://extensions`, turn on **Developer mode**, and click **Load unpacked** → select [`extensions/youtube-player`](extensions/youtube-player). Hover **Google Chrome** or **Microsoft Edge** in the app picker to choose any open tab (even in the background).
- **Zoom Shared Screen:** Hover **Zoom** in the app picker and select **Shared Screen** so Live Translator tracks the active meeting share and keeps Chat, Participants, and meeting controls clickable in Stick-to-Video mode.

---

## Shortcuts & Configuration

### Global Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘ / Ctrl + Shift + T` | Start / Stop translation |
| `⌘ / Ctrl + Shift + M` | Toggle Mute Original / Keep BGM |
| `⌘ + Shift + O` *(macOS)* | Toggle Stick to Video overlay |

### Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `SONIOX_API_KEY` | *(required for direct mode)* | Your Soniox API key. |
| `DEFAULT_TARGET_LANGUAGE` | `en` | Startup target language: `en`, `zh`, `id`, or `vi`. |
| `SONIOX_TTS_SPEED` | `1.15` | Speaking speed (`0.7`–`1.3`). |
| `VOCAL_MODEL_DIR` | OS app support dir | Custom folder for the local voice-removal model. |
| `TRANSLATOR_NULL_ENDPOINT_ID` | *(unset, Windows)* | Silent audio device ID for muting on Windows. |
| `TRANSLATION_ACCESS_TOKEN` | Auto-generated | Token for hosting [Shared Audio Rooms](docs/streaming-translation.md). |
| `SHARE_HOST` / `SHARE_PORT` / `SHARE_ORIGIN` | `127.0.0.1` / `8787` | Server host, port, and HTTPS origin for Shared Rooms. |

---

## Documentation & Development

- [Architecture & Technical Protocols](docs/architecture.md) — Pipeline details, native Swift/C++ helper wire formats, lip-sync math, and IPC channels.
- [Shared Audio Rooms Guide](docs/streaming-translation.md) — Hosting a shared server and streaming API reference.
- [UI Design System](docs/design-system.md) — Radix Themes (`dark` + `teal` + `slate`) and Lucide guidelines.
- [Project Website (`website/`)](website/) — Astro + Starlight landing page and documentation (`npm run website:dev`).

### Running Tests

```bash
npm run typecheck   # Type-check main, preload, and renderer
npm test            # Run unit & design-system test suite
npm run build       # Build TypeScript, UI, extension, and native helpers
npm run test:e2e    # macOS real-YouTube 5-pillar lip-sync scorecard (requires SONIOX_API_KEY)
```

---

## Contributing & Security

- Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).
- To report a security issue privately, see [SECURITY.md](SECURITY.md).

---

## License

Licensed under the [MIT License](LICENSE) — Copyright (c) 2026 Nghia Trinh.
