# Architecture & Native Protocols

Deep technical reference for `universal-live-translator`. Keep changes to wire formats, IPC channels, and lip-sync formulas synchronized with the files cited below.

---

## End-to-End Data Flow

```text
Target App Audio Tree
  └─ native/bin/coreaudio_tap (macOS) or wasapi_loopback.exe (Windows)
       ├─ stdout: raw PCM (f32le / s16le) ──► src/audio/processTap.ts
       │    ├─ (if BGM / Remove Voice & f32le) ──► AiVocalSeparator worker (UVR-MDX-NET-Inst_HQ_4.onnx, CoreML/DML/CPU) ──► IPC audio:bgm ──► Renderer bg-audio-worklet.js (Vis-synced)
       │    └─ AudioResampler (16kHz Int16LE mono, 20ms / 640B)
       │         └─ SilenceGate (100ms circular pre-roll, 1.5s digital-silence hangover)
       │              └─ SonioxSttClient (wss://stt-rt.soniox.com/transcribe-websocket, stt-rt-v6)
       │                   ├─ inputTranscript / outputTranscript ──► IPC translator:subtitle
       │                   └─ translatedFinalChunk (is_final && translation_status === "translation" | same-lang "none")
       │                        └─ SonioxTtsClient (tts-rt-v2) ──► SmartPhraseBuffer
       │                             └─ persistent 24kHz Int16LE PCM WebSocket ──► IPC audio:translated
       │                                  └─ Renderer 24kHz AudioWorklet (src/ui/pcm-worklet.js)
       └─ stderr: NDJSON events (ready, mute_changed, processes_updated, output_route_changed, error)

Target App Window (optional Lip-Sync Cinema mode)
  └─ native/bin/window_capture (macOS ScreenCaptureKit + VideoToolbox H.264 Annex-B, showsCursor=false)
       ├─ stdout: 21-byte framed H.264 packets ──► src/video/windowCapture.ts ──► IPC video:nativeFrame
       │    └─ Renderer EncodedDelayQueue + LiveLipSyncMath ──► WebCodecs VideoDecoder ──► <canvas>
       └─ stderr: NDJSON events (ready, error)
  (Fallback when native capture is unavailable: Electron desktopCapturer via video:resolveWindowForApp, capped at 3840×2160@60 on standard tier / 1280×720@30 on light tier)
```

---

## Build Pipeline & Dual-TypeScript Compilation

`npm run build` runs two `tsc` passes, copies static UI assets, and compiles OS-native helpers:

1. **Main & Preload (`tsconfig.json`):** Compiles `src/**/*.ts` (excluding `src/ui/` and `tests/`) to CommonJS in `dist/`.
2. **Renderer Typecheck & Lip-Sync Math (`tsconfig.renderer.json`):** Typechecks `src/ui/**/*.{ts,tsx}` and emits `dist/.renderer-tmp/ui/lipSyncMath.js`.
3. **UI Bundle & Copy (`scripts/copy-ui.mjs`):** Bundles `src/ui/main.tsx` (React + `@radix-ui/themes` + `lucide-react`) via `esbuild` into `dist/ui/renderer.js` + `dist/ui/renderer.css`, copies `src/ui/*.{html,js}` (including `pcm-worklet.js` and `bg-audio-worklet.js`) and `lipSyncMath.js` into `dist/ui/`, then removes `dist/.renderer-tmp/`.
4. **Native Binaries (`scripts/build-native.mjs`):**
   - **macOS (`darwin`):** Compiles two Swift binaries into `native/bin/` via `swiftc -O -parse-as-library`:
     - `native/macos/coreaudio_tap.swift` → `native/bin/coreaudio_tap`
     - `native/macos/window_capture.swift` → `native/bin/window_capture`
   - **Windows (`win32`):** Runs CMake on `native/windows/CMakeLists.txt` → `native/bin/wasapi_loopback.exe`.

---

## Native Helper & Soniox Wire Protocols

