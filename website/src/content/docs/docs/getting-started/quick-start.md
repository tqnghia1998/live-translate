---
title: Quick Start
description: Download Live Translator for Apple Silicon macOS, or build from source on Intel Mac and Windows.
---

## Option 1: Download for macOS (Apple Silicon)

Prebuilt `.dmg` installers are available for **Apple Silicon Macs (M1–M4, macOS 14.2+)** on the [GitHub Releases page](https://github.com/tqnghia1998/live-translate/releases/latest):

1. Download the latest `Live-Translator-*-mac-arm64.dmg`.
2. Open the `.dmg` and drag **Live Translator** into your **Applications** folder.
3. Open **Live Translator** and paste your [Soniox API key](https://console.soniox.com) inside **Settings → Engine & Keys** (or paste a teammate's [Shared Room](/live-translate/docs/features/shared-rooms/) invite link — no key needed).

:::tip[First-time open on macOS]
Because this open-source build is not notarized with a paid Apple Developer account yet, macOS may say it cannot verify the developer. Run this once in Terminal and reopen the app:
```bash
xattr -cr "/Applications/Live Translator.app"
```
:::

:::note[Using an Intel Mac or Windows?]
Prebuilt installers currently target **Apple Silicon macOS** only. If you are on an **Intel Mac** or **Windows 10/11**, follow Option 2 below to build it yourself in three commands.
:::

---

## Option 2: Build from source (Intel Mac, Windows, or developers)

### What you need

- **Node.js 20 or newer** and **Rust** (`rustup` stable toolchain)
- **macOS 14.2+** (with Xcode Command Line Tools: `xcode-select --install`) **or** **Windows 10 / 11** (with Visual Studio 2022 and CMake)
- A **Soniox API key** from [console.soniox.com](https://console.soniox.com) — or a teammate's Shared Room link

### Clone, install, and run

```bash
git clone https://github.com/tqnghia1998/live-translate.git
cd live-translate
npm install
cp .env.example .env   # Optional: add SONIOX_API_KEY
npm run dev
```

Or build once and start anytime:

```bash
npm run build
npm start
```

To build your own macOS `.dmg` locally:

```bash
npm run dist:mac
```

---

## Start translating

1. Click **Choose Source** in the top-left corner. Apps that are currently playing sound appear at the top with a green dot.
2. Pick your target language (**English**, **Chinese**, **Indonesian**, or **Vietnamese**). Live Translator detects any spoken language automatically.
3. Click **Start** (or press `⌘ / Ctrl + Shift + T`).
4. Optional: click **Keep BGM** (or press `⌘ / Ctrl + Shift + M`) to keep background music and sound effects while replacing only the human voice.
