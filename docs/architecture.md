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
       │                        └─ SonioxTtsClient (tts-rt-v2) OR CartesiaTtsClient (sonic-3.6) ──► SmartPhraseBuffer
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

1. **Main & Preload (`tsconfig.json`):** Compiles `src/**/*.ts` (excluding `src/ui/renderer.ts`, `src/ui/lipSyncMath.ts`, and `tests/`) to CommonJS in `dist/`.
2. **Renderer (`tsconfig.renderer.json`):** Compiles `src/ui/renderer.ts` and `src/ui/lipSyncMath.ts` to ES2022 modules in `dist/.renderer-tmp/ui/`.
3. **UI Copy (`scripts/copy-ui.mjs`):** Copies `src/ui/*.{html,css,js}` (including `pcm-worklet.js` and `bg-audio-worklet.js`) and moves `dist/.renderer-tmp/ui/*` into `dist/ui/`, then removes `dist/.renderer-tmp/`.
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
- **CLI:** `--pid <pid> [--window-id <id>] [--fps <15..60>] [--max-width <640..3840>] [--max-height <360..2160>]` (default `60` fps, native Retina up to `3840×2160` @ `18 Mbps` on standard systems, `10 Mbps` for `1080p60` (`width <= 1920`), and `30` fps / `1280×720` @ `4 Mbps` on `light` hardware tier: ≤8 GB RAM, ≤4 cores, or Intel Mac)
- **`stdin` commands:** `STOP\n` (or EOF).
- **`stderr` NDJSON events** (parsed in `src/video/windowCapture.ts`):
  - `{"type":"ready","width":number,"height":number,"fps":number,"windowId":number,"windowTitle":string,"showsCursor":false}`
  - `{"type":"error","message":string}`
- **`stdout` binary framing** (21-byte little-endian header + H.264 Annex-B payload, max 16 MB guard):
  - Bytes `0..3`: `uint32 LE` payload length
  - Bytes `4..11`: `int64 LE` presentation timestamp in microseconds (`timestampUs`)
  - Bytes `12..19`: `int64 LE` wall-clock capture epoch in milliseconds (`capturedEpochMs`)
  - Byte `20`: `uint8` flags (bit `0` = `isKeyFrame`)
  - Bytes `21..(21 + len - 1)`: Annex-B H.264 NAL units

### 3. Soniox Real-Time TTS Pipelined WebSocket (`src/soniox/ttsClient.ts`)
- **Endpoint:** `wss://tts-rt.soniox.com/tts-websocket` (`Authorization: Bearer <SONIOX_API_KEY>`, `TCP_NODELAY`, `perMessageDeflate: false`).
- **Per-sentence/clause pipelining (eliminates multi-second lookahead buffering while preserving full-sentence prosody):** `SmartPhraseBuffer` flushes complete sentences or grammatical clauses (`minClauseWords: 4` / `minClauseCjkChars: 10`, `8 words` / `24 CJK chars` word-boundary-safe cap, or `220 ms` debounce), and `SonioxTtsClient` opens a fresh `stream_id` per phrase on the same warm WebSocket with `text_end: true`:
  - Start stream: `{"model":"tts-rt-v2","stream_id":"tts-<n>","language":"en"|"zh"|"id"|"ja"|"vi","voice":"Brooke"|"Meilin"|"Sari"|"Rina"|"Huong","audio_format":"pcm_s16le","sample_rate":24000,"speed":0.7..1.3,"reduce_silence":true}`
  - Send clause: `{"stream_id":"tts-<n>","text":"...","text_end":true}`
- **Server responses & silence trimming:** JSON frames `{"stream_id":"tts-<n>","audio":"<base64 pcm_s16le 24kHz>","audio_end"?:true,"terminated"?:true}`. Leading/trailing dead air (`< -43.5 dBFS`) is trimmed losslessly (`10 ms` lead-in / `20 ms` breath + micro-fades), `isFirstChunk` is set `true` only on chunk 1 so continuation chunks never pollute latency telemetry, and concurrent streams emit strictly in FIFO `streamOrder`.
- **Keepalive & idle recovery:** Sends `{"keep_alive":true}` every 10 s when idle (note: STT uses `{"type":"ping"}`, whereas TTS requires `{"keep_alive":true}`); `408 request_timeout` emits `idleTimeout` and reconnects silently without an error toast.

