import { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Crosshair,
  ExternalLink,
  Eye,
  Film,
  FolderOpen,
  FolderPlus,
  Globe,
  Image as ImageIcon,
  Link2,
  Lock,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  MousePointerClick,
  PanelRightClose,
  RefreshCw,
  Repeat,
  SlidersHorizontal,
  Snowflake,
  StickyNote,
  Trash2,
  Ungroup,
  Unlock,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import {
  VIEWPORT_PRESET_SIZES,
  type GroupColor,
  type ViewportPreset,
  type WebPreviewRenderMode,
} from "../../shared/types";
import { formatMediaTime } from "../canvas/media";
import { useCanvasStore, type RightPanelTab } from "../store/useCanvasStore";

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

const GROUP_COLORS: { color: GroupColor; dot: string }[] = [
  { color: "indigo", dot: "bg-indigo-500" },
  { color: "violet", dot: "bg-violet-500" },
  { color: "emerald", dot: "bg-emerald-500" },
  { color: "amber", dot: "bg-amber-400" },
  { color: "rose", dot: "bg-rose-500" },
  { color: "slate", dot: "bg-slate-500" },
];

const RENDER_MODE_LIST: { id: WebPreviewRenderMode; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "live", label: "Live" },
  { id: "baked", label: "Frozen" },
];

