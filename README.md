# Universal Per-App Live Chinese ↔ English Translator

An ultra-low-latency desktop translator HUD for **Mandarin Chinese (`zh`) ↔ English (`en`)** powered end-to-end by **Soniox Real-Time STT Translation (`stt-rt-v6`)** and **Soniox Real-Time TTS (`tts-rt-v2`)**, with optional **AI Neural Vocal Separation (`UVR-MDX-NET`)** to keep original music and sound effects while removing only the human voice.

Captures audio directly from any selected application (Zoom, Chrome, VLC, Teams, etc.), mutes, ducks, or removes only the human voice from the original app's speaker output, plays expressive native 24 kHz translated speech with dual-line subtitles, and relays a cursor-free 60 fps auto lip-synced video stage of the target app window.

---

## Architecture & Low-Latency Pipeline

1. **Direct Soniox Real-Time STT Translation (`stt-rt-v6`):**
   - Connects directly to `wss://stt-rt.soniox.com/transcribe-websocket` (`Authorization: Bearer <SONIOX_API_KEY>`) with `TCP_NODELAY`, `perMessageDeflate: false`, and `one_way` (`zh-to-en`, `en-to-zh`) or `two_way` (`bidirectional`) translation.
   - **Pre-warmed on app selection:** Choosing an app opens both STT and TTS WebSockets in parallel (and pre-warms the AI vocal separator if enabled) before you click Start.
   - **Keepalive & silent recovery:** Sends `{"type": "ping"}` every 10 s on STT when audio pauses (preventing Soniox's 20 s idle `408 request_timeout`) and reconnects silently with exponential backoff on drops.
   - **Mid-sentence forwarding:** Routes only finalized translated tokens (`is_final === true && translation_status === "translation"`) straight into Soniox TTS while rendering both final and interim source/translated captions.

2. **Pipelined Soniox Real-Time TTS (`tts-rt-v2`):**
   - Connects persistently to `wss://tts-rt.soniox.com/tts-websocket` (`TCP_NODELAY`, `perMessageDeflate: false`, `{"keep_alive": true}` every 10 s), using natural conversational voices (**Brooke** for EN, **Meilin** for ZH) at 24 kHz Int16LE mono PCM streamed directly into a dedicated 24 kHz Web Audio `AudioWorklet` (`pcm-worklet.js`).
   - `SmartPhraseBuffer` flushes natural clauses on sentence boundaries, substantial mid-sentence commas (`≥ 3 words` / `≥ 6 CJK chars` so interjections like `"Oh,"` never fragment), word/CJK thresholds (`5 words` / `18 CJK chars`), or `160 ms` debounce, and strips bilingual hesitation fillers (`uh`, `um`, `er`, `ah`, `hmm`, `嗯`, `呃`, etc.).
   - Each clause opens a fresh `stream_id` with `text_end: true` on the same persistent WebSocket so clauses synthesize in parallel on Soniox GPUs (`~420 ms` warm TTFA, 0% local CPU) and emit strictly in FIFO order, with lossless leading/trailing silence trimming (`< -43.5 dBFS`), lossless inter-clause pause trimming when playout queue exceeds `120 ms`, and early-phrase lip-sync alignment padding (`≤ 450 ms`) so short clauses land right on the delayed speaker's lips.

3. **AI Neural Vocal Separation (`Remove Voice`) & Per-App Audio Capture:**
   - **macOS 14.2+:** CoreAudio Process Tap (`native/bin/coreaudio_tap`) captures the target app and all descendant audio helper processes (e.g., Chrome renderers, Zoom workers), toggles `muteBehavior` live, and reports default output device hardware latency for lip-sync.
   - **Windows 10 Build 20348+ / 11:** WASAPI Process Loopback (`native/bin/wasapi_loopback.exe`, `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`).
   - **Remove Voice (Keep Music & SFX):** Runs `UVR-MDX-NET-Inst_HQ_4.onnx` (`59 MB`, auto-downloaded & SHA-256 verified on first enable) inside an isolated child process using `onnxruntime-node` (**CoreML MLProgram** on Apple Silicon, **DirectML** on Windows, **CPU** fallback) with streaming `5120`-pt mixed-radix STFT/iSTFT (`44.1 kHz`) and `1.8 s` instant prefill history on toggle-ON. Cleaned stereo BGM/SFX plays through `bg-audio-worklet.js` with exact `tailAgeMs` compensation so music and SFX stay synced to Cinema Mode's `Vis` delay (**+0 ms extra lag**).
   - **Mute / 15% Duck / 100% Original:** When ducking (`1%–98%`), the native tap mutes direct speaker output while `bg-audio-worklet.js` mixes an attenuated `Vis`-synced Float32 passthrough copy under the translated voice.
   - **Fail-safe restore:** Exit/crash hooks in Electron (`SIGINT`, `SIGTERM`, `SIGHUP`, `uncaughtException`, `before-quit`, `will-quit`, `window-all-closed`, window `close`) and native helpers (signal handlers + stdin EOF) immediately unmute the target app if closed or killed.

4. **Audio Conditioning:**
   - Anti-aliased streaming `AudioResampler` converts arbitrary input (`48 kHz / 44.1 kHz`, stereo/mono, `f32le`/`s16le`) into strict `16 kHz`, 16-bit signed LE, mono **20 ms (`640`-byte)** frames.
   - `SilenceGate` maintains a **100 ms** circular pre-roll buffer (5 frames) and suppresses pure digital silence after **1.5 s** (75 frames) of inactivity, running in continuous streaming mode by default so Soniox's endpoint detection handles speech boundaries.

5. **Auto Lip-Sync Delayed Video Stage (Cinema vs Compact HUD):**
   - On macOS, `native/bin/window_capture` captures the selected app window cursor-free (`showsCursor = false`) via ScreenCaptureKit + hardware VideoToolbox Annex-B H.264 (up to `1080p60 @ 12 Mbps`) and streams framed packets to Electron's hardware WebCodecs `VideoDecoder` + `<canvas>` (with `desktopCapturer` hardware H.264 / VP8 fallback on Windows/Linux).
   - `LiveLipSyncMath` continuously aligns video delay to `(audio tap + paired speech-to-TTS + playout wait + output HW latency) − (video display + decode + measured residual bias)` with a `35 ms` deadband and smooth non-stalling slewing, plus manual slider/nudge (`−0.1s` / `+0.1s`) and subtitle overlay toggles.

6. **Local Usage & Cost Tracking:**
   - Tracks Session, Today, and All-Time Soniox STT (`~$0.18/hr`) + TTS (`~$0.60/hr`) audio and persists counters in Electron `userData` (`soniox-usage-stats.json`, `0o600`).

For module boundaries, binary/NDJSON helper protocols, and IPC details, see [docs/architecture.md](docs/architecture.md).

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
| `DEFAULT_DIRECTION` | `zh-to-en` | Startup direction: `zh-to-en`, `en-to-zh`, or `bidirectional`. |
| `SONIOX_TTS_SPEED` | `1.0` | Speaking speed multiplier (`0.7`–`1.3`; UI presets `1.0`, `1.15`, `1.3`). |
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

---

## Global Hotkeys & Telemetry
- `⌘/Ctrl + Shift + T` — Start / Stop live translation
- `⌘/Ctrl + Shift + M` — Toggle Mute Original App Sound
- `⌘/Ctrl + Shift + D` — Toggle 15% Ducking / 0% Mute
- The HUD header displays live connection status, STT/TTS handshake latency, speech-onset-to-first-audio latency (`ms`), live `Vis` vs `Aud` sync delta (`Δ`), and live estimated STT + TTS cost; the console logs `[Telemetry]`, `[AudioTap]`, `[AudioRoute]`, and `[VocalAI]` events.

---

## Testing
```bash
npm run typecheck
npm test
```

### Silent Real-YouTube A/V Lip-Sync E2E (macOS)
Verifies the full live pipeline (CoreAudio Process Tap + Soniox `stt-rt-v6` + Soniox `tts-rt-v2` + ScreenCaptureKit H.264 + WebCodecs `VideoDecoder` + `LiveLipSyncMath`) off-screen against a real YouTube video and asserts `|D_video - D_audio| <= 150ms`:
```bash
npm run build
npm run test:e2e
# Optional flags:
npm run test:e2e -- --url https://www.youtube.com/watch?v=zPC5xVe3Yrk --direction zh-to-en --duration 10 --verbose
```
Requires macOS, a valid `SONIOX_API_KEY`, and built `dist/` + `native/bin/*`.
