import { useState } from "react";
import { Code2, Globe, Laptop, Monitor, Smartphone, Tablet, X } from "lucide-react";
import { VIEWPORT_PRESET_SIZES, type ViewportPreset } from "../../shared/types";
import { useCanvasStore } from "../store/useCanvasStore";
import { screenToWorld } from "../canvas/viewport";

interface AddWebPreviewModalProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

const STARTER_HTML = `<div style="min-height:100vh;background:#0b1020;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px;text-align:center;">
  <div style="display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;background:rgba(99,102,241,0.18);border:1px solid rgba(129,140,248,0.35);color:#c7d2fe;font-size:12px;font-weight:600;margin-bottom:20px;">
    Live Canvas Prototype
  </div>
  <h1 style="font-size:44px;font-weight:800;letter-spacing:-0.03em;margin:0 0 14px;">Build &amp; Iterate Visually</h1>
  <p style="max-width:520px;color:#94a3b8;font-size:17px;line-height:1.6;margin:0 0 28px;">
    Pin comments right onto this preview so your agent sees the exact pixel spot and updates the layout live.
  </p>
  <button style="background:linear-gradient(135deg,#6366f1,#8b5cf6);color:white;border:none;padding:12px 24px;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;">
    Get Started
  </button>
</div>`;

const PRESET_OPTIONS: {
  id: ViewportPreset;
  label: string;
  dim?: string;
  icon: typeof Monitor;
}[] = [
  { id: "desktop", label: "Desktop", dim: "1440×900", icon: Monitor },
  { id: "laptop", label: "Laptop", dim: "1280×800", icon: Laptop },
  { id: "tablet", label: "Tablet", dim: "768×1024", icon: Tablet },
  { id: "mobile", label: "Mobile", dim: "390×844", icon: Smartphone },
  { id: "responsive", label: "Responsive", dim: "1:1 Fit", icon: Monitor },
  { id: "custom", label: "Custom", dim: "W × H", icon: Monitor },
];