### 1. Per-App Audio Tap (`coreaudio_tap` / `wasapi_loopback.exe`)
- **CLI:**
  - `--list-apps [--no-icons]` → writes JSON array of `AppInfo` to `stdout` and exits (`--no-icons` supported on macOS).
  - `--tap <pid> [--muted <0|1>]` → streams raw PCM to `stdout`, NDJSON events to `stderr`, accepts line commands on `stdin`.
- **`stdin` commands:** `MUTE 1\n`, `MUTE 0\n`, `STOP\n` (EOF on `stdin` also triggers immediate unmute & exit).
- **`stderr` NDJSON events** (parsed in `src/audio/processTap.ts`):
  - `{"type":"ready","sampleRate":48000,"channels":2,"format":"f32le"|"s16le","muted":bool,"targetPid":number,"tappedPids":[...],"outputHwLatencyMs"?:number,"outputTransport"?:string,"outputDeviceName"?:string}`
  - `{"type":"mute_changed","muted":bool,"note"?:string}`
  - `{"type":"processes_updated","tappedPids":[...]}`
  - `{"type":"output_route_changed","outputHwLatencyMs":number,"outputTransport":string,"outputDeviceName":string}`
  - `{"type":"error","message":string}`
- **macOS out-of-tree audio routing (`coreaudio_tap.swift`):** Beyond ancestor/descendant PID matching, `com.apple.Safari` maps to `com.apple.WebKit.GPU` / `com.apple.WebKit.WebContent`, `com.apple.FaceTime` maps to `com.apple.avconferenced` (`ppid=1`), and Chrome PWAs (`com.google.Chrome.app.*`) map to `com.google.Chrome` / `com.google.Chrome.helper*`.

