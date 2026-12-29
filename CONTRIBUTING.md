# Contributing to Live Translator

Thank you for your interest in contributing to **Live Translator**! Every bug report, documentation improvement, translation refinement, and pull request helps make real-time multilingual media and meetings accessible to more people.

By participating in this project, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).

---

## Development Setup

### Prerequisites

- **Node.js 20+** (22 LTS recommended)
- **macOS 14.2+** with Xcode Command Line Tools (`swiftc`) **or** **Windows 10 Build 20348+ / 11** with Visual Studio 2022 + CMake
- A [Soniox API key](https://console.soniox.com) (only required for live audio/video testing and E2E scorecards; unit tests and typecheck run completely offline)

### Install & Run Locally

```bash
git clone https://github.com/tqnghia1998/live-translate.git
cd live-translate
npm install
cp .env.example .env   # Optional: add SONIOX_API_KEY
npm run dev
```

### Website & Docs (`website/`)

The project landing page and documentation site live in `website/` (built with Astro + Starlight):

```bash
npm --prefix website install
npm run website:dev
```

---

## Architectural Guardrails

Before editing core subsystems, please review [docs/architecture.md](docs/architecture.md) and [docs/design-system.md](docs/design-system.md). A few non-negotiable invariants:

1. **Crash-safe audio restore:** Never leave a user's captured app muted on stop, error, or exit. Preserve cleanup hooks in `src/main.ts`, `src/audio/processTap.ts`, `native/macos/coreaudio_tap.swift`, and `native/windows/wasapi_loopback.cpp`.
2. **Isolated ONNX worker:** Never import `onnxruntime-node` in Electron's main process or `worker_threads` (Electron's PartitionAlloc traps `BFCArena::Extend`). Keep vocal separation inside `src/audio/vocalSeparatorWorker.ts` (`child_process.fork`).
3. **Single source of truth for lip-sync math:** Keep `LiveLipSyncMath` in `src/ui/lipSyncMath.ts` so the renderer and E2E scorecard stay aligned.
4. **UI design system:** Desktop UI components under `src/ui/` follow `@radix-ui/themes` (dark slate + teal) + `lucide-react`, enforced automatically by `tests/designSystem.test.ts`.
5. **Dual-tsconfig build:** `tsconfig.json` compiles main/preload (`src/` excluding `src/ui/`); `tsconfig.renderer.json` checks `src/ui/`.

---

## Verification Before Opening a Pull Request

Run all applicable checks locally and ensure they pass:

```bash
npm run typecheck
npm test
npm run build
```

If your changes touch `website/`:

```bash
npm run website:build
```

If your changes affect A/V lip-sync or live pipeline orchestration on macOS (and you have `SONIOX_API_KEY` set):

```bash
npm run test:e2e
```

Confirm the verdict reports `SYNCED` (`|offset| <= 150ms`).

---

## Pull Request Guidelines

- **Keep PRs focused:** One feature, bug fix, or refactor per PR makes review fast and clear.
- **Follow Conventional Commits:** Prefix commit and PR titles with `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, or `chore:`.
- **Add or update tests:** Include unit test coverage for new logic or regression tests for bug fixes.
- **Keep docs in sync:** If you change wire protocols, CLI flags, IPC channels, or settings, update `docs/architecture.md`, `README.md`, and `website/src/content/docs/` accordingly.
- **Never commit secrets:** Double-check that `.env`, API keys, and `extensions/youtube-player/local.json` are excluded from your diff.

---

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
