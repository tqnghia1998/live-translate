# Universal Per-App Live Chinese ↔ English Translator

An ultra-low-latency desktop translator HUD for **Mandarin Chinese (`cmn-CN`) ↔ English (`en-US`)** powered by Google's **`gemini-4-live-translate`** Live API. Captures audio directly from **any selected application** (Zoom, Google Chrome, VLC, Teams, etc.), mutes or ducks the original app's sound, and plays live translated speech with floating dual-line subtitles and millisecond latency telemetry.

---

## Architecture & Ultra-Low-Latency Optimizations

1. **Direct Client-to-Google WebSockets (Zero Proxy Hop):**
   - **Regional Vertex AI Pinning (Recommended for APAC `<10ms` RTT):** Pins WebSocket traffic directly to Singapore (`wss://asia-southeast1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`).
   - **Gemini Developer API Fallback:** Connects directly to `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`.
2. **Socket-Level Tuning:**
   - `TCP_NODELAY` (`socket.setNoDelay(true)`) explicitly enabled on the TLS/TCP socket to disable Nagle's algorithm.
   - `perMessageDeflate: false` explicitly set so raw PCM frames are never buffered or compressed.
3. **Pre-Warmed Sessions & Zero-Downtime 55-Minute Rollover:**
   - Selecting a target app immediately pre-warms the WebSocket connection and completes the `setup` handshake before speech starts.
   - At **55 minutes** (or immediately on server `goAway`), a standby WebSocket completes `setup` in the background and swaps audio routing atomically with 0ms interruption.
4. **20ms Frame Cadence & Native 24kHz Playback:**
   - Anti-aliased streaming resampler converts `48kHz / 44.1kHz` stereo audio to `16kHz, 16-bit LE, mono` PCM in strict **20ms (`640`-byte)** frames without local batching.
   - Energy VAD with a **100ms circular pre-roll buffer** (5 × 20ms frames) prevents clipping initial syllables and suppresses pure digital silence after **1.5s** (75 frames) of inactivity.
   - Native **24kHz mono** (`audio/pcm;rate=24000`) Web Audio output starts playback immediately on the first incoming chunk (~25ms jitter cushion) and flushes instantaneously on `serverContent.interrupted`.
5. **Per-App Audio Isolation + Crash-Safe Auto-Restore:**
   - **macOS 14.2+:** CoreAudio Process Tap (`AudioHardwareCreateProcessTap` + `CATapDescription`) capturing the target app and all descendant audio helper processes (Chrome renderers, Zoom workers), toggling `muteBehavior` between `.mutedWhenTapped` and `.unmuted`.
   - **Windows 10 Build 20348+ / 11:** WASAPI Process Loopback (`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` + `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`).
   - **Fail-Safe:** Exit/crash hooks in both Electron (`SIGINT`, `SIGTERM`, `SIGHUP`, `will-quit`, `uncaughtException`) and the native helper (signals + stdin EOF) immediately unmute the target app if closed or killed.

---

## Setup Instructions

### 1. Prerequisites
- **Node.js 20+**
- **macOS 14.2+** with Xcode Command Line Tools (`swiftc`) **or** **Windows 10 Build 20348+ / 11** with Visual Studio 2022 + CMake

### 2. Configure Credentials (`.env`)

Copy the template:
```bash
cp .env.example .env
```

#### Option A — Vertex AI Regional Pinning (`asia-southeast1` Singapore, `<10ms` RTT)
Authenticate with Google Cloud CLI (or supply a short-lived token in `GOOGLE_CLOUD_ACCESS_TOKEN`):
```bash
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
```
Then set in `.env`:
```env
GEMINI_PROVIDER=vertex
GOOGLE_CLOUD_PROJECT=your-gcp-project-id
VERTEX_REGION=asia-southeast1
DEFAULT_DIRECTION=zh-to-en
```
*(When `GOOGLE_CLOUD_ACCESS_TOKEN` is left blank, the client automatically fetches a Bearer token via `gcloud auth print-access-token`.)*

#### Option B — Gemini Developer API (`GEMINI_API_KEY`)
```env
GEMINI_PROVIDER=developer
GEMINI_API_KEY=your_gemini_api_key_here
DEFAULT_DIRECTION=zh-to-en
```
*(With `GEMINI_PROVIDER=auto`, the app uses Vertex AI `asia-southeast1` whenever `GOOGLE_CLOUD_PROJECT` is set and falls back to `GEMINI_API_KEY` otherwise.)*

### 3. Install, Build & Run
```bash
npm install
npm run build
npm start
```

> **Note if npm restricts install scripts:** Electron downloads its desktop runtime in its `postinstall` script. If your npm config uses `allowScripts`, approve `electron` (or run `node node_modules/electron/install.js`) once before running `npm start`.

### 4. OS Notes
- **macOS Permission:** On first capture, grant **System Audio Recording** permission under **System Settings → Privacy & Security → Screen & System Audio Recording** and restart if prompted.
- **Windows Mute-Original Nuance:** Windows WASAPI Process Loopback captures post-session-volume audio (`ISimpleAudioVolume::SetMute(TRUE)` also silences loopback). Set `TRANSLATOR_NULL_ENDPOINT_ID` to a silent/null render device ID to route the target process tree off your speakers while capturing full-scale loopback PCM.

---

## Global Hotkeys & Telemetry
- `⌘/Ctrl + Shift + T` — Start / Stop live translation
- `⌘/Ctrl + Shift + M` — Toggle Mute Original App Sound
- `⌘/Ctrl + Shift + D` — Toggle 15% Ducking / 0% Mute
- Console logs structured `[Telemetry]` events for DNS+TLS handshake ms, setup handshake ms, `TCP_NODELAY`, `perMessageDeflate`, and first-byte translation latency ms; the HUD displays live endpoint handshake ms and speech-to-first-byte ms badges.

## Testing
```bash
npm run typecheck
npm test
```
