---
title: AI Vocal Removal (Keep BGM)
description: Remove only the human voice locally so background music and sound effects stay crisp and in sync.
---

## Mute Original vs. Keep BGM

You can switch background sound anytime with `⌘ / Ctrl + Shift + M`, on the idle screen, or inside **Settings → Audio & View**:

- **Mute Original (default):** Mutes the original app completely and plays only the translated voice. Great for meetings, lectures, and podcasts — uses zero extra memory for AI vocal separation.
- **Keep BGM:** Strips out only the human voice in real time while keeping background music, crowd noise, and sound effects playing cleanly underneath the translated voice. Great for YouTube videos, movies, and keynotes.

## Runs privately on your computer

- **One-time download:** The first time you enable **Keep BGM**, Live Translator automatically downloads and verifies a compact local voice-removal model (`59 MB`).
- **Fast local hardware:** Uses Apple Silicon's Neural Engine on Mac, DirectML on Windows, or CPU automatically — audio is never sent to any separate vocal-removal cloud service.
- **Stays in lip-sync:** Background music is aligned with Cinema Mode's video delay so music and sound effects match the screen with zero extra lag.
- **Friendly to lighter laptops:** Skips work during silence, frees memory automatically 30 seconds after you switch back to **Mute Original**, and falls back smoothly to Mute if a laptop cannot keep up in real time.
