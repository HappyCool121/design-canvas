# Design Canvas — Human + Agent Studio

A local-first infinite canvas webapp where a human and an AI coding agent collaborate visually on design intent—sharing reference images, notes, spatial comment pins, and live interactive website previews.

## Features

- **Infinite DOM-Based Canvas**: Smooth pan (`Space`+drag, wheel, or `H`), cursor-centered zoom (`Cmd/Ctrl`+scroll or pinch), top-right zoom controls & fit-to-content (`Shift+1`), collapsible right inspector drawer, and clean bottom interactive toolbar.
- **Images, Notes & Expandable Context**: Drag-and-drop, upload (`I`), or clipboard paste (`Cmd/Ctrl+V`) reference images, or drop color-coded sticky notes (`N`). Attach an expandable **Context** brief (inline expand + pop-out modal editor) and drop numbered Figma-style spatial comment pins (`C`) directly on exact spots.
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

## Scripts

- `pnpm dev` — run backend + Vite frontend together
- `pnpm build` — typecheck & build frontend + backend
- `pnpm start` — serve built production app on port `4310`
- `pnpm mcp` — run stdio MCP bridge
- `pnpm test` — run Vitest test suite