### 4. Cartesia Sonic 3.6 Real-Time TTS WebSocket (`src/tts/cartesiaTtsClient.ts`)
- **Endpoint:** `wss://api.cartesia.ai/tts/websocket?cartesia_version=2026-08-14` (`X-API-Key` + `Cartesia-Version` headers, `model_id: "sonic-3.6"`, default voice Paige `86faee7e-bf54-4293-bd90-076138544609`, `TCP_NODELAY`, `perMessageDeflate: false`).
- **Pipelined full-sentence `context_id` streaming:** Buffers complete sentences or substantial clauses (`maxWords: 12`, `maxCjkChars: 32`, `minClauseWords: 5`, `minClauseCjkChars: 12`, `260 ms` debounce, strictly word-boundary safe, flushes immediately on speaker switch, suppresses consecutive verbatim duplicate full sentences) and dispatches each on its own self-contained `context_id` (`continue: false`, normalized terminal punctuation) with a local `MAX_IN_FLIGHT_CONTEXTS = 2` queue to prevent `429` concurrency rejections. Supports per-speaker pitch-matched voices via `voiceResolver` (`src/audio/speakerPitch.ts`), attaches spoken `text` on chunk 1 for audio-locked subtitles, preserves FIFO `contextOrder` emission, trims leading/trailing silence, and sends `{ context_id, cancel: true }` on interruption.

---

## Lip-Sync Delay Math (`LiveLipSyncMath`)

Single source of truth in `src/ui/lipSyncMath.ts`, imported directly by both `src/ui/renderer.ts` and `scripts/e2e-youtube.mjs` (via compiled `dist/ui/lipSyncMath.js`):

```text
pairedPhraseAudioMs = audioTapOverheadMs (25)
                    + phraseSynthLatencyMs (exact source start_ms -> TTS first PCM received)
                    + phrasePrePushWaitMs (exact worklet queue depth right before appending THIS phrase, clamped 80..550ms)
                    + audioOutputHwMs (max of WebAudio baseLatency+outputLatency and CoreAudio outputHwLatencyMs)

totalAudioMs = ema(prior-anchored warmup / 0.40 steady, median(last 11 pairedPhraseAudioMs))
totalVideoMs = videoDisplayOverheadMs (30) + visualBiasMsEma   (decodeMs pre-absorbed by DECODE_LEAD_MS = 35ms)

targetVideoDelayMs = clamp(0, 4500, round(totalAudioMs - totalVideoMs))

avDeltaMs = liveAudioDelayMs - liveVisualDelayMs   (>0: audio behind visual; <0: audio ahead)
```

- Transit time (`Date.now() - frame.capturedAtMs`) is subtracted when stamping each frame's `effCapPerf` on arrival so IPC/encode transit isn't double-counted.
- Pairing each phrase's own `phraseSynthLatencyMs` (`>= 600ms`) with its own un-padded `phrasePrePushWaitMs` eliminates double-counting when pipelined TTS chunks arrive behind a queued utterance.
- Early phrases (arriving faster than live Cinema `Vis` while worklet queue `< 120 ms`) receive bounded alignment silence (`≤ 550 ms`) inside `src/ui/pcm-worklet.js` so voice lands on the delayed speaker's lips without ratcheting `Vis` upward; conversely, queues `> 120 ms` losslessly compress internal dead pauses (`< -46 dBFS`) at 5:1 (or 7:1 when `> 600 ms`). For sustained playout backlogs (`queueMs >= 1100 ms` for `500 ms`), the renderer sends `audio:setBacklogSpeedBoost(true)` to temporarily boost TTS speed via `SonioxTranslationPipeline.setRuntimeSpeedOverride(min(1.3, max(base, 1.28)))` (0 ms interruption, no persisted-setting mutation, `2.5 s` toggle cooldown) and clears it once `queueMs <= 450 ms`.
- `visualBiasMsEma` measures the exact residual `(drawnFrameAge - (poppedTargetDelay + 30))` per drawn frame (zero overshoot) and subtracts it from `targetVideoDelayMs` with a `35 ms` deadband and `45–260 ms/s` steady slew (up to `420 ms/s` during early warmup), never snapping once the first video frame is visible.

---

