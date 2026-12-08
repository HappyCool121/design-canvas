# Design Canvas — Human + Agent Studio

A local-first infinite canvas webapp where a human and an AI coding agent collaborate visually on design intent—sharing reference images, notes, spatial comment pins, and live interactive website previews.

## Features

- **Infinite DOM-Based Canvas**: Smooth pan (`Space`+drag, wheel, or `H`), cursor-centered zoom (`Cmd/Ctrl`+scroll or pinch), top-right zoom controls & fit-to-content (`Shift+1`), collapsible right inspector drawer, and clean bottom interactive toolbar.
- **Images, Videos, Notes & Expandable Context**: Drag-and-drop, upload (`I` / Video button), or clipboard paste (`Cmd/Ctrl+V`) reference images and videos (MP4, WebM, MOV, etc.), or drop color-coded sticky notes (`N`). Videos feature native playback, timeline scrubbing, loop/mute toggles, automatic poster frame extraction, and timestamped spatial comment pins (`C`) that seek directly to the commented frame.
- **Live Website Previews (`W`)**:
  - Embed **live URLs** (e.g., `http://localhost:3000`) or **inline HTML/CSS/JS prototypes** served from `/previews/:id` (same-origin so prototypes can reference uploaded canvas images via `/assets/<filename>`).
  - Quick device presets (`Desktop 1440×900`, `Laptop 1280×800`, `Tablet 768×1024`, `Mobile 390×844`, `1:1 Responsive`, `Custom W×H`).
  - Free-reflow resizing via 8 corner/edge handles by default, plus a persisted **Lock / Unlock Aspect Ratio** toggle for proportional scaling and a **Dynamic Scale** slider.
  - **Annotate vs. Interact** toggle so you can either drag/pin comments on the preview or browse, scroll, and click inside the live page.
- **Visual Grounding for AI Agents (MCP)**:
  - Streamable HTTP MCP endpoint at `http://localhost:4310/mcp`
  - Stdio MCP bridge via `pnpm mcp`
  - `inspect_node` returns **pin-annotated PNGs** (`#1`, `#2`, … composited directly onto images or live headless Chrome screenshots of website previews) alongside normalized `%` / pixel coordinates and comment threads.
  - Agents can reply to comments, drop clarifying pins, resolve threads, add notes/images, and create/hot-reload website previews live over WebSockets.
- **Zero-Config Fallback**: Click **Connect Agent** in the top bar for copyable MCP config JSON or a one-click **Copy Markdown Context** brief.

## Quick Start

```bash
pnpm install
pnpm dev
```

- Webapp: `http://localhost:5173`
- Local API & WebSocket server: `http://localhost:4310`
- MCP Streamable HTTP endpoint: `http://localhost:4310/mcp`

## Orca Plugin

Build the self-contained Orca plugin (`orca-plugin/`, zero `node_modules/`, ~16 files):

```bash
pnpm build:plugin
pnpm plugin:validate
pnpm plugin:check
pnpm plugin:test
```

Load into Orca Desktop as a development plugin:

```bash
orca plugin dev load ./orca-plugin
# Orca will print the exact capability grants & --approve <fingerprint> command
```

Once enabled in Orca:
- **Zero-setup background server & Auto-MCP**: Orca keeps the worker running automatically and injects `design-canvas` (`http://127.0.0.1:4310/mcp`) into launched agents under *Settings → MCP servers → From plugins*.
- **Three integrated surfaces**:
  - **Live Browser Mode** (default — `Cmd/Ctrl+Shift+D` or Status Bar click): Opens/reuses the board in an Orca Embedded Browser tab with full live `localhost` website previews, video streaming, Orca theme sync, and Orca Agents controls. *(Enable Settings → Browser → Agent Browser Use for 1-click tab opening.)*
  - **Native Custom Editor (`*.canvas.json`)**: Double-click any `.canvas.json` file or use Orca's `+` tab menu → **Design Canvas**.
  - **Sidebar Companion Panel**: Switch workspace boards, manage Focus Sessions, jump to or send pins to terminals, and launch Orca agents directly onto a Focus Session.

## Scripts

- `pnpm dev` — run backend + Vite frontend together
- `pnpm build` — typecheck & build standalone frontend + backend
- `pnpm build:plugin` — build self-contained Orca plugin into `orca-plugin/`
- `pnpm plugin:validate` / `plugin:check` / `plugin:test` / `plugin:inspect` — validate, render-check, test, and inspect `./orca-plugin`
- `pnpm start` — serve built production app on port `4310`
- `pnpm mcp` — run stdio MCP bridge
- `pnpm test` — run Vitest test suite
