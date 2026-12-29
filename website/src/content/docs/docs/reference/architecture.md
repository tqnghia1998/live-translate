---
title: Architecture
description: High-level overview of how Live Translator is built, how the pieces connect, and how to run tests.
---

## How the pieces fit together

```text
Selected App Audio
  └─ Native macOS / Windows audio helper
       ├─ (Optional Keep BGM) Local AI vocal separator ──► Background music track
       └─ Speech stream ──► Soniox live translation & voices ──► Translated audio player

Selected App Video (Cinema / Stick to Video)
  └─ Native macOS capture or Chrome/Edge extension
       └─ Automatic delay alignment ──► Smooth 60 fps canvas + subtitles
```

- **Desktop app:** Tauri v2 (Rust backend + native OS WebView) with React 19 + Radix Themes (`dark` slate + `teal`) + Lucide icons.
- **Native helpers (`native/`):** Small Swift helpers on macOS (for per-app audio capture and cursor-free window capture) and a C++ helper on Windows (for per-app audio loopback).
- **Local AI vocal separator (`src-tauri/src/audio/vocal_separator.rs`):** Runs ONNX Runtime (`ort`) with CoreML/DirectML acceleration on a dedicated Rust worker thread so the UI stays fast and crash-free.
- **Shared Rooms server (`src/share/`):** Optional lightweight Node.js WebSocket server that lets one host share a live translation stream with teammates.

## Developer commands

```bash
npm run typecheck   # Type-check TypeScript and UI
npm test            # Run all JS/TS unit & design-system tests
npm run test:rust   # Run all Rust backend tests
npm run build       # Build UI bundle, browser extension, native helpers, and Tauri binary
npm run dist:mac    # Package Apple Silicon macOS .dmg installer
```

For full wire protocols, binary frame layouts, IPC channels, and lip-sync formulas, see [`docs/architecture.md`](https://github.com/tqnghia1998/live-translate/blob/master/docs/architecture.md) in the GitHub repository.