### 2. Cursor-Free Window Video Capture (`window_capture`, macOS)
- **CLI:** `--pid <pid> [--list-windows] [--track-window [--ignore-pid <pid>] [--interval-ms <16..500>]] [--window-id <id> [--require-window]] [--detect-content-rect] [--fps <15..60>] [--max-width <640..3840>] [--max-height <360..2160>]` (default `60` fps, native Retina up to `3840×2160` @ `18 Mbps` on standard systems, `10 Mbps` for `1080p60` (`width <= 1920`), and `30` fps / `1280×720` @ `4 Mbps` on `light` hardware tier: ≤8 GB RAM, ≤4 cores, or Intel Mac)
- **Stick-to-Video window & occlusion tracking (`--track-window`):** Polls `CGWindowListCopyWindowInfo` at ~30 Hz inside an `autoreleasepool` and emits NDJSON `{"type":"tracked","windows":[{windowId,x,y,width,height,occluders:[...]}]}` on stdout only when bounds or front-to-back occluding rects change (skipping `--ignore-pid`). `src/video/stickyOverlayMath.ts` supports both browser DOM geometry (`computeStickyOverlayLayout`, combining `geometry` messages from `extensions/youtube-player/player.js` + `bridge.js` with tracked CoreGraphics bounds) and native Zoom windows (`computeNativeWindowStickyLayout`, tracking the active captured `--window-id` directly and cropping to the detected shared-screen + speaker-panel `content_rect` emitted by `--detect-content-rect` so Zoom's top tab bar, docked right Chat/Participants sidebar, and bottom meeting controls remain live and clickable), using exact union-area occlusion checks and a frameless click-through same-renderer portal overlay (`src/ui/components/StickyOverlay.tsx`).
- **Zoom Shared Screen preset (`us.zoom.xos`):** `--list-windows` returns visible layer-0 windows (`windowId`, `title`, `width`, `height`, `x`, `y`). `src/video/zoomWindows.ts` prioritizes explicit shared-screen titles and active meeting/webinar stages while excluding the Zoom Workplace lobby and utility panels (Chat, Participants, Settings). When capturing a shared screen or explicit Zoom window, `--require-window` locks to that exact `windowId` and exits cleanly if the window closes (`video:windowClosed`), pausing preview and polling for the next share without widening to the lobby or restarting audio.
- **`stdin` commands:** `STOP\n` (or EOF).
- **`stderr` NDJSON events** (parsed in `src/video/windowCapture.ts`):
  - `{"type":"ready","width":number,"height":number,"fps":number,"windowId":number,"windowTitle":string,"showsCursor":false}`
  - `{"type":"content_rect","left":number,"top":number,"right":number,"bottom":number}` (emitted when `--detect-content-rect` is set and the stabilized Zoom stage content rect changes)
  - `{"type":"error","message":string}`
- **`stdout` binary framing** (21-byte little-endian header + H.264 Annex-B payload, max 16 MB guard):
  - Bytes `0..3`: `uint32 LE` payload length
  - Bytes `4..11`: `int64 LE` presentation timestamp in microseconds (`timestampUs`)
  - Bytes `12..19`: `int64 LE` wall-clock capture epoch in milliseconds (`capturedEpochMs`)
  - Byte `20`: `uint8` flags (bit `0` = `isKeyFrame`)
  - Bytes `21..(21 + len - 1)`: Annex-B H.264 NAL units

**Browser Tab preset (Google Chrome & Microsoft Edge on macOS):** A cascading two-menu selector in the Applications dropdown lets you choose **Whole Window** or any open `http(s)://` tab from **Google Chrome** (`com.google.Chrome`) or **Microsoft Edge** (`com.microsoft.edgemac`), or click the browser toolbar action as a shortcut. Each browser's extension connects over `ws://127.0.0.1:38947/youtube/<nonce>/<chrome|edge>` with mutual HMAC-SHA256 authentication (`local.json`), so Chrome and Edge stay connected simultaneously with isolated tab lists and frame streams. On tab selection (`select-tab`), `bridge.js` injects `player.js` with `allFrames: true`, probes top-level and embedded iframe players (plus open Shadow DOM), and connects only the highest-scoring frame (`#movie_player video.html5-main-video` on `youtube.com/watch`; playback/audio/readiness/area scoring on all other sites). The companion captures the video element's media track via `captureStream()` + `MediaStreamTrackProcessor` (with `srcObject` track cloning and `requestVideoFrameCallback` fallback) and streams 21-byte framed Annex-B H.264 packets so playback continues even when the tab is unselected in the background. `video:ensureBrowserBridge`, `video:startYoutube`, `video:selectBrowserTab`, `video:refreshBrowserTabs`, and `video:stopYoutube` control the bridge, while `video:browserTabs`, `video:youtubeFrame`, and `video:youtubeStatus` update the UI without widening capture or restarting audio.

### 3. Soniox Real-Time STT Rolling Context & Glossary (`src/soniox/sttClient.ts`, `src/soniox/pipeline.ts`)
- **In-memory tail (`SONIOX_CONFIG.CONTEXT_MAX_CHARS = 2000`):** `SonioxTranslationPipeline` appends finalized `inputTranscript` chunks (`original` + same-target-language `none` tokens; never interim or translated output) via `appendRollingContext()`, preserving spacing across token events, advancing past mid-word cuts in space-delimited text, avoiding over-trimming CJK spans, and keeping UTF-16 surrogate pairs intact.
- **Custom glossary (`context.translation_terms`):** `normalizeTranslationTerms()` in `src/config/constants.ts` (browser-safe, re-exported by `sttClient.ts`) trims pairs, deduplicates by `source` (last wins), and caps at `MAX_TRANSLATION_TERMS = 100`. The dedicated **Glossary** tab in `src/ui/components/SettingsDialog.tsx` provides both a structured term list editor and a bulk `source -> target` (also `=>`, `→`, `=`) editor via `parseTranslationTermsText()` (ignoring blanks and `#` comments) and saves through `set_credentials`.
- **Injection & reset boundaries:** `SonioxSttClient.buildConfigMessage()` omits `context` when both `contextText` and `translationTerms` are empty; otherwise it emits `context.text` and/or `context.translation_terms` on connect, reconnects (`openSttClient()`, e.g. `408` idle timeouts or drops), and STT-only hot-swaps (`hotSwapSttClient()`, e.g. language switches, multi-speaker toggles, or live `updateConfig({ translationTerms })` changes without closing TTS). The rolling transcript buffer is cleared in `resetSpeakerVoices()` (app switches), `stop()`, and `hotSwapBothClients()` (API key changes) and is never persisted to disk.

### 4. Pluggable Real-Time TTS (`src-tauri/src/tts/`, `src/tts/`, `src/soniox/ttsClient.ts`)
- **Default — Soniox Real-Time TTS (`tts-rt-v2`):**
  - **Endpoint:** `wss://tts-rt.soniox.com/tts-websocket` (`Authorization: Bearer <SONIOX_API_KEY>`, `TCP_NODELAY`, `perMessageDeflate: false`).
  - **Per-sentence/clause pipelining (eliminates multi-second lookahead buffering while preserving full-sentence prosody):** `SmartPhraseBuffer` flushes complete sentences or grammatical clauses (`minClauseWords: 4` / `minClauseCjkChars: 10`, `8 words` / `24 CJK chars` word-boundary-safe cap, or `220 ms` debounce), and `SonioxTtsClient` opens a fresh `stream_id` per phrase on the same warm WebSocket with `text_end: true`:
    - Start stream: `{"model":"tts-rt-v2","stream_id":"tts-<n>","language":"en"|"zh"|"id"|"vi","voice":"Brooke"|"Meilin"|"Sari"|"Huong","audio_format":"pcm_s16le","sample_rate":24000,"speed":0.7..1.3,"reduce_silence":true}`
    - Send clause: `{"stream_id":"tts-<n>","text":"...","text_end":true}`
  - **Keepalive & idle recovery:** Sends `{"keep_alive":true}` every 10 s when idle (note: STT uses `{"type":"ping"}`, whereas TTS requires `{"keep_alive":true}`); `408 request_timeout` emits `idleTimeout` and reconnects silently without an error toast.
- **Optional — Inworld Realtime TTS-2 (`inworld-tts-2-flash` / `inworld-tts-2`):**
  - **Endpoint:** `wss://api.inworld.ai/tts/v1/voice:streamBidirectional` (`Authorization: Basic <INWORLD_API_KEY>`, `TCP_NODELAY`, `perMessageDeflate: false`).
  - **Per-clause pipelining (`contextId`):** Sends `create` (`voiceId`, `modelId`, BCP-47 `language`, `autoMode: false`, `audioConfig: { audioEncoding: "PCM", sampleRateHertz: 24000, speakingRate: 0.5..1.5 }`), `send_text`, and `close_context` back-to-back without waiting for `contextCreated`. On `stopSpeaking()`, sends `cancel_context` for active contexts so unprocessed text is neither synthesized nor billed.
  - **Voices & live hot-swap:** Uses cross-lingual built-in voice pools (`Ashley`, `Olivia`, `Sarah`, `Wendy` / `Dennis`, `Alex`, `Edward`, `Mark`) matched to detected speaker gender. Switching TTS provider, API key, or model during a live session hot-swaps **only** the TTS WebSocket while Soniox `stt-rt-v6` remains uninterrupted.
- **Shared FIFO queue & silence trimming (`OrderedStreamQueue`):** Both providers stream 24 kHz Int16LE mono PCM through shared leading/trailing dead-air trimming (`< -43.5 dBFS`, `10 ms` lead-in / `20 ms` breath + micro-fades, plus defensive WAV header stripping), strict FIFO `streamOrder` emission, and arrival-time `latencyMs` calculation (`isFirstChunk: true` on chunk 1 only).

---

## Lip-Sync Delay Math (`LiveLipSyncMath`)

Single source of truth in `src/ui/lipSyncMath.ts`, imported directly by both `src/ui/mediaController.ts` and `scripts/e2e-youtube.mjs` (via compiled `dist/ui/lipSyncMath.js`):

```text
pairedPhraseAudioMs = audioTapOverheadMs (25)
                    + phraseSynthLatencyMs (exact source start_ms -> TTS first PCM received)
                    + phrasePrePushWaitMs (exact worklet queue depth right before appending THIS phrase, clamped 80..550ms)
                    + audioOutputHwMs (max of WebAudio baseLatency+outputLatency and CoreAudio outputHwLatencyMs)

totalAudioMs = ema(prior-anchored warmup / 0.40 steady, median(last 11 pairedPhraseAudioMs))
totalVideoMs = videoDisplayOverheadMs (30) + visualBiasMsEma   (decodeMs pre-absorbed by DECODE_LEAD_MS = 35ms)

targetVideoDelayMs = clamp(0, 6500, round(totalAudioMs - audioSyncOffsetMs - totalVideoMs))

avDeltaMs = (liveAudioDelayMs - audioSyncOffsetMs) - liveVisualDelayMs   (>0: audio behind visual; <0: audio ahead)
```

- Transit time (`Date.now() - frame.capturedAtMs`) is subtracted when stamping each frame's `effCapPerf` on arrival so IPC/encode transit isn't double-counted.
- Pairing each phrase's own `phraseSynthLatencyMs` (`>= 600ms`) with its own un-padded `phrasePrePushWaitMs` eliminates double-counting when pipelined TTS chunks arrive behind a queued utterance.
- Early phrases (arriving faster than live Cinema `Vis` while worklet queue `< 120 ms`) receive bounded alignment silence (`≤ 550 ms`) inside `src/ui/pcm-worklet.js` so voice lands on the delayed speaker's lips without ratcheting `Vis` upward; conversely, queues `> 120 ms` losslessly compress internal dead pauses (`< -46 dBFS`) at 5:1 (or 7:1 when `> 600 ms`). For sustained playout backlogs (`queueMs >= 750 ms` for `300 ms`), the renderer sends `audio:setBacklogSpeedBoost(true)` to temporarily boost TTS speed via `SonioxTranslationPipeline.setRuntimeSpeedOverride(clampTtsSpeed(max(base, 1.3)))` (0 ms interruption, no persisted-setting mutation, `2.0 s` toggle cooldown) and clears it once `queueMs <= 350 ms`.
- `visualBiasMsEma` measures the exact residual `(drawnFrameAge - (poppedTargetDelay + 30))` per drawn frame (zero overshoot) and subtracts it from `targetVideoDelayMs` with a `35 ms` deadband and `45–260 ms/s` steady slew (up to `420 ms/s` during early warmup), never snapping once the first video frame is visible.

---

## Electron IPC Surface (`src/main.ts` ↔ `src/preload.ts`)

`BrowserWindow` runs with `contextIsolation: true`, `nodeIntegration: false`, exposing `window.translatorAPI`:

- **Invoke (`ipcMain.handle`):** `translator:getState`, `translator:prewarm`, `translator:switchApp`, `translator:start`, `translator:stop`, `translator:setPaused`, `translator:setTargetLanguage`, `apps:list` (all running GUI apps, sorted with audio-producing apps first, with icon caching), `video:resolveWindowForApp`, `video:listZoomWindows`, `video:startNative`, `video:stopNative`, `video:ensureBrowserBridge`, `video:startYoutube`, `video:selectBrowserTab`, `video:refreshBrowserTabs`, `video:stopYoutube`, `window:setSyncMode`, `window:setViewMode`, `window:togglePin`, `audio:setSoundMode`, `audio:setOriginalMuted`, `audio:setRemoveVoiceOnly`, `audio:setOriginalVolume`, `audio:setPlayTranslatedVoice`, `audio:setMultiSpeakerVoices`, `config:setCredentials`, `config:rememberCapture`, `usage:getSnapshot`, `usage:resetAll`, `usage:openBilling`.
- **Send (`ipcMain.on`):** `audio:setBacklogSpeedBoost`.
- **Push events (`webContents.send`):** `translator:state`, `translator:usage`, `translator:subtitle`, `translator:telemetry`, `translator:toast`, `audio:translated`, `audio:bgm`, `audio:rawPcm`, `audio:rawPassWindow`, `audio:interrupted`, `audio:outputRoute`, `video:nativeFrame`, `video:nativeContentRect`, `video:windowClosed`, `video:youtubeFrame`, `video:youtubeStatus`, `video:browserTabs`, `overlay:layout`.
- **Streaming server & single-host rooms:** `config:setTranslationServer`, `config:setRoomInvite`, and `rooms:{getState,create,copyLink,end}`; push event `rooms:state`. All three connection modes (`Shared Audio`, `Translation Server`, `Own API Keys`) live in **Settings > Engine & Keys** (first tab) and route translated audio, captions, `latencyMs`, and relative `same-language` windows through the unified main `audio:translated` / `translator:subtitle` / `audio:rawPassWindow` lip-sync pipeline on **Start**. See [Streaming translation](streaming-translation.md).

---

## Persistence & AI BGM Playback State

- **Settings:** `<app.getPath('userData')>/soniox-settings.json` (`0o600`). `.env` `SONIOX_API_KEY` takes precedence over saved key when non-empty. Also persists normalized `translationTerms` (`source`/`target` pairs for Soniox `context.translation_terms`); rolling transcript context stays strictly in memory.
- **Capture preferences:** Store the last app's bundle ID and name, browser video preset (`window` or `player`, migrating legacy `youtube` to `player`), Zoom preset (`window` or `shared-screen`), and per-browser last selected tab URL (`browserTabUrls` for `com.google.Chrome` and `com.microsoft.edgemac`, credential-stripped) in the settings file. Resolve the current process from app discovery and match remembered tabs against live extension tabs by exact URL, canonical path/YouTube `?v=`, or unambiguous origin; never persist PIDs, numeric `tabId`s, or window IDs.
- **Usage:** `<app.getPath('userData')>/soniox-usage-stats.json` (`0o600`), debounced 5 s writes and flushed on stop/exit.
- **Playback & AI Neural Vocal Separation (`src/audio/playback.ts`, `src/audio/vocalSeparator.ts`, `src/ui/bg-audio-worklet.js`):**
  - Original Muted is the default (so the local AI vocal separator never downloads or starts unless Keep BGM is enabled). The user's `soundMode` (`mute` | `bgm`) and `bgmVolume` are persisted in `soniox-settings.json` (`0o600`) across restarts. Mute disables AI-separated BGM; in Audio-only mode same-language speech goes through TTS.
  - `removeVoiceOnly === true` and `!originalMuted` and `originalVolume > 0.01`: native tap muted; `AiVocalSeparator` runs `UVR-MDX-NET-Inst_HQ_4.onnx` (`n_fft=5120`, `hop=1024`, `dim_f=2560`, `dim_t=256`, `64`-frame `~1.49 s` hop, `10`-frame right margin, `44.1 kHz` stereo via `src/audio/mdxStft.ts`) inside an isolated child process (prefers standalone `node` with `enableCpuMemArena: true`, capped `intraOpNumThreads` to `<= half cores`; falls back to `ELECTRON_RUN_AS_NODE=1` with `enableCpuMemArena: false` to avoid Electron's PartitionAlloc trap; `CoreML` `CPU_AND_NEURAL_ENGINE` on Apple Silicon / `ALL` on Intel Mac, `DirectML` on Windows, `CPU` fallback). Skips ONNX on silent hops (`peak < 0.0015`), auto-falls back to Mute if 4 consecutive hops exceed real-time budget on low-spec hardware, and auto-unloads worker RAM after 30 s in Mute mode. Streams timestamped instrumental chunks over `audio:bgm` to `src/ui/bg-audio-worklet.js` which aligns Hop #1 via `startupDelaySamples` and subtracts `tailAgeMs` to lock to Cinema `Vis` delay.
  - `originalMuted` or `!removeVoiceOnly`: native tap muted when `originalMuted === true`; BGM gain = `0`.
  - **Cinema Mode Same-Target-Language Original-Voice Passthrough:** With Cinema/Sticky Mode open, native speaker output muted (both Original Muted and Keep BGM modes — no local AI required), and spoken playback enabled, `SonioxTranslationPipeline.setCinemaRawPassthrough(true)` skips TTS for same-target-language tokens (`translation_status === "none"` matching `targetLanguage`). The desktop uses their interim and final `sameLangWindow` intervals (`audio:rawPassWindow`) to play delayed raw PCM (`audio:rawPcm`) through Ring B of `src/ui/bg-audio-worklet.js`, crossfading over 30 ms with silence (Original Muted) or AI BGM (Keep BGM).