export function AddWebPreviewModal({ containerRef }: AddWebPreviewModalProps) {
  const { webPreviewModalOpen, setWebPreviewModalOpen, addWebPreview } = useCanvasStore();

  const [mode, setMode] = useState<"url" | "html">("url");
  const [url, setUrl] = useState("http://localhost:3000");
  const [html, setHtml] = useState(STARTER_HTML);
  const [css, setCss] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [preset, setPreset] = useState<ViewportPreset>("desktop");
  const [customW, setCustomW] = useState(1440);
  const [customH, setCustomH] = useState(900);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  if (!webPreviewModalOpen) return null;

  const handleSelectPreset = (next: ViewportPreset) => {
    setPreset(next);
    if (next !== "custom" && next !== "responsive") {
      setCustomW(VIEWPORT_PRESET_SIZES[next].width);
      setCustomH(VIEWPORT_PRESET_SIZES[next].height);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    if (mode === "url") {
      const trimmed = url.trim();
      if (!/^https?:\/\//i.test(trimmed)) {
        setLocalError("Please enter a valid http:// or https:// URL.");
        return;
      }
    } else if (!html.trim()) {
      setLocalError("Please provide some HTML content.");
      return;
    }

    setSubmitting(true);
    try {
      const el = containerRef.current;
      const center = screenToWorld(
        (el?.clientWidth ?? 1100) / 2,
        (el?.clientHeight ?? 750) / 2,
        useCanvasStore.getState().viewport,
      );

      const created = await addWebPreview({
        source:
          mode === "url"
            ? { kind: "url", url: url.trim() }
            : { kind: "html", html, ...(css.trim() ? { css } : {}) },
        title: title.trim() || undefined,
        description: description.trim(),
        viewportPreset: preset,
        viewportWidth: preset === "custom" ? customW : undefined,
        viewportHeight: preset === "custom" ? customH : undefined,
        x: Math.round(center.x - 300),
        y: Math.round(center.y - 200),
      });

      if (created) {
        setTitle("");
        setDescription("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      onClick={() => setWebPreviewModalOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl dark:border-transparent dark:bg-[#1c1d21] dark:shadow-[0_24px_60px_rgba(0,0,0,0.65)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4 dark:border-white/[0.06]">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-indigo-600 text-white dark:bg-[#2d3039] dark:text-[#eceef2]">
              <Globe className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900">Add Website Preview</h2>
              <p className="text-xs text-slate-500">
                Embed a live local dev server or render an interactive HTML prototype
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setWebPreviewModalOpen(false)}
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Source Tabs */}
        <div className="flex gap-2 border-b border-slate-100 bg-slate-50/70 px-6 py-2.5 dark:border-white/[0.06] dark:bg-[#18191d]">
          <button
            type="button"
            onClick={() => setMode("url")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              mode === "url"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200 dark:bg-[#2f323c] dark:text-[#f5f6f8] dark:ring-0 dark:shadow-none"
                : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
            }`}
          >
            <Globe className="h-3.5 w-3.5 text-indigo-600 dark:text-[#b4bac6]" />
            Live URL (localhost / web)
          </button>
          <button
            type="button"
            onClick={() => setMode("html")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              mode === "html"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200 dark:bg-[#2f323c] dark:text-[#f5f6f8] dark:ring-0 dark:shadow-none"
                : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
            }`}
          >
            <Code2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            HTML / CSS Prototype
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {mode === "url" ? (
            <div>
              <label className="block text-xs font-semibold text-slate-700">Website URL</label>
              <input
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://localhost:3000"
                className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                Works great with local dev servers (Vite, Next.js, Astro). Some external sites block iframe embedding via X-Frame-Options.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700">HTML Markup</label>
                <textarea
                  rows={7}
                  value={html}
                  onChange={(e) => setHtml(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-900 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-slate-100 focus:border-indigo-400 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700">
                  Optional CSS <span className="font-normal text-slate-400">(injected into head)</span>
                </label>
                <textarea
                  rows={2}
                  value={css}
                  onChange={(e) => setCss(e.target.value)}
                  placeholder="body { background: #0b1020; }"
                  className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 font-mono text-xs text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* Viewport Preset & Custom Dimensions */}
          <div>
            <label className="block text-xs font-semibold text-slate-700">
              Viewport Preset &amp; Scaling
            </label>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {PRESET_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = preset === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectPreset(opt.id)}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left transition-all cursor-pointer ${
                      active
                        ? "border-indigo-500 bg-indigo-50/70 text-indigo-900 ring-2 ring-indigo-100 dark:border-transparent dark:bg-[#323540] dark:text-[#f5f6f8] dark:ring-0"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-transparent dark:bg-[#23252b] dark:text-[#b4bac6] dark:hover:bg-[#2b2e36]"
                    }`}
                  >
                    <Icon className={`h-4 w-4 shrink-0 ${active ? "text-indigo-600 dark:text-[#f5f6f8]" : "text-slate-400"}`} />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">{opt.label}</div>
                      {opt.dim && <div className="text-[10px] text-slate-400">{opt.dim}</div>}
                    </div>
                  </button>
                );
              })}
            </div>

            {preset === "custom" && (
              <div className="mt-2.5 flex items-center gap-2">
                <div className="flex-1">
                  <label className="text-[11px] font-medium text-slate-500">Viewport Width (px)</label>
                  <input
                    type="number"
                    min={240}
                    max={3840}
                    value={customW}
                    onChange={(e) => setCustomW(Number(e.target.value) || 1280)}
                    className="mt-0.5 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800"
                  />
                </div>
                <span className="mt-4 text-xs text-slate-400">×</span>
                <div className="flex-1">
                  <label className="text-[11px] font-medium text-slate-500">Viewport Height (px)</label>
                  <input
                    type="number"
                    min={200}
                    max={3840}
                    value={customH}
                    onChange={(e) => setCustomH(Number(e.target.value) || 800)}
                    className="mt-0.5 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800"
                  />
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-semibold text-slate-700">Title (optional)</label>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={mode === "url" ? "e.g. Local App Hero" : "e.g. Landing Concept v1"}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700">
                Context for Agent (optional)
              </label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="e.g. Match typography from ref image"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          {localError && (
            <p className="rounded-xl bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              {localError}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50/70 px-6 py-3.5 dark:border-white/[0.06] dark:bg-[#18191d]">
          <button
            type="button"
            onClick={() => setWebPreviewModalOpen(false)}
            className="rounded-xl px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-200/70 cursor-pointer dark:text-[#a1a6b2] dark:hover:bg-[#282b33] dark:hover:text-[#eceef2]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#424754] dark:shadow-none"
          >
            {submitting ? "Adding…" : "Add to Canvas"}
          </button>
        </div>
      </form>
    </div>
  );
}
