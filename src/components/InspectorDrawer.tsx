import { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronLeft,
  Code2,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Lock,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  PanelRightClose,
  RefreshCw,
  Sparkles,
  StickyNote,
  Unlock,
} from "lucide-react";
import { VIEWPORT_PRESET_SIZES, type ViewportPreset } from "../../shared/types";
import { useCanvasStore } from "../store/useCanvasStore";

interface InspectorDrawerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

const PRESET_LIST: { id: ViewportPreset; label: string }[] = [
  { id: "desktop", label: "Desktop" },
  { id: "laptop", label: "Laptop" },
  { id: "tablet", label: "Tablet" },
  { id: "mobile", label: "Mobile" },
  { id: "responsive", label: "1:1 Resp" },
  { id: "custom", label: "Custom" },
];

export function InspectorDrawer({ containerRef }: InspectorDrawerProps) {
  const {
    document,
    inspectorOpen,
    selectedNodeId,
    activeThreadId,
    setTool,
    toggleInspector,
    setContextEditorNodeId,
    focusThread,
    updateNodeLocal,
    persistNodePatch,
  } = useCanvasStore();

  const [filter, setFilter] = useState<"open" | "all" | "resolved">("open");

  const selectedNode = document?.nodes.find((n) => n.id === selectedNodeId) ?? null;
  const [titleDraft, setTitleDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [htmlDraft, setHtmlDraft] = useState("");
  const [vpWDraft, setVpWDraft] = useState(1440);
  const [vpHDraft, setVpHDraft] = useState(900);

  useEffect(() => {
    setTitleDraft(selectedNode?.title ?? "");
    setDescDraft(selectedNode?.description ?? "");
    if (selectedNode?.type === "web-preview") {
      setUrlDraft(selectedNode.source.kind === "url" ? selectedNode.source.url : "");
      setHtmlDraft(selectedNode.source.kind === "html" ? selectedNode.source.html : "");
      setVpWDraft(selectedNode.viewportWidth);
      setVpHDraft(selectedNode.viewportHeight);
    }
  }, [selectedNode]);

  const threads = (document?.threads ?? [])
    .filter((t) => (filter === "all" ? true : t.status === filter))
    .sort((a, b) => a.pinNumber - b.pinNumber);

  const openThreadCount = (document?.threads ?? []).filter((t) => t.status === "open").length;
  const nodeTitleById = new Map((document?.nodes ?? []).map((n) => [n.id, n.title]));

  const commitSelectedMeta = () => {
    if (!selectedNode) return;
    const patch: Record<string, unknown> = {};
    const trimmedTitle = titleDraft.trim();
    if (trimmedTitle && trimmedTitle !== selectedNode.title) {
      patch.title = trimmedTitle;
    }
    if (descDraft !== selectedNode.description) {
      patch.description = descDraft;
    }
    if (Object.keys(patch).length > 0) {
      updateNodeLocal(selectedNode.id, patch);
      void persistNodePatch(selectedNode.id, patch);
    }
  };

  const applyPreset = (preset: ViewportPreset) => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    if (preset === "responsive") {
      const patch = {
        viewportPreset: "responsive" as const,
        viewportWidth: Math.round(selectedNode.width),
        viewportHeight: Math.round(selectedNode.height),
      };
      updateNodeLocal(selectedNode.id, patch);
      void persistNodePatch(selectedNode.id, patch);
      return;
    }
    if (preset === "custom") {
      const patch = {
        viewportPreset: "custom" as const,
        viewportWidth: vpWDraft,
        viewportHeight: vpHDraft,
      };
      updateNodeLocal(selectedNode.id, patch);
      void persistNodePatch(selectedNode.id, patch);
      return;
    }
    const size = VIEWPORT_PRESET_SIZES[preset];
    const maxCardW = preset === "mobile" ? 320 : preset === "tablet" ? 440 : 680;
    const scale = Math.min(1, maxCardW / size.width);
    const patch = {
      viewportPreset: preset,
      viewportWidth: size.width,
      viewportHeight: size.height,
      width: Math.round(size.width * scale),
      height: Math.round(size.height * scale),
    };
    updateNodeLocal(selectedNode.id, patch);
    void persistNodePatch(selectedNode.id, patch);
  };

  const commitCustomViewport = () => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    const nextW = Math.max(240, Math.min(3840, Math.round(vpWDraft || 1280)));
    const nextH = Math.max(200, Math.min(3840, Math.round(vpHDraft || 800)));
    const currentScale = selectedNode.width / Math.max(1, selectedNode.viewportWidth);
    const patch = {
      viewportPreset: "custom" as const,
      viewportWidth: nextW,
      viewportHeight: nextH,
      width: Math.max(200, Math.round(nextW * currentScale)),
      height: Math.max(150, Math.round(nextH * currentScale)),
    };
    updateNodeLocal(selectedNode.id, patch);
    void persistNodePatch(selectedNode.id, patch);
  };

  const applyDynamicScale = (scalePct: number) => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    const scale = Math.max(0.25, Math.min(1.5, scalePct / 100));
    const nextW = Math.max(200, Math.round(selectedNode.viewportWidth * scale));
    const nextH = Math.max(150, Math.round(selectedNode.viewportHeight * scale));
    const patch = { width: nextW, height: nextH };
    updateNodeLocal(selectedNode.id, patch);
    void persistNodePatch(selectedNode.id, patch);
  };

  const toggleAspectLock = () => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    const nextLocked = !Boolean(selectedNode.aspectLocked);
    updateNodeLocal(selectedNode.id, { aspectLocked: nextLocked });
    void persistNodePatch(selectedNode.id, { aspectLocked: nextLocked });
  };

  const commitPreviewSource = () => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    if (selectedNode.source.kind === "url") {
      const trimmed = urlDraft.trim();
      if (/^https?:\/\//i.test(trimmed) && trimmed !== selectedNode.source.url) {
        void persistNodePatch(selectedNode.id, {
          source: { kind: "url", url: trimmed },
          bumpRevision: true,
        });
      }
    } else if (htmlDraft !== selectedNode.source.html) {
      void persistNodePatch(selectedNode.id, {
        source: {
          kind: "html",
          html: htmlDraft,
          ...(selectedNode.source.css ? { css: selectedNode.source.css } : {}),
        },
        bumpRevision: true,
      });
    }
  };

  const currentScalePct =
    selectedNode?.type === "web-preview"
      ? selectedNode.viewportPreset === "responsive"
        ? 100
        : Math.round((selectedNode.width / Math.max(1, selectedNode.viewportWidth)) * 100)
      : 100;

  return (
    <>
      {/* Floating Right-Edge Expand Tab when Panel is Collapsed */}
      {!inspectorOpen && (
        <button
          type="button"
          onClick={toggleInspector}
          title="Expand Inspector & Comments Panel"
          className="fixed right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1.5 rounded-l-2xl border border-r-0 border-slate-200/90 bg-white/95 px-2 py-3 text-slate-600 shadow-lg shadow-slate-900/8 backdrop-blur-md hover:bg-indigo-50 hover:text-indigo-600 transition-colors cursor-pointer"
        >
          <ChevronLeft className="h-4 w-4" />
          {openThreadCount > 0 && (
            <span className="rounded-full bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
              {openThreadCount}
            </span>
          )}
        </button>
      )}

      {/* Collapsible Side Panel with Smooth Slide Transition */}
      <aside
        aria-hidden={!inspectorOpen}
        className={`fixed bottom-4 right-4 top-16 z-20 flex w-80 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-xl shadow-slate-900/6 backdrop-blur-md transition-all duration-200 ease-out ${
          inspectorOpen
            ? "translate-x-0 opacity-100 pointer-events-auto"
            : "translate-x-[calc(100%+24px)] opacity-0 pointer-events-none"
        }`}
      >
        {/* Panel Header with Explicit Collapse Button */}
        <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/60 px-4 py-2.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Inspector &amp; Comments
          </span>
          <button
            type="button"
            onClick={toggleInspector}
            title="Collapse side panel"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 transition-colors cursor-pointer"
          >
            <span>Collapse</span>
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Selected Item Context Editor */}
        {selectedNode && (
          <div className="max-h-[55%] overflow-y-auto border-b border-slate-100 p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                {selectedNode.type === "image" ? (
                  <ImageIcon className="h-3.5 w-3.5 text-indigo-600" />
                ) : selectedNode.type === "web-preview" ? (
                  selectedNode.source.kind === "url" ? (
                    <Globe className="h-3.5 w-3.5 text-indigo-600" />
                  ) : (
                    <Code2 className="h-3.5 w-3.5 text-emerald-600" />
                  )
                ) : (
                  <StickyNote className="h-3.5 w-3.5 text-amber-500" />
                )}
                <span>
                  Selected{" "}
                  {selectedNode.type === "image"
                    ? "Image"
                    : selectedNode.type === "web-preview"
                      ? "Web Preview"
                      : "Note"}
                </span>
              </div>

              {(selectedNode.type === "image" || selectedNode.type === "web-preview") && (
                <a
                  href={`/api/nodes/${selectedNode.id}/annotated`}
                  target="_blank"
                  rel="noreferrer"
                  title="Preview the pin-annotated screenshot that the agent receives"
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 transition-colors"
                >
                  <span>Agent View</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            <input
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitSelectedMeta}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitSelectedMeta();
              }}
              placeholder="Item title"
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
            />

            {/* Web Preview Viewport, Aspect Lock & Dynamic Scaling Controls */}
            {selectedNode.type === "web-preview" && (
              <div className="mt-3 space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-2.5">
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Viewport Preset
                    </span>
                    <button
                      type="button"
                      onClick={toggleAspectLock}
                      title={
                        selectedNode.aspectLocked
                          ? "Aspect ratio locked (scales proportionally) — click to unlock free reflow"
                          : "Aspect ratio unlocked (free reflow) — click to lock aspect ratio"
                      }
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition-colors cursor-pointer ${
                        selectedNode.aspectLocked
                          ? "bg-indigo-100 text-indigo-700"
                          : "bg-white text-slate-500 ring-1 ring-slate-200/80 hover:text-slate-800"
                      }`}
                    >
                      {selectedNode.aspectLocked ? (
                        <>
                          <Lock className="h-2.5 w-2.5" />
                          <span>Locked</span>
                        </>
                      ) : (
                        <>
                          <Unlock className="h-2.5 w-2.5" />
                          <span>Free Reflow</span>
                        </>
                      )}
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {PRESET_LIST.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => applyPreset(p.id)}
                        className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                          selectedNode.viewportPreset === p.id
                            ? "bg-indigo-600 text-white shadow-2xs"
                            : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100"
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>

                {selectedNode.viewportPreset !== "responsive" && (
                  <>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={240}
                        max={3840}
                        value={vpWDraft}
                        onChange={(e) => setVpWDraft(Number(e.target.value))}
                        onBlur={commitCustomViewport}
                        onKeyDown={(e) => e.key === "Enter" && commitCustomViewport()}
                        aria-label="Viewport width"
                        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800"
                      />
                      <span className="text-[11px] text-slate-400">×</span>
                      <input
                        type="number"
                        min={200}
                        max={3840}
                        value={vpHDraft}
                        onChange={(e) => setVpHDraft(Number(e.target.value))}
                        onBlur={commitCustomViewport}
                        onKeyDown={(e) => e.key === "Enter" && commitCustomViewport()}
                        aria-label="Viewport height"
                        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-medium text-slate-600">Dynamic Scale</span>
                        <span className="font-semibold text-indigo-600">{currentScalePct}%</span>
                      </div>
                      <input
                        type="range"
                        min={25}
                        max={150}
                        step={5}
                        value={Math.max(25, Math.min(150, currentScalePct))}
                        onChange={(e) => applyDynamicScale(Number(e.target.value))}
                        className="mt-1 w-full accent-indigo-600 cursor-pointer"
                      />
                    </div>
                  </>
                )}

                {selectedNode.source.kind === "url" ? (
                  <div>
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      Live URL
                    </label>
                    <div className="mt-1 flex gap-1">
                      <input
                        value={urlDraft}
                        onChange={(e) => setUrlDraft(e.target.value)}
                        onBlur={commitPreviewSource}
                        onKeyDown={(e) => e.key === "Enter" && commitPreviewSource()}
                        className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-800"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          void persistNodePatch(selectedNode.id, { bumpRevision: true })
                        }
                        title="Reload URL"
                        className="rounded-lg bg-white p-1.5 text-slate-500 ring-1 ring-slate-200 hover:text-indigo-600 cursor-pointer"
                      >
                        <RefreshCw className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Prototype HTML
                      </label>
                      <button
                        type="button"
                        onClick={commitPreviewSource}
                        className="text-[10px] font-semibold text-indigo-600 hover:underline cursor-pointer"
                      >
                        Apply &amp; Reload
                      </button>
                    </div>
                    <textarea
                      rows={3}
                      value={htmlDraft}
                      onChange={(e) => setHtmlDraft(e.target.value)}
                      onBlur={commitPreviewSource}
                      className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-slate-900 px-2 py-1.5 font-mono text-[10px] leading-relaxed text-slate-100 focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            <div className="mt-2.5 flex items-center justify-between">
              <label className="text-[11px] font-medium text-slate-500">Context</label>
              <button
                type="button"
                onClick={() => setContextEditorNodeId(selectedNode.id)}
                title="Open spacious Context editor"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50 cursor-pointer"
              >
                <Maximize2 className="h-2.5 w-2.5" />
                <span>Expand</span>
              </button>
            </div>
            <textarea
              rows={2}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={commitSelectedMeta}
              placeholder="Describe what the agent should take from this item…"
              className="mt-1 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
            />

            <button
              type="button"
              onClick={() => setTool("comment")}
              className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 transition-colors cursor-pointer"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>Drop Pin Comment on Item</span>
            </button>
          </div>
        )}

        {/* Comment Threads List */}
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
            <MessageSquare className="h-3.5 w-3.5 text-indigo-600" />
            <span>Comment Pins</span>
          </div>

          <div className="flex items-center gap-0.5 rounded-lg bg-slate-100 p-0.5 text-[11px] font-medium">
            {(["open", "resolved", "all"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`rounded-md px-2 py-0.5 capitalize transition-colors cursor-pointer ${
                  filter === tab
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-500 hover:text-slate-700"
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {threads.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 p-6 text-center">
              <p className="text-xs font-medium text-slate-600">
                No {filter === "all" ? "" : `${filter} `}comment pins yet
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                Press <kbd className="rounded bg-slate-100 px-1 py-0.5 font-semibold text-slate-600">C</kbd> and click any spot on an image or website preview to explain your design intent.
              </p>
            </div>
          ) : (
            threads.map((thread) => {
              const firstMsg = thread.messages[0];
              const hasAgent = thread.messages.some((m) => m.author === "agent");
              const isActive = activeThreadId === thread.id;
              const targetTitle =
                thread.anchor.kind === "node-point"
                  ? nodeTitleById.get(thread.anchor.nodeId) ?? "Item"
                  : "Canvas";

              return (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => {
                    const el = containerRef.current;
                    focusThread(thread.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                  }}
                  className={`w-full rounded-xl border p-3 text-left transition-all cursor-pointer ${
                    isActive
                      ? "border-indigo-400 bg-indigo-50/50 ring-2 ring-indigo-100"
                      : "border-slate-200/80 bg-white hover:border-slate-300 hover:bg-slate-50/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[10px] font-bold text-white ${
                          thread.status === "resolved"
                            ? "bg-slate-400"
                            : firstMsg?.author === "agent"
                              ? "bg-emerald-600"
                              : "bg-indigo-600"
                        }`}
                      >
                        #{thread.pinNumber}
                      </span>
                      <span className="truncate text-[11px] font-semibold text-slate-700">
                        {targetTitle}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {hasAgent && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                          <Sparkles className="h-2.5 w-2.5" />
                          Agent
                        </span>
                      )}
                      {thread.status === "resolved" && (
                        <CheckCircle2 className="h-3.5 w-3.5 text-slate-400" />
                      )}
                    </div>
                  </div>

                  <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-slate-600">
                    {firstMsg?.body}
                  </p>

                  <div className="mt-2 flex items-center justify-between text-[10px] text-slate-400">
                    <span>
                      {thread.messages.length}{" "}
                      {thread.messages.length === 1 ? "message" : "messages"}
                    </span>
                    {thread.anchor.kind === "node-point" && (
                      <span>
                        {Math.round(thread.anchor.nx * 100)}%, {Math.round(thread.anchor.ny * 100)}%
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}
