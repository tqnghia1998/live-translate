# AGENTS.md

Working rules and non-obvious invariants for `universal-live-translator` (Tauri v2 + Rust backend + React/TypeScript UI + Soniox `stt-rt-v6` + Soniox `tts-rt-v2` + AI Neural Vocal Separator `UVR-MDX-NET` + OS-native audio/video helpers).

## Reference Pointers

- **Native helper CLI flags, NDJSON / 21-byte H.264 / Soniox TTS / AI vocal-separator protocols, IPC surface, and lip-sync math:** read [docs/architecture.md](docs/architecture.md) before editing `native/`, `src/audio/processTap.ts`, `src/audio/vocalSeparator*.ts`, `src/video/windowCapture.ts`, `src/soniox/ttsClient.ts`, `src/preload.ts`, or `LiveLipSyncMath` in `src/ui/lipSyncMath.ts`.

## Non-Obvious Invariants

- **Crash-safe audio restore (hard guardrail):** Never leave the user's captured app muted on exit, error, or stop. Preserve `emergency_fail_safe_cleanup()` in `src-tauri/src/state.rs`, `RunEvent::Exit`/`ExitRequested` hooks in `src-tauri/src/lib.rs`, `ProcessTap::emergency_restore_sync()` (and `Drop`) in `src-tauri/src/audio/process_tap.rs`, and signal + stdin-EOF unmute handlers in `native/macos/coreaudio_tap.swift` and `native/windows/wasapi_loopback.cpp`.
- **Soniox STT token routing:** Forward finalized translated tokens (`is_final === true && translation_status === "translation"`) to TTS immediately mid-sentence, and also pass through same-target-language finalized tokens (`translation_status === "none"` matching `targetLanguage`) since Soniox emits no `"translation"` duplicate when the speaker speaks the target language while original vocals are muted/removed; keep `original` tokens for source captions only, strip control markers (`<end>`, `<fin>`, `<eos>`), and keep the 10 s `{"type":"ping"}` keepalive (Soniox closes idle sockets at 20 s with `408 request_timeout`, which must reconnect silently without an error toast).
- **Soniox TTS pipelining & keepalive (`src/soniox/ttsClient.ts`):** Send a fresh `stream_id` + `text_end: true` per clause on one persistent `wss://tts-rt.soniox.com/tts-websocket` socket (leaving a stream open without `text_end: true` causes 4 s+ lookahead buffering), preserve strict FIFO `streamOrder` emission across concurrent streams, set `isFirstChunk: true` only on chunk 1 so continuation chunks never emit bogus latency samples, clamp `speed` to `[0.7, 1.3]`, and send `{"keep_alive":true}` (NOT `{"type":"ping"}`) every 10 s between clauses. Temporary backlog catch-up boosts (`setRuntimeSpeedOverride` via `audio:setBacklogSpeedBoost`) must never mutate persisted `ttsSpeed` and must NOT be cleared in `resetSttClockState()` (only `stop()` or an explicit `updateConfig({ ttsSpeed })` resets it).
- **AI Neural Vocal Separator (`src-tauri/src/audio/vocal_separator.rs`):** Runs `ort` (ONNX Runtime Rust bindings with CoreML on macOS / DirectML on Windows / CPU fallback) on a dedicated OS worker thread (`vocal-separator-ort`) inside the Tauri Rust backend, with 1.8 s prefill history, silent-hop skipping, and 4-hop slow-hardware fallback to Mute. Keep the legacy Node worker (`src/audio/vocalSeparatorWorker.ts`) isolated in a child process if invoked from Node tests/scripts.
- **Audio framing & sample rates:** Maintain strict 16 kHz Int16LE mono 20 ms (`640`-byte) frames into Soniox STT and 24 kHz Int16LE mono PCM into `src/ui/pcm-worklet.js`. Keep `TCP_NODELAY` enabled and `perMessageDeflate: false` on both Soniox WebSockets.
- **Dual-tsconfig renderer build:** `tsconfig.json` excludes `src/ui/`; `tsconfig.renderer.json` typechecks all React + Radix Themes UI modules (`src/ui/**/*.{ts,tsx}`) and compiles `src/ui/lipSyncMath.ts`, while `scripts/copy-ui.mjs` bundles `src/ui/main.tsx` (with `@radix-ui/themes` + `lucide-react`) via `esbuild` into `dist/ui/renderer.js` + `dist/ui/renderer.css` and copies `src/ui/*.{html,js}` + `lipSyncMath.js` into `dist/ui/`. Any new static file or worklet under `src/ui/` must be copied by `scripts/copy-ui.mjs` and comply with the CSP in `src/ui/index.html`.
- **UI & Design System:** Standardized on `@radix-ui/themes` + `lucide-react` (dark slate + teal theme contract documented in [docs/design-system.md](docs/design-system.md) and enforced by `tests/designSystem.test.ts`).
- **Lip-sync math single source of truth:** `LiveLipSyncMath` lives in `src/ui/lipSyncMath.ts` and is imported directly by both `src/ui/mediaController.ts` and `scripts/e2e-youtube.mjs` (via compiled `dist/ui/lipSyncMath.js`).
- **Windows loopback mute constraint:** WASAPI Process Loopback captures post-session-volume audio; muting via `ISimpleAudioVolume` silences loopback too. Keep per-process endpoint rerouting (`TRANSLATOR_NULL_ENDPOINT_ID`) as the mute mechanism in `native/windows/wasapi_loopback.cpp`.
- **Credentials & persistence:** Write persisted settings (`soniox-settings.json`) and usage (`soniox-usage-stats.json`) with mode `0o600`; non-empty `.env` `SONIOX_API_KEY` overrides the saved key on startup.

## Verification Criteria

Before finishing any code change, every applicable check below must be green:

1. Run `npm run typecheck` (checks both `tsconfig.json` and `tsconfig.renderer.json`).
2. Run `npm test` (Vitest suite in `tests/`) and `npm run test:rust` (`cargo test --manifest-path src-tauri/Cargo.toml`).
3. Run `npm run build` whenever editing `src-tauri/`, `native/`, `src/ui/`, or build scripts so compiled `dist/`, `native/bin/*`, and Tauri binary stay in sync with source.
4. Run `npm run test:e2e:modes` on macOS (included in `npm run verify:release` and `.github/workflows/release.yml`) whenever changing Cinema mode, Sticky mode, Zoom/YouTube video pipelines, or before any release — verifies YouTube & Zoom across both Cinema and Sticky modes in real macOS WKWebViews plus live `window_capture` occlusion tracking.
5. When changing A/V lip-sync or live pipeline orchestration on macOS with `SONIOX_API_KEY` configured, run `npm run test:e2e` and confirm `Verdict: ✅ SYNCED` (`|offset| <= 150ms`).