export function InspectorDrawer({ containerRef }: InspectorDrawerProps) {
  const {
    document,
    inspectorOpen,
    activePanelTab,
    selectedNodeId,
    selectedNodeIds,
    selectedGroupId,
    activeThreadId,
    focusSpotlightDim,
    autoFollowFocus,
    setTool,
    toggleInspector,
    setActivePanelTab,
    openPanelTab,
    setContextEditorTarget,
    focusThread,
    panToNode,
    panToGroup,
    updateNodeLocal,
    persistNodePatch,
    updateGroupLocal,
    persistGroupPatch,
    toggleGroupCollapse,
    deleteGroup,
    createGroupFromSelection,
    deleteSelectedNodes,
    toggleFocusItems,
    focusCurrentSelection,
    updateFocusNote,
    clearFocus,
    toggleFocusSpotlightDim,
    toggleAutoFollowFocus,
  } = useCanvasStore();

  const [filter, setFilter] = useState<"open" | "all" | "resolved">("open");

  const selectedNode = document?.nodes.find((n) => n.id === selectedNodeId) ?? null;
  const selectedGroup = document?.groups.find((g) => g.id === selectedGroupId) ?? null;
  const groupMembers = selectedGroup
    ? (document?.nodes ?? []).filter((n) => n.groupId === selectedGroup.id)
    : [];

  const focus = document?.focus;
  const focusedGroups = (focus?.groupIds ?? [])
    .map((id) => document?.groups.find((g) => g.id === id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g));
  const focusedNodes = (focus?.nodeIds ?? [])
    .map((id) => document?.nodes.find((n) => n.id === id))
    .filter((n): n is NonNullable<typeof n> => Boolean(n));
  const focusedCount = focusedGroups.length + focusedNodes.length;

  const [titleDraft, setTitleDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const [groupTitleDraft, setGroupTitleDraft] = useState("");
  const [groupDescDraft, setGroupDescDraft] = useState("");
  const [focusNoteDraft, setFocusNoteDraft] = useState("");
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

  useEffect(() => {
    setGroupTitleDraft(selectedGroup?.title ?? "");
    setGroupDescDraft(selectedGroup?.description ?? "");
  }, [selectedGroup]);

  useEffect(() => {
    setFocusNoteDraft(focus?.note ?? "");
  }, [focus?.note]);

  const isSelectedNodeFocused = Boolean(
    selectedNode &&
      (document?.focus?.nodeIds.includes(selectedNode.id) ||
        (selectedNode.groupId && document?.focus?.groupIds.includes(selectedNode.groupId))),
  );

  const isSelectedGroupFocused = Boolean(
    selectedGroup && document?.focus?.groupIds.includes(selectedGroup.id),
  );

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

  const commitGroupMeta = () => {
    if (!selectedGroup) return;
    const patch: Record<string, unknown> = {};
    const trimmed = groupTitleDraft.trim();
    if (trimmed && trimmed !== selectedGroup.title) patch.title = trimmed;
    if (groupDescDraft !== selectedGroup.description) patch.description = groupDescDraft;
    if (Object.keys(patch).length > 0) {
      updateGroupLocal(selectedGroup.id, patch);
      void persistGroupPatch(selectedGroup.id, patch);
    }
  };

  const commitFocusNote = () => {
    if (focusNoteDraft !== (focus?.note ?? "")) {
      void updateFocusNote(focusNoteDraft);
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

  const panelTabs: {
    id: RightPanelTab;
    label: string;
    icon: typeof SlidersHorizontal;
    badge?: number;
    badgeTone?: "indigo" | "amber";
  }[] = [
    { id: "inspector", label: "Inspector", icon: SlidersHorizontal },
    {
      id: "comments",
      label: "Comments",
      icon: MessageSquare,
      badge: openThreadCount > 0 ? openThreadCount : undefined,
      badgeTone: "indigo",
    },
    {
      id: "focus",
      label: "Focus",
      icon: Crosshair,
      badge: focusedCount > 0 ? focusedCount : undefined,
      badgeTone: "amber",
    },
  ];

  const hasSelection = Boolean(selectedNode || selectedGroup || selectedNodeIds.length > 0);

  return (
    <>
      {/* Collapsed Right-Edge Icon Rail: 1-click access to Inspector, Comments, or Focus */}
      {!inspectorOpen && (
        <div
          data-testid="collapsed-panel-rail"
          className="fixed right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-l-2xl border border-r-0 border-slate-200/90 bg-white/95 p-1.5 shadow-lg shadow-slate-900/8 backdrop-blur-md"
        >
          {panelTabs.map((tab) => {
            const Icon = tab.icon;
            const isAmber = tab.badgeTone === "amber" && Boolean(tab.badge);
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openPanelTab(tab.id)}
                title={`Open ${tab.label} panel`}
                data-rail-tab={tab.id}
                className={`relative flex h-9 w-9 items-center justify-center rounded-xl transition-colors cursor-pointer ${
                  isAmber
                    ? "bg-amber-50 text-amber-700 hover:bg-amber-100"
                    : "text-slate-500 hover:bg-indigo-50 hover:text-indigo-600"
                }`}
              >
                <Icon className="h-4 w-4" />
                {tab.badge !== undefined && (
                  <span
                    className={`absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold text-white shadow-xs ${
                      tab.badgeTone === "amber" ? "bg-amber-500" : "bg-indigo-600"
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Unified 3-Tab Collapsible Right Side Panel */}
      <aside
        aria-hidden={!inspectorOpen}
        data-testid="right-side-panel"
        data-active-tab={activePanelTab}
        className={`fixed bottom-4 right-4 top-16 z-20 flex w-[340px] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-xl shadow-slate-900/6 backdrop-blur-md transition-all duration-200 ease-out ${
          inspectorOpen
            ? "translate-x-0 opacity-100 pointer-events-auto"
            : "translate-x-[calc(100%+24px)] opacity-0 pointer-events-none"
        }`}
      >
        {/* Top Segmented Tab Bar + Collapse Button */}
        <div className="flex items-center justify-between gap-1.5 border-b border-slate-100 bg-slate-50/70 px-2.5 py-2">
          <div className="grid flex-1 grid-cols-3 gap-0.5 rounded-xl bg-slate-200/60 p-0.5">
            {panelTabs.map((tab) => {
              const Icon = tab.icon;
              const active = activePanelTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-panel-tab={tab.id}
                  onClick={() => setActivePanelTab(tab.id)}
                  className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold transition-all cursor-pointer ${
                    active
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 shrink-0 ${
                      active
                        ? tab.id === "focus"
                          ? "text-amber-600"
                          : "text-indigo-600"
                        : ""
                    }`}
                  />
                  <span className="truncate">{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[9px] font-bold text-white ${
                        tab.badgeTone === "amber" ? "bg-amber-500" : "bg-indigo-600"
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={toggleInspector}
            title="Collapse side panel"
            className="shrink-0 rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-800 transition-colors cursor-pointer"
          >
            <PanelRightClose className="h-4 w-4" />
          </button>
        </div>

        {/* TAB 1: INSPECTOR (Full Panel Height) */}
        {activePanelTab === "inspector" && (
          <div className="flex-1 overflow-y-auto p-4">
            {/* Multi-Selection Inspector */}
            {!selectedNode && !selectedGroup && selectedNodeIds.length > 1 && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    {selectedNodeIds.length} Items Selected
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void createGroupFromSelection()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700 cursor-pointer"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>Group (⌘G)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void focusCurrentSelection(false)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-600 cursor-pointer"
                  >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>Focus (F)</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void deleteSelectedNodes()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50/70 px-3 py-2 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete Selected</span>
                </button>
              </div>
            )}

            {/* Selected Group Inspector */}
            {selectedGroup && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                    <FolderOpen className="h-3.5 w-3.5 text-violet-600" />
                    <span>Selected Group</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        void toggleFocusItems({ groupIds: [selectedGroup.id], mode: "toggle" })
                      }
                      className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                        isSelectedGroupFocused
                          ? "bg-amber-500 text-white"
                          : "bg-amber-50 text-amber-800 hover:bg-amber-100"
                      }`}
                    >
                      <Crosshair className="h-3 w-3" />
                      <span>{isSelectedGroupFocused ? "Focused" : "Focus"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleGroupCollapse(selectedGroup.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200/80 cursor-pointer"
                    >
                      {selectedGroup.collapsed ? (
                        <>
                          <ChevronDown className="h-3 w-3" />
                          <span>Expand</span>
                        </>
                      ) : (
                        <>
                          <ChevronUp className="h-3 w-3" />
                          <span>Collapse</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <input
                  value={groupTitleDraft}
                  onChange={(e) => setGroupTitleDraft(e.target.value)}
                  onBlur={commitGroupMeta}
                  onKeyDown={(e) => e.key === "Enter" && commitGroupMeta()}
                  placeholder="Group title"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
                />

                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-500">Color</span>
                  <div className="flex items-center gap-1.5">
                    {GROUP_COLORS.map((swatch) => (
                      <button
                        key={swatch.color}
                        type="button"
                        onClick={() => {
                          updateGroupLocal(selectedGroup.id, { color: swatch.color });
                          void persistGroupPatch(selectedGroup.id, { color: swatch.color });
                        }}
                        className={`h-3.5 w-3.5 rounded-full ${swatch.dot} cursor-pointer ${
                          selectedGroup.color === swatch.color ? "ring-2 ring-slate-700 ring-offset-1" : ""
                        }`}
                      />
                    ))}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] font-medium text-slate-500">Shared Group Context</label>
                    <button
                      type="button"
                      onClick={() => setContextEditorTarget({ kind: "group", id: selectedGroup.id })}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50 cursor-pointer"
                    >
                      <Maximize2 className="h-2.5 w-2.5" />
                      <span>Expand</span>
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={groupDescDraft}
                    onChange={(e) => setGroupDescDraft(e.target.value)}
                    onBlur={commitGroupMeta}
                    placeholder="Shared context so the agent interprets every element in this box together…"
                    className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="font-medium text-slate-500">
                      Members ({groupMembers.length})
                    </span>
                    {groupMembers.length > 0 && !selectedGroup.collapsed && (
                      <button
                        type="button"
                        onClick={() => void persistGroupPatch(selectedGroup.id, { fitToMembers: true })}
                        className="text-[10px] font-semibold text-indigo-600 hover:underline cursor-pointer"
                      >
                        Fit Bounds
                      </button>
                    )}
                  </div>
                  {groupMembers.length === 0 ? (
                    <p className="rounded-xl bg-slate-50 px-3 py-2.5 text-[11px] text-slate-400">
                      Drag items into this group box to attach them.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {groupMembers.map((member) => (
                        <div
                          key={member.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 text-xs"
                        >
                          <span className="truncate font-medium text-slate-700">{member.title}</span>
                          <button
                            type="button"
                            onClick={() => void persistNodePatch(member.id, { groupId: null })}
                            title="Remove from group"
                            className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700 cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void deleteGroup(selectedGroup.id, false)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 transition-colors cursor-pointer"
                >
                  <Ungroup className="h-3.5 w-3.5" />
                  <span>Ungroup Items</span>
                </button>
              </div>
            )}

            {/* Single Selected Node Inspector */}
            {selectedNode && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                    {selectedNode.type === "image" ? (
                      <ImageIcon className="h-3.5 w-3.5 text-indigo-600" />
                    ) : selectedNode.type === "video" ? (
                      <Film className="h-3.5 w-3.5 text-rose-600" />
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
                      {selectedNode.type === "image"
                        ? "Image"
                        : selectedNode.type === "video"
                          ? "Video"
                          : selectedNode.type === "web-preview"
                            ? "Web Preview"
                            : "Note"}
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        void toggleFocusItems({ nodeIds: [selectedNode.id], mode: "toggle" })
                      }
                      title="Highlight this item for Agent Focus (F)"
                      className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                        isSelectedNodeFocused
                          ? "bg-amber-500 text-white"
                          : "bg-amber-50 text-amber-800 hover:bg-amber-100"
                      }`}
                    >
                      <Crosshair className="h-3 w-3" />
                      <span>{isSelectedNodeFocused ? "Focused" : "Focus"}</span>
                    </button>

                    {(selectedNode.type === "image" ||
                      selectedNode.type === "video" ||
                      selectedNode.type === "web-preview") && (
                      <a
                        href={`/api/nodes/${selectedNode.id}/annotated`}
                        target="_blank"
                        rel="noreferrer"
                        title="Preview the pin-annotated frame that the agent receives"
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 transition-colors"
                      >
                        <span>Agent View</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                <input
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitSelectedMeta}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitSelectedMeta();
                  }}
                  placeholder="Item title"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
                />

                {/* Group Membership Selector */}
                {(document?.groups.length ?? 0) > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-[11px] font-medium text-slate-500">Group</label>
                    <select
                      value={selectedNode.groupId ?? ""}
                      onChange={(e) => {
                        const nextGroupId = e.target.value || null;
                        updateNodeLocal(selectedNode.id, { groupId: nextGroupId });
                        void persistNodePatch(selectedNode.id, { groupId: nextGroupId });
                      }}
                      className="max-w-48 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 focus:border-indigo-400 focus:outline-none"
                    >
                      <option value="">Ungrouped</option>
                      {(document?.groups ?? []).map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.title}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Video Metadata & Playback Preferences */}
                {selectedNode.type === "video" && (
                  <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold uppercase tracking-wider text-slate-500">
                        Video Info
                      </span>
                      <a
                        href={selectedNode.assetUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-600 hover:underline"
                      >
                        <span>Open file</span>
                        <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                      <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80">
                        <div className="text-[10px] text-slate-400">Resolution</div>
                        <div className="font-semibold text-slate-700">
                          {selectedNode.naturalWidth}×{selectedNode.naturalHeight}
                        </div>
                      </div>
                      <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80">
                        <div className="text-[10px] text-slate-400">Duration</div>
                        <div className="font-semibold text-slate-700">
                          {selectedNode.duration > 0
                            ? formatMediaTime(selectedNode.duration)
                            : "—"}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const nextMuted = !(selectedNode.muted ?? true);
                          updateNodeLocal(selectedNode.id, { muted: nextMuted });
                          void persistNodePatch(selectedNode.id, { muted: nextMuted });
                        }}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                          (selectedNode.muted ?? true)
                            ? "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100"
                            : "bg-indigo-600 text-white shadow-2xs"
                        }`}
                      >
                        {(selectedNode.muted ?? true) ? (
                          <>
                            <VolumeX className="h-3.5 w-3.5" />
                            <span>Muted</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="h-3.5 w-3.5" />
                            <span>Sound On</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          const nextLoop = !(selectedNode.loop ?? true);
                          updateNodeLocal(selectedNode.id, { loop: nextLoop });
                          void persistNodePatch(selectedNode.id, { loop: nextLoop });
                        }}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                          (selectedNode.loop ?? true)
                            ? "bg-indigo-600 text-white shadow-2xs"
                            : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100"
                        }`}
                      >
                        <Repeat className="h-3 w-3" />
                        <span>{(selectedNode.loop ?? true) ? "Loop On" : "Loop Off"}</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Web Preview Viewport, Aspect Lock, Dynamic Scaling & Render Mode */}
                {selectedNode.type === "web-preview" && (
                  <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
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
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800"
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
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800"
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
                          rows={4}
                          value={htmlDraft}
                          onChange={(e) => setHtmlDraft(e.target.value)}
                          onBlur={commitPreviewSource}
                          className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-slate-900 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-100 focus:outline-none"
                        />
                      </div>
                    )}

                    {/* Per-Node Render Optimization Mode (Auto / Live / Frozen) */}
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          Performance
                        </span>
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-400">
                          {(selectedNode.renderMode ?? "auto") === "baked" ? (
                            <>
                              <Snowflake className="h-2.5 w-2.5 text-sky-500" />
                              <span>Static PNG</span>
                            </>
                          ) : (
                            <>
                              <Zap className="h-2.5 w-2.5 text-emerald-500" />
                              <span>Dynamic</span>
                            </>
                          )}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1">
                        {RENDER_MODE_LIST.map((mode) => {
                          const active = (selectedNode.renderMode ?? "auto") === mode.id;
                          return (
                            <button
                              key={mode.id}
                              type="button"
                              onClick={() => {
                                updateNodeLocal(selectedNode.id, { renderMode: mode.id });
                                void persistNodePatch(selectedNode.id, { renderMode: mode.id });
                              }}
                              className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                                active
                                  ? "bg-slate-900 text-white shadow-2xs"
                                  : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100"
                              }`}
                            >
                              {mode.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] font-medium text-slate-500">Context</label>
                    <button
                      type="button"
                      onClick={() => setContextEditorTarget({ kind: "node", id: selectedNode.id })}
                      title="Open spacious Context editor"
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50 cursor-pointer"
                    >
                      <Maximize2 className="h-2.5 w-2.5" />
                      <span>Expand</span>
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    onBlur={commitSelectedMeta}
                    placeholder="Describe what the agent should take from this item…"
                    className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => setTool("comment")}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 transition-colors cursor-pointer"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  <span>Drop Pin Comment on Item</span>
                </button>
              </div>
            )}

            {/* Empty State when Nothing is Selected */}
            {!selectedNode && !selectedGroup && selectedNodeIds.length <= 1 && (
              <div className="flex h-full flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 p-6 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
                  <MousePointerClick className="h-5 w-5" />
                </div>
                <p className="mt-3 text-xs font-semibold text-slate-700">No item selected</p>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                  Click any image, video, note, website preview, or group on the canvas to edit its properties, playback, and shared context.
                </p>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: COMMENTS (Full Panel Height) */}
        {activePanelTab === "comments" && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
              <span className="text-xs font-semibold text-slate-700">
                Comment Threads
              </span>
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
                    Press{" "}
                    <kbd className="rounded bg-slate-100 px-1 py-0.5 font-semibold text-slate-600">
                      C
                    </kbd>{" "}
                    and click any spot on an image, video, or website preview to explain your design intent.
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
                            <span className="inline-flex items-center rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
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
                            {thread.anchor.timestamp !== undefined
                              ? ` · @ ${formatMediaTime(thread.anchor.timestamp)}`
                              : ""}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 3: CURRENT FOCUS (Moved from floating top bar into collapsible right panel) */}
        {activePanelTab === "focus" && (
          <div data-testid="focus-panel-content" className="flex flex-1 flex-col overflow-y-auto p-4 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900">Agent Focus</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                  Highlight specific cards or groups so the AI agent knows what &ldquo;this&rdquo; or &ldquo;these&rdquo; refers to.
                </p>
              </div>
              {focusedCount > 0 && (
                <button
                  type="button"
                  onClick={() => void clearFocus()}
                  className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 transition-colors cursor-pointer"
                >
                  Clear all
                </button>
              )}
            </div>

            {/* Quick Action to Focus Current Selection */}
            {hasSelection && (
              <button
                type="button"
                onClick={() => void focusCurrentSelection(false)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-semibold text-white shadow-xs hover:bg-amber-600 transition-colors cursor-pointer"
              >
                <Crosshair className="h-3.5 w-3.5" />
                <span>Focus Current Selection (F)</span>
              </button>
            )}

            {/* Focused Targets List */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px]">
                <span className="font-semibold uppercase tracking-wider text-slate-400">
                  Highlighted Targets ({focusedCount})
                </span>
              </div>

              {focusedCount === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-200 p-5 text-center">
                  <Crosshair className="mx-auto h-5 w-5 text-slate-300" />
                  <p className="mt-2 text-xs font-medium text-slate-600">Nothing focused yet</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Select any item(s) or group and press{" "}
                    <kbd className="rounded bg-slate-100 px-1 py-0.5 font-semibold text-slate-600">
                      F
                    </kbd>{" "}
                    or click its crosshair icon to spotlight it for the agent.
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {focusedGroups.map((group) => (
                    <div
                      key={group.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const el = containerRef.current;
                          panToGroup(group.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                        title="Jump to focused group"
                      >
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-slate-800 hover:text-amber-800">
                            {group.title}
                          </div>
                          <div className="text-[10px] text-amber-700/80">Group</div>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void toggleFocusItems({ groupIds: [group.id], mode: "remove" })
                        }
                        title="Remove from focus"
                        className="rounded-lg p-1 text-slate-400 hover:bg-amber-200/60 hover:text-amber-900 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}

                  {focusedNodes.map((node) => (
                    <div
                      key={node.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const el = containerRef.current;
                          panToNode(node.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                        title="Jump to focused item"
                      >
                        {node.type === "image" ? (
                          <ImageIcon className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
                        ) : node.type === "video" ? (
                          <Film className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                        ) : node.type === "web-preview" ? (
                          <Globe className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                        ) : (
                          <StickyNote className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-slate-800 hover:text-amber-800">
                            {node.title}
                          </div>
                          <div className="text-[10px] capitalize text-slate-500">
                            {node.type.replace("-", " ")}
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void toggleFocusItems({ nodeIds: [node.id], mode: "remove" })
                        }
                        title="Remove from focus"
                        className="rounded-lg p-1 text-slate-400 hover:bg-amber-200/60 hover:text-amber-900 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Focus Cue Note */}
            {focusedCount > 0 && (
              <div>
                <label className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Focus Cue for Agent
                </label>
                <textarea
                  rows={3}
                  value={focusNoteDraft}
                  onChange={(e) => setFocusNoteDraft(e.target.value)}
                  onBlur={commitFocusNote}
                  placeholder="Optional instruction — e.g. 'Match the spacing and palette of these two screens'"
                  className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-amber-400 focus:bg-white focus:outline-none"
                />
              </div>
            )}

            {/* Spotlight & Auto-Follow Controls */}
            <div className="space-y-2 border-t border-slate-100 pt-3">
              <button
                type="button"
                onClick={toggleFocusSpotlightDim}
                disabled={focusedCount === 0}
                className={`flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  focusSpotlightDim && focusedCount > 0
                    ? "border-amber-400 bg-amber-50 text-amber-900"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                <div className="flex items-center gap-2">
                  <Eye className="h-4 w-4 text-amber-600" />
                  <div>
                    <div className="text-xs font-semibold">Spotlight Dim</div>
                    <div className="text-[10px] text-slate-500">
                      Softly dim unfocused cards on the canvas
                    </div>
                  </div>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    focusSpotlightDim && focusedCount > 0
                      ? "bg-amber-500 text-white"
                      : "bg-slate-100 text-slate-500"
                  }`}
                >
                  {focusSpotlightDim && focusedCount > 0 ? "ON" : "OFF"}
                </span>
              </button>

              <button
                type="button"
                onClick={toggleAutoFollowFocus}
                className={`flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  autoFollowFocus
                    ? "border-slate-900 bg-slate-900 text-white"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                <div className="flex items-center gap-2">
                  <Link2 className="h-4 w-4" />
                  <div>
                    <div className="text-xs font-semibold">Auto-Follow Selection</div>
                    <div
                      className={`text-[10px] ${
                        autoFollowFocus ? "text-slate-300" : "text-slate-500"
                      }`}
                    >
                      Sync clicks &amp; marquee selections to Focus
                    </div>
                  </div>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    autoFollowFocus ? "bg-white text-slate-900" : "bg-slate-100 text-slate-500"
                  }`}
                >
                  {autoFollowFocus ? "ON" : "OFF"}
                </span>
              </button>
            </div>
          </div>
        )}
      </aside>
    </>
  );
}
