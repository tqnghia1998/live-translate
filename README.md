# Universal Per-App Live Audio & Video Translator

An ultra-low-latency desktop translator HUD supporting **English (`en`)**, **Chinese (`zh`)**, **Indonesian (`id`)**, **Japanese (`ja`)**, and **Vietnamese (`vi`)** (auto-detecting any spoken source language → your chosen target language) powered end-to-end by **Soniox Real-Time STT Translation (`stt-rt-v6`)** and **Soniox Real-Time TTS (`tts-rt-v2`)**, with AI vocal separation enabled by default for background audio.

Captures audio directly from any selected application (Zoom, Chrome, VLC, Teams, etc.), mutes or removes only the human voice from the original app's speaker output, plays expressive native 24 kHz translated speech with movie-style subtitles, and relays a cursor-free 60 fps auto lip-synced video stage of the target app window.

---

## Architecture & Low-Latency Pipeline

1. **Direct Soniox Real-Time STT Translation (`stt-rt-v6`):**
   - Connects directly to `wss://stt-rt.soniox.com/transcribe-websocket` (`Authorization: Bearer <SONIOX_API_KEY>`) with `TCP_NODELAY`, `perMessageDeflate: false`, auto-detecting any spoken language and translating into `en` / `zh` / `id` / `ja` / `vi` (`one_way`).
   - **Smooth live switching (apps, languages & settings):** Switching target apps mid-recording (`translator:switchApp`) re-attaches the native audio tap and video relay in `~150 ms` without closing Soniox STT/TTS WebSockets or reloading the AI vocal separator. Switching languages mid-recording opens the new STT socket in the background (Make-Before-Break) and swaps atomically with 0 ms audio drop while keeping the persistent TTS socket open. Changing TTS speed applies immediately with 0 ms interruption; changing API keys hot-swaps both sockets seamlessly.
   - **App picker & pre-warming:** Lists all running applications (with actively playing apps sorted at the top with a live audio indicator) and remembers your last selected app across restarts; choosing an app opens both STT and TTS WebSockets in parallel before you click Start.
   - **Keepalive & silent recovery:** Sends `{"type": "ping"}` every 10 s on STT when audio pauses (preventing Soniox's 20 s idle `408 request_timeout`) and reconnects silently with exponential backoff on drops.
   - **Mid-sentence forwarding & Multi-Speaker Voices:** Enables `enable_speaker_diarization: true` on `stt-rt-v6` (toggleable live in Settings `⚙` via **Multi-Speaker**), estimates each speaker's vocal pitch (`F0 Hz` via YIN CMNDF on the captured 16 kHz PCM), and locks each detected speaker to a distinct pitch-matched male/female voice across both Cartesia `sonic-3.6` (`Paige`/`Skylar`/`Jacqueline`/`Gemma` & `Daniel`/`Parker`/`Archie`/`Clive`) and Soniox `tts-rt-v2` (`Brooke`/`Logan`/`Wei`/`Kenji`/etc.) over the same single WebSocket. Routes finalized translated tokens (plus same-language passthrough) straight into TTS and locks translated movie subtitles directly to the `pcm-worklet.js` audio playout queue.

2. **Selectable Real-Time TTS (`Soniox tts-rt-v2` or `Cartesia Sonic 3`):**
   - **Soniox `tts-rt-v2` (default, single API key):** Connects persistently to `wss://tts-rt.soniox.com/tts-websocket` (`TCP_NODELAY`, `perMessageDeflate: false`, `{"keep_alive": true}` every 10 s), using natural conversational voices (**Brooke** EN, **Meilin** ZH, **Sari** ID, **Rina** JA, **Huong** VI) at 24 kHz Int16LE mono PCM streamed directly into a dedicated 24 kHz Web Audio `AudioWorklet` (`pcm-worklet.js`).
   - **Cartesia Sonic 3.6 (optional expressive voice in Settings `⚙`, default voice Paige):** Connects persistently to `wss://api.cartesia.ai/tts/websocket` (`sonic-3.6`, `24 kHz` `pcm_s16le` raw mono), buffering full sentences or grammatical clauses (`12 words` / `32 CJK chars` / `minClauseWords: 5` / `260 ms` debounce, strictly word-boundary safe) and pipelining each on its own self-contained `context_id` (`continue: false`) for clean, expressive speech without continuation boundary word repetitions across all 5 languages (`en`, `zh`, `id`, `ja`, `vi`). Switching voice engines in Settings hot-swaps only the TTS socket live without interrupting STT.
   - `SmartPhraseBuffer` prioritizes full sentences and grammatical clauses (`8 words` / `24 CJK chars` / `minClauseWords: 4` / `220 ms` debounce on Soniox TTS; never splits sub-word tokens mid-word), and strips bilingual hesitation fillers (`uh`, `um`, `er`, `ah`, `hmm`, `嗯`, `呃`, etc.).
   - Each clause opens a fresh `stream_id` with `text_end: true` on the same persistent WebSocket so clauses synthesize in parallel on Soniox GPUs (`~420 ms` warm TTFA, 0% local CPU) and emit strictly in FIFO order, with lossless leading/trailing silence trimming (`< -43.5 dBFS`), lossless inter-clause pause trimming when playout queue exceeds `120 ms`, early-phrase lip-sync alignment padding (`≤ 550 ms`) so short clauses land right on the delayed speaker's lips, and automatic runtime TTS speed boost (up to `1.28`–`1.3×`, without mutating saved settings) to smoothly drain sustained `≥ 1.1 s` playout backlogs with 0 ms interruption.

3. **AI Neural Vocal Separation (`Remove Voice`) & Per-App Audio Capture:**
   - **macOS 14.2+:** CoreAudio Process Tap (`native/bin/coreaudio_tap`) captures the target app and all descendant audio helper processes (e.g., Chrome renderers, Zoom workers), toggles `muteBehavior` live, and reports default output device hardware latency for lip-sync.
   - **Windows 10 Build 20348+ / 11:** WASAPI Process Loopback (`native/bin/wasapi_loopback.exe`, `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`).
   - **Remove Voice (Keep Music & SFX):** Runs `UVR-MDX-NET-Inst_HQ_4.onnx` (`59 MB`, auto-downloaded & SHA-256 verified on first enable) inside an isolated child process using `onnxruntime-node` (**CoreML MLProgram** on Apple Silicon, **DirectML** on Windows, **CPU** fallback) with streaming `5120`-pt mixed-radix STFT/iSTFT (`44.1 kHz`) and `1.8 s` instant prefill history on toggle-ON. Cleaned stereo BGM/SFX plays through `bg-audio-worklet.js` with exact `tailAgeMs` compensation so music and SFX stay synced to Cinema Mode's `Vis` delay (**+0 ms extra lag**).
   - **BGM (default) vs Mute:** BGM adds synchronized AI-isolated background sound and uses the original voice for same-language passages in Lip Sync. Mute plays only synthesized speech. Both modes mute the source app's direct output.
   - **Fail-safe restore:** Exit/crash hooks in Electron (`SIGINT`, `SIGTERM`, `SIGHUP`, `uncaughtException`, `before-quit`, `will-quit`, `window-all-closed`, window `close`) and native helpers (signal handlers + stdin EOF) immediately unmute the target app if closed or killed.

4. **Audio Conditioning:**
   - Anti-aliased streaming `AudioResampler` converts arbitrary input (`48 kHz / 44.1 kHz`, stereo/mono, `f32le`/`s16le`) into strict `16 kHz`, 16-bit signed LE, mono **20 ms (`640`-byte)** frames.
   - `SilenceGate` maintains a **100 ms** circular pre-roll buffer (5 frames) and suppresses pure digital silence after **1.5 s** (75 frames) of inactivity, running in continuous streaming mode by default so Soniox's endpoint detection handles speech boundaries.

5. **Auto Lip-Sync Delayed Video Stage (Cinema vs Compact HUD):**
   - **Video source (Chrome, Microsoft Edge, & Zoom on macOS):** Cascading two-menu selector in the Applications dropdown — hover or select **Google Chrome** or **Microsoft Edge** to pick **Whole Window** or any open browser tab directly from Live Translator (including iframes and unselected background tabs), or hover **Zoom** (`us.zoom.xos`) to pick **Shared Screen**, **Whole Window**, or a specific Zoom window. Changing presets, tabs, or windows leaves translation and audio settings running.
   - On macOS, `native/bin/window_capture` captures the selected app window cursor-free (`showsCursor = false`) via ScreenCaptureKit + hardware VideoToolbox Annex-B H.264 (native Retina up to `4K@60` / `3840×2160 @ 18 Mbps`, `1080p60 @ 10 Mbps`, auto-scaling to `720p30 @ 4 Mbps` on low-spec hardware) and streams framed packets to Electron's WebCodecs `VideoDecoder` + `<canvas>` (with `desktopCapturer` hardware H.264 / VP8 fallback up to `4K@60` / `720p30` on Windows/Linux).
   - **Same-Target-Language Original-Voice Passthrough:** In Cinema Mode, when the speaker already speaks your target language (e.g., an English intro when target=`en`), the worklet crossfades cleanly (30 ms) to the speaker's delayed real voice locked to `Vis` (`0 ms` lip-sync) instead of waiting for multi-second same-language TTS finalization.
   - `LiveLipSyncMath` continuously aligns video delay to `(audio tap + paired speech-to-TTS + playout wait + output HW latency) − (video display + decode + measured residual bias)` with a `35 ms` deadband and smooth non-stalling slewing, displaying live `Aud` sync offset + FPS directly in the header.

6. **Local Usage & Cost Tracking:**
   - Tracks Session, Today, and All-Time Soniox STT (`~$0.18/hr`) + TTS (`~$0.60/hr`) audio and persists counters in Electron `userData` (`soniox-usage-stats.json`, `0o600`).

For module boundaries, binary/NDJSON helper protocols, and IPC details, see [docs/architecture.md](docs/architecture.md).

For server-backed personal translation or one shared translation per room language, see the [streaming server and Rooms setup](docs/streaming-translation.md).

---

## Setup Instructions

### 1. Prerequisites
- **Node.js 20+**
- **macOS 14.2+** with Xcode Command Line Tools (`swiftc`) **or** **Windows 10 Build 20348+ / 11** with Visual Studio 2022 + CMake
- A **Soniox API key** from [console.soniox.com](https://console.soniox.com)

### 2. Configure Credentials (`.env` or In-App Settings)

Copy the template:
```bash
cp .env.example .env
```

Set your key in `.env` (or enter it in the in-app **Settings (`⚙`)** popover, which persists to `<userData>/soniox-settings.json` with `0600` permissions):

| Variable | Default | Description |
| --- | --- | --- |
| `SONIOX_API_KEY` | *(required)* | Soniox API key sent as `Authorization: Bearer <key>` to `stt-rt-v6` and `tts-rt-v2`. |
| `TTS_PROVIDER` | `soniox` *(or `cartesia` if key set)* | Voice synthesis engine: `soniox` (`tts-rt-v2`) or `cartesia` (`sonic-3.6`). |
| `CARTESIA_API_KEY` | *(optional)* | Cartesia API key (`X-API-Key`) for ultra-low-latency Sonic 3.6 TTS (`~40–90 ms` TTFA). |
| `CARTESIA_VOICE_ID` | Paige UUID | Optional custom/cloned Cartesia multilingual voice UUID. |
| `DEFAULT_TARGET_LANGUAGE` | `en` | Startup target language: `en`, `zh`, `id`, `ja`, or `vi`. |
| `SONIOX_TTS_SPEED` | `1.15` | Speaking speed multiplier (`0.7`–`1.3`; UI presets `1.0`, `1.15`, `1.3`). |
| `VOCAL_MODEL_DIR` | OS app support dir | Optional custom directory for the downloaded `UVR-MDX-NET-Inst_HQ_4.onnx` model. |
| `NODE_BIN` | Auto-detected `node` | Optional standalone Node.js binary path for fast ONNX arena execution in `vocalSeparatorWorker.js`. |
| `TRANSLATOR_NULL_ENDPOINT_ID` | *(unset, Windows)* | Optional silent/null render device ID for Windows per-process audio muting. |

### 3. Install, Build & Run
```bash
npm install
npm run build
npm start
```
Or rebuild and launch in one command:
```bash
npm run dev
```

- **First-run AI Vocal Separation:** Toggling **Remove Voice** on automatically downloads and SHA-256 verifies `UVR-MDX-NET-Inst_HQ_4.onnx` (`59 MB`) once.
- **Note if npm restricts install scripts:** Electron downloads its binary in its `postinstall` script. If your npm config restricts scripts, approve `electron` (or run `node node_modules/electron/install.js`) once before `npm start`.

### 4. OS Notes
- **macOS Permissions:** On first capture, grant **Screen & System Audio Recording** permission under **System Settings → Privacy & Security → Screen & System Audio Recording** (used by both CoreAudio Process Tap and ScreenCaptureKit window capture) and restart if prompted.
- **Windows Mute-Original Nuance:** Windows WASAPI Process Loopback captures post-session-volume audio (`ISimpleAudioVolume::SetMute(TRUE)` also silences loopback). Set `TRANSLATOR_NULL_ENDPOINT_ID` to a silent/null render endpoint ID to route the target process tree off speakers while capturing full-scale loopback PCM.

### 5. Browser Tab Preset (Any Website in Google Chrome or Microsoft Edge 148+ on macOS)

1. After building, load [`extensions/youtube-player`](extensions/youtube-player) once from **Load unpacked** in `chrome://extensions` (Google Chrome) and/or `edge://extensions` (Microsoft Edge) with Developer mode on. If it is already installed, click **Reload** on its entry to update it.
2. Open the **Applications** dropdown in Live Translator and hover or select **Google Chrome** or **Microsoft Edge** to choose **Whole Window** or any open tab from its secondary menu (audible tabs appear first with a live green dot), then click **Start**. Chrome and Edge stay connected simultaneously with independent tab lists. You can switch tabs live from the menu or by clicking the **Live Translator** toolbar icon in either browser.

Live Translator remembers your last app, browser video preset, and last selected Chrome or Edge tab URL across restarts (re-matching by URL/video when the browser reconnects). **Whole Window** works with no extension (including for Firefox and other browsers).

The extension lists open `http(s)://` tabs and captures only the selected tab's main `<video>` media track (including inside iframes and open Shadow DOM) to `127.0.0.1` — it doesn't capture tab audio or browser UI, and it continues streaming even when you switch to another tab in the background. Translation uses your existing per-app audio settings. If the player disappears or is DRM/cross-origin restricted, the preview pauses without switching sources.

For **Zoom** (`us.zoom.xos`), hover **Zoom** in the **Applications** dropdown and choose **Shared Screen** (auto-targets Zoom's shared-screen or active meeting stage and waits cleanly if no meeting/share is open without falling back to the Zoom Workplace lobby), **Whole Window**, or any specific visible Zoom window.

---

## Global Hotkeys & Telemetry
- `⌘/Ctrl + Shift + T` — Start / Stop live translation
- `⌘/Ctrl + Shift + M` — Toggle Mute / BGM (AI Vocal Removal)
- The single minimalist 46 px header houses the cascading app picker, live sync & FPS status pill (`Synced · 2.4s · 60fps` with instant dark hover breakdown tooltip), target language selector (`Auto → Target`), original sound pill (`Mute` | `BGM`), compact 200 px segmented audio detector, Start/Stop button (with `Starting…` / `Stopping…` busy state), live usage pill, and Settings (`⚙`) popover (`Soniox Key`, `Voice Engine`, `Cartesia Key`, `Voice Speed`, `BGM Level`, `Multi-Speaker`, `Captions`, `Video Relay`, `Voice Output`, `Always on Top`); the console logs `[Telemetry]`, `[AudioTap]`, `[AudioRoute]`, and `[VocalAI]` events.

---

## Testing
```bash
npm run typecheck
npm test
```

### Silent Real-YouTube 5-Pillar E2E Scorecard (macOS)
Verifies the full live pipeline off-screen against real YouTube videos across 5 pillars (**1. Lip-Sync & Audio-Locked Subtitles**, **2. Delay & Latency Stability**, **3. Video Smoothness & Decode**, **4. Translation & Speech Quality**, **5. Multi-Speaker & Pitch-Matched Gender Accuracy**):
```bash
npm run build
npm run test:e2e                # Fast 2-speaker check (zPC5xVe3Yrk)
npm run test:e2e:multispeaker   # 3-speaker mixed-gender check (On_OX2oZgZE; pass -- --provider cartesia to test Cartesia)
```
Requires macOS, a valid `SONIOX_API_KEY` (and `CARTESIA_API_KEY` only if passing `-- --provider cartesia`), and built `dist/` + `native/bin/*`.
