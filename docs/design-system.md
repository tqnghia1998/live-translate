# Live Translator Design System

Single UI library, single design system, one guiding principle: **Simple to use.**

## Stack & Theme Contract

- **UI Library:** `@radix-ui/themes`
- **Icons:** `lucide-react` (consistent `strokeWidth={1.75}` / `2`, zero Unicode or emoji structural icons)
- **Root Theme (`src/ui/App.tsx`):**

```tsx
<Theme
  appearance="dark"
  accentColor="teal"
  grayColor="slate"
  radius="large"
  scaling="100%"
  panelBackground="solid"
>
```

## Layout & Simplicity Principles

1. **Ultra-Simple 3-Step Top Bar (`src/ui/components/TopBar.tsx`):**
   - **Left:** Source Picker (`Popover`).
   - **Center:** Target Language (`Select`) + Start / Stop (`Button`).
   - **Right:** Split live status badges (`Sync`, `Delay`, `FPS`, hidden when idle) + quiet icon triggers for Stick to Video (`⌘⇧O`), Rooms (`Dialog`), and Settings & Usage (`Dialog` with `Audio & View`, `Engine & Keys`, `Usage` tabs).
2. **Cinema-First Stage (`src/ui/components/Stage.tsx`):**
   - Idle state shows a calm, centered hero with a single obvious primary action (`Start Translating` or `Choose Source`).
   - Active Cinema Mode stays unobstructed full-bleed video with cinema-legible dual-line subtitles.
3. **Zero Ad-Hoc UI Drift:**
   - Never add custom `.btn`, `.card`, `.modal`, `.popover`, or toggle CSS classes.
   - Never use `window.confirm()`, `window.prompt()`, or `window.alert()`; use Radix `AlertDialog` and `Dialog`.
   - Never hardcode hex colors inside React components (`src/ui/components/**`, `src/ui/App.tsx`); reference Radix tokens (`var(--gray-*)`, `var(--teal-*)`, `var(--accent-*)`, `var(--radius-*)`).
   - Keep `src/ui/app.css` strictly to Electron window drag regions, full-bleed canvas layout, and cinema subtitle scrim/shadow legibility.
   - **Portal overlay exception (`src/ui/components/StickyOverlay.tsx`):** The frameless transparent Stick-to-Video overlay renders into a separate `about:blank` child document outside the root `<Theme>` stylesheet, so it injects minimal self-contained `rgba(...)` HUD & subtitle styles matching the slate + teal + `10px` radius contract (no hardcoded hex values).

## Verification

`tests/designSystem.test.ts` enforces the Radix `<Theme>` contract, forbids `window.confirm`/`window.alert`/`window.prompt`, forbids hardcoded hex colors in UI components, and forbids structural emoji/Unicode control glyphs.