## Electron IPC Surface (`src/main.ts` ↔ `src/preload.ts`)

`BrowserWindow` runs with `contextIsolation: true`, `nodeIntegration: false`, exposing `window.translatorAPI`:

- **Invoke (`ipcMain.handle`):** `translator:getState`, `translator:prewarm`, `translator:switchApp`, `translator:start`, `translator:stop`, `translator:setTargetLanguage`, `apps:list` (filtered to apps with `isProducingAudio === true`, plus the active tapped app while recording), `video:resolveWindowForApp`, `video:startNative`, `video:stopNative`, `window:setSyncMode`, `window:togglePin`, `audio:setSoundMode`, `audio:setOriginalMuted`, `audio:setRemoveVoiceOnly`, `audio:setOriginalVolume`, `audio:setPlayTranslatedVoice`, `audio:setMultiSpeakerVoices`, `config:setCredentials`, `usage:getSnapshot`, `usage:resetAll`, `usage:openBilling`.
- **Send (`ipcMain.on`):** `audio:setBacklogSpeedBoost`.
- **Push events (`webContents.send`):** `translator:state`, `translator:usage`, `translator:subtitle`, `translator:telemetry`, `translator:toast`, `audio:translated`, `audio:bgm`, `audio:rawPcm`, `audio:rawPassWindow`, `audio:interrupted`, `audio:level`, `audio:outputRoute`, `video:nativeFrame`.

---

## Persistence & AI BGM Playback State

- **Settings:** `<app.getPath('userData')>/soniox-settings.json` (`0o600`). `.env` `SONIOX_API_KEY` takes precedence over saved key when non-empty.
- **Usage:** `<app.getPath('userData')>/soniox-usage-stats.json` (`0o600`), debounced 5 s writes and flushed on stop/exit.
- **Playback & AI Neural Vocal Separation (`src/audio/playback.ts`, `src/audio/vocalSeparator.ts`, `src/ui/bg-audio-worklet.js`):**
  - `removeVoiceOnly === true` (default) and `!originalMuted` and `originalVolume > 0.01`: native tap muted; `AiVocalSeparator` runs `UVR-MDX-NET-Inst_HQ_4.onnx` (`n_fft=5120`, `hop=1024`, `dim_f=2560`, `dim_t=256`, `64`-frame `~1.49 s` hop, `10`-frame right margin, `44.1 kHz` stereo via `src/audio/mdxStft.ts`) inside an isolated child process (prefers standalone `node` with `enableCpuMemArena: true`, capped `intraOpNumThreads` to `<= half cores`; falls back to `ELECTRON_RUN_AS_NODE=1` with `enableCpuMemArena: false` to avoid Electron's PartitionAlloc trap; `CoreML` `CPU_AND_NEURAL_ENGINE` on Apple Silicon / `ALL` on Intel Mac, `DirectML` on Windows, `CPU` fallback). Skips ONNX on silent hops (`peak < 0.0015`), auto-falls back to Mute if 4 consecutive hops exceed real-time budget on low-spec hardware, and auto-unloads worker RAM after 30 s in Mute mode. Streams timestamped instrumental chunks over `audio:bgm` to `src/ui/bg-audio-worklet.js` which aligns Hop #1 via `startupDelaySamples` and subtracts `tailAgeMs` to lock to Cinema `Vis` delay.
  - `originalMuted` or `!removeVoiceOnly`: native tap muted when `originalMuted === true`; BGM gain = `0`.
  - **Cinema Mode Same-Target-Language Original-Voice Passthrough:** When Cinema Mode is open (`syncModeEnabled === true`), `SonioxTranslationPipeline.setCinemaRawPassthrough(true)` emits real-time `sameLangWindow` intervals (`audio:rawPassWindow`) on both interim and final same-target-language tokens (`translation_status === "none"` matching `targetLanguage`) and skips TTS re-synthesis for them, while `main.ts` streams batched raw tapped PCM (`audio:rawPcm`) into Ring B of `src/ui/bg-audio-worklet.js`. Inside the worklet, Ring B delays raw stereo audio to exact Cinema `Vis` and click-free crossfades (30 ms) between AI BGM (or silence in Mute mode) and the speaker's real human voice at `0 ms` lip-sync, avoiding 4–6 s Soniox same-language finalization stalls and TTS backlogs.
