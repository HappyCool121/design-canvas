import { getOrcaFrame, getRuntimeMode } from "./env";

export type ThemeScheme = "light" | "dark";
export type ThemeMode = "orca" | "light" | "dark";

let currentMode: ThemeMode = "orca";
let lastHostScheme: ThemeScheme = "light";

export function applyCanvasTheme(colorScheme: ThemeScheme, mode?: ThemeMode): void {
  lastHostScheme = colorScheme;
  if (mode === "orca" || mode === "light" || mode === "dark") {
    currentMode = mode;
  }
  if (typeof document === "undefined") return;

  const effective: ThemeScheme = currentMode === "orca" ? colorScheme : currentMode;
  const html = document.documentElement;
  const runtime = getRuntimeMode();

  html.dataset.canvasRuntime = runtime;
  html.dataset.canvasTheme = effective;
  html.dataset.canvasThemeMode = currentMode;

  if (runtime !== "orca-editor" && runtime !== "orca-sidebar") {
    // In Custom Editor & HTML Sidebar frames, Orca manages html.light / html.dark classes directly;
    // in Embedded Browser / standalone mode, we manage them here.
    html.classList.toggle("dark", effective === "dark");
    html.classList.toggle("light", effective === "light");
  }
}

export function getCanvasThemeMode(): ThemeMode {
  return currentMode;
}

export function initOrcaThemeSync(): () => void {
  if (typeof document === "undefined") return () => {};
  const runtime = getRuntimeMode();
  document.documentElement.dataset.canvasRuntime = runtime;

  if (runtime === "orca-editor" || runtime === "orca-sidebar") {
    const orca = getOrcaFrame();
    const initial: ThemeScheme = document.documentElement.classList.contains("dark") ? "dark" : "light";
    applyCanvasTheme(initial);
    void orca?.plugin?.request("orca.reportTheme", { colorScheme: initial }).catch(() => {});

    const sub = orca?.on?.("theme", (payload) => {
      const next = (payload as { colorScheme?: ThemeScheme })?.colorScheme;
      if (next === "light" || next === "dark") {
        // Preserve explicit user mode across host theme events
        applyCanvasTheme(next);
        void orca?.plugin?.request("orca.reportTheme", { colorScheme: next }).catch(() => {});
      }
    });
    return () => sub?.dispose();
  }

  // Standalone / Orca Browser initial preference until WebSocket pushes `orca:theme`
  const prefersDark =
    typeof window !== "undefined" &&
    runtime === "orca-browser" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  applyCanvasTheme(prefersDark ? "dark" : lastHostScheme);
  return () => {};
}
