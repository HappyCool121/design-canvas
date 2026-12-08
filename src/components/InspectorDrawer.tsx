import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Crop,
  Crosshair,
  ExternalLink,
  Film,
  FolderOpen,
  FolderPlus,
  Globe,
  History,
  Image as ImageIcon,
  Lock,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  MousePointerClick,
  PanelRightClose,
  RefreshCw,
  Repeat,
  Rocket,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Snowflake,
  StickyNote,
  Terminal,
  Trash2,
  Ungroup,
  Unlock,
  Volume2,
  VolumeX,
  X,
  Zap,
} from "lucide-react";
import {
  ORCA_AGENT_CHOICES,
  VIEWPORT_PRESET_SIZES,
  type CommentThread,
  type GroupColor,
  type ViewportPreset,
  type WebPreviewRenderMode,
} from "../../shared/types";
import type { UpdateGroupInput, UpdateNodeInput } from "../../shared/schemas";
import {
  computeCroppedNodeFrame,
  getCroppedPixelRect,
  normalizeImageCrop,
} from "../../shared/crop";
import { FOCUS_COLOR_THEMES } from "../canvas/focusColors";
import { openExternalOrSave } from "../api/assetCache";
import { formatMediaTime } from "../canvas/media";
import { useCanvasStore, type RightPanelTab } from "../store/useCanvasStore";
import { FocusPanel } from "./FocusPanel";
import { HistoryPanel } from "./HistoryPanel";

interface InspectorDrawerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export interface InspectorPanelBodyProps {
  mode: "floating" | "sidebar";
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

interface PanelTabDef {
  id: RightPanelTab;
  label: string;
  shortLabel: string;
  icon: typeof SlidersHorizontal;
  badge?: number | string;
  badgeTone?: "indigo" | "amber" | "rose";
}

function buildPanelTabs(counts: {
  openThreadCount: number;
  totalFocusedCount: number;
  historyConflictCount: number;
}): PanelTabDef[] {
  return [
    { id: "inspector", label: "Inspector", shortLabel: "Edit", icon: SlidersHorizontal },
    {
      id: "comments",
      label: "Comments",
      shortLabel: "Pins",
      icon: MessageSquare,
      badge: counts.openThreadCount > 0 ? counts.openThreadCount : undefined,
      badgeTone: "indigo",
    },
    {
      id: "focus",
      label: "Focus",
      shortLabel: "Focus",
      icon: Crosshair,
      badge: counts.totalFocusedCount > 0 ? counts.totalFocusedCount : undefined,
      badgeTone: "amber",
    },
    {
      id: "history",
      label: "History",
      shortLabel: "History",
      icon: History,
      badge: counts.historyConflictCount > 0 ? `!${counts.historyConflictCount}` : undefined,
      badgeTone: counts.historyConflictCount > 0 ? "rose" : "indigo",
    },
  ];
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

export function InspectorPanelBody({ mode, containerRef }: InspectorPanelBodyProps) {
  const {
    document,
    runtimeMode,
    orcaContext,
    activePanelTab,
    selectedNodeId,
    selectedNodeIds,
    selectedGroupId,
    activeThreadId,
    croppingNodeId,
    historyConflicts,
    setTool,
    toggleInspector,
    setActivePanelTab,
    openEntityHistory,
    setContextEditorTarget,
    setCroppingNodeId,
    focusThread,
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
    launchOrcaAgent,
    sendToOrcaAgent,
    focusOrcaTerminal,
  } = useCanvasStore();

  const [filter, setFilter] = useState<"open" | "all" | "resolved">("open");
  const [launchAgentKind, setLaunchAgentKind] = useState<string>(orcaContext?.defaultAgent || "claude");
  const [selectedPinAgentId, setSelectedPinAgentId] = useState<string>("");
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentFeedback, setAgentFeedback] = useState<string | null>(null);
  const [sentThreadId, setSentThreadId] = useState<string | null>(null);

  useEffect(() => {
    if (orcaContext?.defaultAgent) {
      setLaunchAgentKind(orcaContext.defaultAgent);
    }
  }, [orcaContext?.defaultAgent]);

  const inOrca = runtimeMode !== "standalone";
  const runningAgents = orcaContext?.agents ?? [];
  const terminalAgents = runningAgents.filter((a) => Boolean(a.terminalId));
  const primaryAgent = terminalAgents[0] ?? null;

  const selectedNode = document?.nodes.find((n) => n.id === selectedNodeId) ?? null;
  const selectedGroup = document?.groups.find((g) => g.id === selectedGroupId) ?? null;
  const groupMembers = selectedGroup
    ? (document?.nodes ?? []).filter((n) => n.groupId === selectedGroup.id)
    : [];

  const focusSessions = document?.focusSessions ?? [];
  const activeFocusSession =
    focusSessions.find((s) => s.id === document?.activeFocusSessionId) ?? focusSessions[0] ?? null;
  const totalFocusedCount = focusSessions.reduce(
    (sum, s) => sum + s.nodeIds.length + s.groupIds.length,
    0,
  );

  const selectedNodeSessions = selectedNode
    ? focusSessions.filter(
        (s) =>
          s.nodeIds.includes(selectedNode.id) ||
          Boolean(selectedNode.groupId && s.groupIds.includes(selectedNode.groupId)),
      )
    : [];
  const selectedGroupSessions = selectedGroup
    ? focusSessions.filter((s) => s.groupIds.includes(selectedGroup.id))
    : [];

  const [titleDraft, setTitleDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const [groupTitleDraft, setGroupTitleDraft] = useState("");
  const [groupDescDraft, setGroupDescDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [htmlDraft, setHtmlDraft] = useState("");
  const [cssDraft, setCssDraft] = useState("");
  const [vpWDraft, setVpWDraft] = useState(1440);
  const [vpHDraft, setVpHDraft] = useState(900);

  type InspectorDirtyField =
    | "title"
    | "description"
    | "url"
    | "html"
    | "css"
    | "vpW"
    | "vpH"
    | "groupTitle"
    | "groupDesc";

  const selectedNodeKey = selectedNode ? `${document?.id ?? "default"}:${selectedNode.id}` : null;
  const selectedGroupKey = selectedGroup ? `${document?.id ?? "default"}:${selectedGroup.id}` : null;

  const lastNodeKeyRef = useRef<string | null>(null);
  const lastGroupKeyRef = useRef<string | null>(null);
  const dirtyFieldsRef = useRef<Set<InspectorDirtyField>>(new Set());
  const editStartVersionRef = useRef<Partial<Record<InspectorDirtyField, number>>>({});
  const fieldEditGenRef = useRef<Record<InspectorDirtyField, number>>({
    title: 0,
    description: 0,
    url: 0,
    html: 0,
    css: 0,
    vpW: 0,
    vpH: 0,
    groupTitle: 0,
    groupDesc: 0,
  });
  const inFlightGenRef = useRef<Partial<Record<InspectorDirtyField, number>>>({});
  const [fieldConflicts, setFieldConflicts] = useState<
    Partial<Record<InspectorDirtyField, string>>
  >({});

  const clearFieldConflicts = (fields: InspectorDirtyField[]) => {
    setFieldConflicts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const f of fields) {
        if (next[f] !== undefined) {
          delete next[f];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const setFieldsConflict = (fields: InspectorDirtyField[], message: string) => {
    setFieldConflicts((prev) => {
      const next = { ...prev };
      for (const f of fields) {
        next[f] = message;
      }
      return next;
    });
  };

  const markFieldDirty = (field: InspectorDirtyField) => {
    if (!dirtyFieldsRef.current.has(field) && editStartVersionRef.current[field] === undefined) {
      if (document?.currentVersion !== undefined) {
        editStartVersionRef.current[field] = document.currentVersion;
      }
    }
    dirtyFieldsRef.current.add(field);
    fieldEditGenRef.current[field] += 1;
  };

  const getExpectedVersionForFields = (
    fields: InspectorDirtyField[],
    forceLatest?: boolean,
  ): number | undefined => {
    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    if (forceLatest) return latestVersion;
    const versions = fields
      .map((f) => editStartVersionRef.current[f])
      .filter((v): v is number => typeof v === "number");
    return versions.length > 0 ? Math.min(...versions) : latestVersion;
  };

  useEffect(() => {
    if (selectedNodeKey !== lastNodeKeyRef.current) {
      lastNodeKeyRef.current = selectedNodeKey;
      const nodeFields: InspectorDirtyField[] = [
        "title",
        "description",
        "url",
        "html",
        "css",
        "vpW",
        "vpH",
      ];
      for (const f of nodeFields) {
        dirtyFieldsRef.current.delete(f);
        delete editStartVersionRef.current[f];
        delete inFlightGenRef.current[f];
      }
      clearFieldConflicts(nodeFields);
      setTitleDraft(selectedNode?.title ?? "");
      setDescDraft(selectedNode?.description ?? "");
      if (selectedNode?.type === "web-preview") {
        setUrlDraft(selectedNode.source.kind === "url" ? selectedNode.source.url : "");
        setHtmlDraft(selectedNode.source.kind === "html" ? selectedNode.source.html : "");
        setCssDraft(selectedNode.source.kind === "html" ? (selectedNode.source.css ?? "") : "");
        setVpWDraft(selectedNode.viewportWidth);
        setVpHDraft(selectedNode.viewportHeight);
      } else {
        setUrlDraft("");
        setHtmlDraft("");
        setCssDraft("");
      }
      return;
    }

    if (!dirtyFieldsRef.current.has("title")) {
      setTitleDraft(selectedNode?.title ?? "");
    }
    if (!dirtyFieldsRef.current.has("description")) {
      setDescDraft(selectedNode?.description ?? "");
    }
    if (selectedNode?.type === "web-preview") {
      if (!dirtyFieldsRef.current.has("url")) {
        setUrlDraft(selectedNode.source.kind === "url" ? selectedNode.source.url : "");
      }
      if (!dirtyFieldsRef.current.has("html")) {
        setHtmlDraft(selectedNode.source.kind === "html" ? selectedNode.source.html : "");
      }
      if (!dirtyFieldsRef.current.has("css")) {
        setCssDraft(selectedNode.source.kind === "html" ? (selectedNode.source.css ?? "") : "");
      }
      if (!dirtyFieldsRef.current.has("vpW")) {
        setVpWDraft(selectedNode.viewportWidth);
      }
      if (!dirtyFieldsRef.current.has("vpH")) {
        setVpHDraft(selectedNode.viewportHeight);
      }
    }
  }, [selectedNodeKey, selectedNode]);

  useEffect(() => {
    if (selectedGroupKey !== lastGroupKeyRef.current) {
      lastGroupKeyRef.current = selectedGroupKey;
      dirtyFieldsRef.current.delete("groupTitle");
      dirtyFieldsRef.current.delete("groupDesc");
      delete editStartVersionRef.current.groupTitle;
      delete editStartVersionRef.current.groupDesc;
      delete inFlightGenRef.current.groupTitle;
      delete inFlightGenRef.current.groupDesc;
      clearFieldConflicts(["groupTitle", "groupDesc"]);
      setGroupTitleDraft(selectedGroup?.title ?? "");
      setGroupDescDraft(selectedGroup?.description ?? "");
      return;
    }
    if (!dirtyFieldsRef.current.has("groupTitle")) {
      setGroupTitleDraft(selectedGroup?.title ?? "");
    }
    if (!dirtyFieldsRef.current.has("groupDesc")) {
      setGroupDescDraft(selectedGroup?.description ?? "");
    }
  }, [selectedGroupKey, selectedGroup]);

  const isSelectedNodeFocused = Boolean(
    selectedNode &&
      activeFocusSession &&
      (activeFocusSession.nodeIds.includes(selectedNode.id) ||
        (selectedNode.groupId && activeFocusSession.groupIds.includes(selectedNode.groupId))),
  );

  const isSelectedGroupFocused = Boolean(
    selectedGroup && activeFocusSession && activeFocusSession.groupIds.includes(selectedGroup.id),
  );

  const threads = (document?.threads ?? [])
    .filter((t) => (filter === "all" ? true : t.status === filter))
    .sort((a, b) => a.pinNumber - b.pinNumber);

  const openThreadCount = (document?.threads ?? []).filter((t) => t.status === "open").length;
  const nodeTitleById = new Map((document?.nodes ?? []).map((n) => [n.id, n.title]));

  const reloadInspectorField = (field: InspectorDirtyField) => {
    dirtyFieldsRef.current.delete(field);
    delete editStartVersionRef.current[field];
    clearFieldConflicts([field]);
    if (field === "title") {
      setTitleDraft(selectedNode?.title ?? "");
    } else if (field === "description") {
      setDescDraft(selectedNode?.description ?? "");
    } else if (field === "url") {
      setUrlDraft(
        selectedNode?.type === "web-preview" && selectedNode.source.kind === "url"
          ? selectedNode.source.url
          : "",
      );
    } else if (field === "html") {
      setHtmlDraft(
        selectedNode?.type === "web-preview" && selectedNode.source.kind === "html"
          ? selectedNode.source.html
          : "",
      );
    } else if (field === "css") {
      setCssDraft(
        selectedNode?.type === "web-preview" && selectedNode.source.kind === "html"
          ? (selectedNode.source.css ?? "")
          : "",
      );
    } else if (field === "vpW") {
      if (selectedNode?.type === "web-preview") setVpWDraft(selectedNode.viewportWidth);
    } else if (field === "vpH") {
      if (selectedNode?.type === "web-preview") setVpHDraft(selectedNode.viewportHeight);
    } else if (field === "groupTitle") {
      setGroupTitleDraft(selectedGroup?.title ?? "");
    } else if (field === "groupDesc") {
      setGroupDescDraft(selectedGroup?.description ?? "");
    }
  };

  const renderFieldConflict = (
    field: InspectorDirtyField,
    onSaveAnyway: () => void,
    onReloadLatest: () => void = () => reloadInspectorField(field),
  ) => {
    const message = fieldConflicts[field];
    if (!message) return null;
    return (
      <div
        role="alert"
        data-inspector-field-conflict={field}
        className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[10px] text-amber-900 dark:border-transparent dark:bg-[#272219] dark:text-[#f2d399]"
      >
        <div className="flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1 leading-snug">{message}</span>
        </div>
        <div className="mt-1.5 flex items-center justify-end gap-1.5">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onReloadLatest}
            className="rounded-md border border-amber-300/80 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100/60 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f5dba7] dark:hover:bg-[#413829]"
          >
            Reload Latest
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onSaveAnyway}
            className="rounded-md bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-700 cursor-pointer dark:bg-[#4c3f28] dark:text-[#fde68a] dark:hover:bg-[#5c4c30]"
          >
            Save Anyway
          </button>
        </div>
      </div>
    );
  };

  const commitSelectedMeta = async (
    field?: "title" | "description",
    options?: { forceLatest?: boolean },
  ) => {
    if (!selectedNode) return;
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const patch: UpdateNodeInput = {};
    const committed: Array<{ field: "title" | "description"; gen: number; value?: string }> = [];

    if (!field || field === "title") {
      const gen = fieldEditGenRef.current.title;
      const trimmedTitle = titleDraft.trim();
      if (!trimmedTitle) {
        dirtyFieldsRef.current.delete("title");
        delete editStartVersionRef.current.title;
        clearFieldConflicts(["title"]);
        setTitleDraft(selectedNode.title);
      } else if (trimmedTitle !== selectedNode.title) {
        if (options?.forceLatest || inFlightGenRef.current.title !== gen) {
          patch.title = trimmedTitle;
          committed.push({ field: "title", gen, value: trimmedTitle });
        }
      } else {
        dirtyFieldsRef.current.delete("title");
        delete editStartVersionRef.current.title;
        clearFieldConflicts(["title"]);
        setTitleDraft(trimmedTitle);
      }
    }
    if (!field || field === "description") {
      const gen = fieldEditGenRef.current.description;
      if (descDraft !== selectedNode.description) {
        if (options?.forceLatest || inFlightGenRef.current.description !== gen) {
          patch.description = descDraft;
          committed.push({ field: "description", gen });
        }
      } else {
        dirtyFieldsRef.current.delete("description");
        delete editStartVersionRef.current.description;
        clearFieldConflicts(["description"]);
      }
    }

    if (committed.length === 0) return;

    const committedFields = committed.map((item) => item.field);
    patch.expectedVersion = getExpectedVersionForFields(committedFields, options?.forceLatest);

    for (const item of committed) {
      inFlightGenRef.current[item.field] = item.gen;
    }
    let ok = false;
    try {
      ok = await persistNodePatch(targetNodeId, patch);
    } finally {
      for (const item of committed) {
        if (inFlightGenRef.current[item.field] === item.gen) {
          delete inFlightGenRef.current[item.field];
        }
      }
    }
    if (lastNodeKeyRef.current !== targetNodeKey) return;
    if (ok) {
      const latestVersion =
        useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
      clearFieldConflicts(committedFields);
      for (const item of committed) {
        if (fieldEditGenRef.current[item.field] === item.gen) {
          dirtyFieldsRef.current.delete(item.field);
          delete editStartVersionRef.current[item.field];
          if (item.field === "title" && item.value !== undefined) {
            setTitleDraft(item.value);
          }
        } else if (latestVersion !== undefined) {
          editStartVersionRef.current[item.field] = latestVersion;
        }
      }
    } else {
      for (const item of committed) {
        dirtyFieldsRef.current.add(item.field);
      }
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        committedFields,
        storeErr || "Board changed while editing — save anyway or reload latest.",
      );
    }
  };

  const commitGroupMeta = async (
    field?: "groupTitle" | "groupDesc",
    options?: { forceLatest?: boolean },
  ) => {
    if (!selectedGroup) return;
    const targetGroupId = selectedGroup.id;
    const targetGroupKey = selectedGroupKey;
    const patch: UpdateGroupInput = {};
    const committed: Array<{ field: "groupTitle" | "groupDesc"; gen: number; value?: string }> = [];

    if (!field || field === "groupTitle") {
      const gen = fieldEditGenRef.current.groupTitle;
      const trimmed = groupTitleDraft.trim();
      if (!trimmed) {
        dirtyFieldsRef.current.delete("groupTitle");
        delete editStartVersionRef.current.groupTitle;
        clearFieldConflicts(["groupTitle"]);
        setGroupTitleDraft(selectedGroup.title);
      } else if (trimmed !== selectedGroup.title) {
        if (options?.forceLatest || inFlightGenRef.current.groupTitle !== gen) {
          patch.title = trimmed;
          committed.push({ field: "groupTitle", gen, value: trimmed });
        }
      } else {
        dirtyFieldsRef.current.delete("groupTitle");
        delete editStartVersionRef.current.groupTitle;
        clearFieldConflicts(["groupTitle"]);
        setGroupTitleDraft(trimmed);
      }
    }
    if (!field || field === "groupDesc") {
      const gen = fieldEditGenRef.current.groupDesc;
      if (groupDescDraft !== selectedGroup.description) {
        if (options?.forceLatest || inFlightGenRef.current.groupDesc !== gen) {
          patch.description = groupDescDraft;
          committed.push({ field: "groupDesc", gen });
        }
      } else {
        dirtyFieldsRef.current.delete("groupDesc");
        delete editStartVersionRef.current.groupDesc;
        clearFieldConflicts(["groupDesc"]);
      }
    }

    if (committed.length === 0) return;

    const committedFields = committed.map((item) => item.field);
    patch.expectedVersion = getExpectedVersionForFields(committedFields, options?.forceLatest);

    for (const item of committed) {
      inFlightGenRef.current[item.field] = item.gen;
    }
    let ok = false;
    try {
      ok = await persistGroupPatch(targetGroupId, patch);
    } finally {
      for (const item of committed) {
        if (inFlightGenRef.current[item.field] === item.gen) {
          delete inFlightGenRef.current[item.field];
        }
      }
    }
    if (lastGroupKeyRef.current !== targetGroupKey) return;
    if (ok) {
      const latestVersion =
        useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
      clearFieldConflicts(committedFields);
      for (const item of committed) {
        if (fieldEditGenRef.current[item.field] === item.gen) {
          dirtyFieldsRef.current.delete(item.field);
          delete editStartVersionRef.current[item.field];
          if (item.field === "groupTitle" && item.value !== undefined) {
            setGroupTitleDraft(item.value);
          }
        } else if (latestVersion !== undefined) {
          editStartVersionRef.current[item.field] = latestVersion;
        }
      }
    } else {
      for (const item of committed) {
        dirtyFieldsRef.current.add(item.field);
      }
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        committedFields,
        storeErr || "Board changed while editing — save anyway or reload latest.",
      );
    }
  };

  const applyPreset = async (preset: ViewportPreset) => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const vpWGen = fieldEditGenRef.current.vpW;
    const vpHGen = fieldEditGenRef.current.vpH;
    let patch: UpdateNodeInput;
    let nextW: number;
    let nextH: number;
    if (preset === "responsive") {
      nextW = Math.round(selectedNode.width);
      nextH = Math.round(selectedNode.height);
      patch = {
        viewportPreset: "responsive",
        viewportWidth: nextW,
        viewportHeight: nextH,
      };
    } else if (preset === "custom") {
      nextW = Math.max(240, Math.min(3840, Math.round(vpWDraft || 1280)));
      nextH = Math.max(200, Math.min(3840, Math.round(vpHDraft || 800)));
      patch = {
        viewportPreset: "custom",
        viewportWidth: nextW,
        viewportHeight: nextH,
      };
    } else {
      const size = VIEWPORT_PRESET_SIZES[preset];
      const maxCardW = preset === "mobile" ? 320 : preset === "tablet" ? 440 : 680;
      const scale = Math.min(1, maxCardW / size.width);
      nextW = size.width;
      nextH = size.height;
      patch = {
        viewportPreset: preset,
        viewportWidth: size.width,
        viewportHeight: size.height,
        width: Math.round(size.width * scale),
        height: Math.round(size.height * scale),
      };
    }
    const ok = await persistNodePatch(targetNodeId, patch);
    if (ok && lastNodeKeyRef.current === targetNodeKey) {
      if (fieldEditGenRef.current.vpW === vpWGen) {
        dirtyFieldsRef.current.delete("vpW");
        delete editStartVersionRef.current.vpW;
        clearFieldConflicts(["vpW"]);
        setVpWDraft(nextW);
      }
      if (fieldEditGenRef.current.vpH === vpHGen) {
        dirtyFieldsRef.current.delete("vpH");
        delete editStartVersionRef.current.vpH;
        clearFieldConflicts(["vpH"]);
        setVpHDraft(nextH);
      }
    }
  };

  const commitCustomViewport = async (options?: { forceLatest?: boolean }) => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const vpWGen = fieldEditGenRef.current.vpW;
    const vpHGen = fieldEditGenRef.current.vpH;
    if (
      !options?.forceLatest &&
      inFlightGenRef.current.vpW === vpWGen &&
      inFlightGenRef.current.vpH === vpHGen
    ) {
      return;
    }

    const nextW = Math.max(240, Math.min(3840, Math.round(vpWDraft || 1280)));
    const nextH = Math.max(200, Math.min(3840, Math.round(vpHDraft || 800)));
    if (
      selectedNode.viewportPreset === "custom" &&
      nextW === selectedNode.viewportWidth &&
      nextH === selectedNode.viewportHeight
    ) {
      dirtyFieldsRef.current.delete("vpW");
      dirtyFieldsRef.current.delete("vpH");
      delete editStartVersionRef.current.vpW;
      delete editStartVersionRef.current.vpH;
      clearFieldConflicts(["vpW", "vpH"]);
      setVpWDraft(nextW);
      setVpHDraft(nextH);
      return;
    }

    const currentScale = selectedNode.width / Math.max(1, selectedNode.viewportWidth);
    const patch: UpdateNodeInput = {
      viewportPreset: "custom",
      viewportWidth: nextW,
      viewportHeight: nextH,
      width: Math.max(200, Math.round(nextW * currentScale)),
      height: Math.max(150, Math.round(nextH * currentScale)),
      expectedVersion: getExpectedVersionForFields(["vpW", "vpH"], options?.forceLatest),
    };

    inFlightGenRef.current.vpW = vpWGen;
    inFlightGenRef.current.vpH = vpHGen;
    let ok = false;
    try {
      ok = await persistNodePatch(targetNodeId, patch);
    } finally {
      if (inFlightGenRef.current.vpW === vpWGen) delete inFlightGenRef.current.vpW;
      if (inFlightGenRef.current.vpH === vpHGen) delete inFlightGenRef.current.vpH;
    }
    if (lastNodeKeyRef.current !== targetNodeKey) return;
    if (ok) {
      const latestVersion =
        useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
      clearFieldConflicts(["vpW", "vpH"]);
      if (fieldEditGenRef.current.vpW === vpWGen) {
        dirtyFieldsRef.current.delete("vpW");
        delete editStartVersionRef.current.vpW;
        setVpWDraft(nextW);
      } else if (latestVersion !== undefined) {
        editStartVersionRef.current.vpW = latestVersion;
      }
      if (fieldEditGenRef.current.vpH === vpHGen) {
        dirtyFieldsRef.current.delete("vpH");
        delete editStartVersionRef.current.vpH;
        setVpHDraft(nextH);
      } else if (latestVersion !== undefined) {
        editStartVersionRef.current.vpH = latestVersion;
      }
    } else {
      dirtyFieldsRef.current.add("vpW");
      dirtyFieldsRef.current.add("vpH");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        ["vpW", "vpH"],
        storeErr || "Board changed while editing viewport — save anyway or reload latest.",
      );
    }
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

  const commitHtmlSource = async (options?: { forceLatest?: boolean }) => {
    if (!selectedNode || selectedNode.type !== "web-preview" || selectedNode.source.kind !== "html") {
      return;
    }
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const htmlGen = fieldEditGenRef.current.html;
    if (!options?.forceLatest && inFlightGenRef.current.html === htmlGen) return;
    if (htmlDraft === selectedNode.source.html) {
      dirtyFieldsRef.current.delete("html");
      delete editStartVersionRef.current.html;
      clearFieldConflicts(["html"]);
      return;
    }

    const expectedVersion = getExpectedVersionForFields(["html"], options?.forceLatest);
    inFlightGenRef.current.html = htmlGen;
    let ok = false;
    try {
      ok = await persistNodePatch(targetNodeId, {
        sourcePatch: { html: htmlDraft },
        bumpRevision: true,
        expectedVersion,
      });
    } finally {
      if (inFlightGenRef.current.html === htmlGen) {
        delete inFlightGenRef.current.html;
      }
    }
    if (lastNodeKeyRef.current !== targetNodeKey) return;
    if (ok) {
      clearFieldConflicts(["html"]);
      if (fieldEditGenRef.current.html === htmlGen) {
        dirtyFieldsRef.current.delete("html");
        delete editStartVersionRef.current.html;
      } else {
        const latestVersion =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        if (latestVersion !== undefined) {
          editStartVersionRef.current.html = latestVersion;
        }
      }
    } else {
      dirtyFieldsRef.current.add("html");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        ["html"],
        storeErr || "Board changed while editing HTML — save anyway or reload latest.",
      );
    }
  };

  const commitCssSource = async (options?: { forceLatest?: boolean }) => {
    if (!selectedNode || selectedNode.type !== "web-preview" || selectedNode.source.kind !== "html") {
      return;
    }
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const cssGen = fieldEditGenRef.current.css;
    if (!options?.forceLatest && inFlightGenRef.current.css === cssGen) return;
    if (cssDraft === (selectedNode.source.css ?? "")) {
      dirtyFieldsRef.current.delete("css");
      delete editStartVersionRef.current.css;
      clearFieldConflicts(["css"]);
      return;
    }

    const expectedVersion = getExpectedVersionForFields(["css"], options?.forceLatest);
    inFlightGenRef.current.css = cssGen;
    let ok = false;
    try {
      ok = await persistNodePatch(targetNodeId, {
        sourcePatch: { css: cssDraft },
        bumpRevision: true,
        expectedVersion,
      });
    } finally {
      if (inFlightGenRef.current.css === cssGen) {
        delete inFlightGenRef.current.css;
      }
    }
    if (lastNodeKeyRef.current !== targetNodeKey) return;
    if (ok) {
      clearFieldConflicts(["css"]);
      if (fieldEditGenRef.current.css === cssGen) {
        dirtyFieldsRef.current.delete("css");
        delete editStartVersionRef.current.css;
      } else {
        const latestVersion =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        if (latestVersion !== undefined) {
          editStartVersionRef.current.css = latestVersion;
        }
      }
    } else {
      dirtyFieldsRef.current.add("css");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        ["css"],
        storeErr || "Board changed while editing CSS — save anyway or reload latest.",
      );
    }
  };

  const commitPreviewSource = async (
    field?: "url" | "html" | "css",
    options?: { forceLatest?: boolean },
  ) => {
    if (!selectedNode || selectedNode.type !== "web-preview") return;
    if (selectedNode.source.kind === "url") {
      const targetNodeId = selectedNode.id;
      const targetNodeKey = selectedNodeKey;
      const urlGen = fieldEditGenRef.current.url;
      if (!options?.forceLatest && inFlightGenRef.current.url === urlGen) return;
      const trimmed = urlDraft.trim();
      if (/^https?:\/\//i.test(trimmed) && trimmed !== selectedNode.source.url) {
        const expectedVersion = getExpectedVersionForFields(["url"], options?.forceLatest);
        inFlightGenRef.current.url = urlGen;
        let ok = false;
        try {
          ok = await persistNodePatch(targetNodeId, {
            source: { kind: "url", url: trimmed },
            bumpRevision: true,
            expectedVersion,
          });
        } finally {
          if (inFlightGenRef.current.url === urlGen) {
            delete inFlightGenRef.current.url;
          }
        }
        if (lastNodeKeyRef.current !== targetNodeKey) return;
        if (ok) {
          clearFieldConflicts(["url"]);
          if (fieldEditGenRef.current.url === urlGen) {
            dirtyFieldsRef.current.delete("url");
            delete editStartVersionRef.current.url;
            setUrlDraft(trimmed);
          } else {
            const latestVersion =
              useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
            if (latestVersion !== undefined) {
              editStartVersionRef.current.url = latestVersion;
            }
          }
        } else {
          dirtyFieldsRef.current.add("url");
          const storeErr = useCanvasStore.getState().errorMessage;
          setFieldsConflict(
            ["url"],
            storeErr || "Board changed while editing URL — save anyway or reload latest.",
          );
        }
      } else if (!/^https?:\/\//i.test(trimmed)) {
        dirtyFieldsRef.current.delete("url");
        delete editStartVersionRef.current.url;
        clearFieldConflicts(["url"]);
        setUrlDraft(selectedNode.source.url);
      } else {
        dirtyFieldsRef.current.delete("url");
        delete editStartVersionRef.current.url;
        clearFieldConflicts(["url"]);
        setUrlDraft(trimmed);
      }
      return;
    }

    if (field === "html") {
      await commitHtmlSource(options);
      return;
    }
    if (field === "css") {
      await commitCssSource(options);
      return;
    }

    // "Apply & Reload": send only whichever of html/css actually changed via sourcePatch
    const targetNodeId = selectedNode.id;
    const targetNodeKey = selectedNodeKey;
    const htmlGen = fieldEditGenRef.current.html;
    const cssGen = fieldEditGenRef.current.css;
    const htmlChanged =
      htmlDraft !== selectedNode.source.html &&
      (options?.forceLatest || inFlightGenRef.current.html !== htmlGen);
    const cssChanged =
      cssDraft !== (selectedNode.source.css ?? "") &&
      (options?.forceLatest || inFlightGenRef.current.css !== cssGen);

    if (htmlDraft === selectedNode.source.html) {
      dirtyFieldsRef.current.delete("html");
      delete editStartVersionRef.current.html;
      clearFieldConflicts(["html"]);
    }
    if (cssDraft === (selectedNode.source.css ?? "")) {
      dirtyFieldsRef.current.delete("css");
      delete editStartVersionRef.current.css;
      clearFieldConflicts(["css"]);
    }
    if (!htmlChanged && !cssChanged) return;

    const sourcePatch: { html?: string; css?: string } = {};
    const changedFields: InspectorDirtyField[] = [];
    if (htmlChanged) {
      sourcePatch.html = htmlDraft;
      inFlightGenRef.current.html = htmlGen;
      changedFields.push("html");
    }
    if (cssChanged) {
      sourcePatch.css = cssDraft;
      inFlightGenRef.current.css = cssGen;
      changedFields.push("css");
    }

    const expectedVersion = getExpectedVersionForFields(changedFields, options?.forceLatest);
    let ok = false;
    try {
      ok = await persistNodePatch(targetNodeId, {
        sourcePatch,
        bumpRevision: true,
        expectedVersion,
      });
    } finally {
      if (htmlChanged && inFlightGenRef.current.html === htmlGen) {
        delete inFlightGenRef.current.html;
      }
      if (cssChanged && inFlightGenRef.current.css === cssGen) {
        delete inFlightGenRef.current.css;
      }
    }
    if (lastNodeKeyRef.current !== targetNodeKey) return;
    if (ok) {
      const latestVersion =
        useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
      clearFieldConflicts(changedFields);
      if (htmlChanged) {
        if (fieldEditGenRef.current.html === htmlGen) {
          dirtyFieldsRef.current.delete("html");
          delete editStartVersionRef.current.html;
        } else if (latestVersion !== undefined) {
          editStartVersionRef.current.html = latestVersion;
        }
      }
      if (cssChanged) {
        if (fieldEditGenRef.current.css === cssGen) {
          dirtyFieldsRef.current.delete("css");
          delete editStartVersionRef.current.css;
        } else if (latestVersion !== undefined) {
          editStartVersionRef.current.css = latestVersion;
        }
      }
    } else {
      for (const f of changedFields) {
        dirtyFieldsRef.current.add(f);
      }
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldsConflict(
        changedFields,
        storeErr || "Board changed while editing prototype — save anyway or reload latest.",
      );
    }
  };

  const currentScalePct =
    selectedNode?.type === "web-preview"
      ? selectedNode.viewportPreset === "responsive"
        ? 100
        : Math.round((selectedNode.width / Math.max(1, selectedNode.viewportWidth)) * 100)
      : 100;

  const panelTabs = buildPanelTabs({
    openThreadCount,
    totalFocusedCount,
    historyConflictCount: historyConflicts.length,
  });

  const handleLaunchOrcaAgent = async () => {
    setAgentBusy(true);
    setAgentFeedback(null);
    try {
      const launched = await launchOrcaAgent({ agent: launchAgentKind });
      if (launched) {
        setAgentFeedback("Agent launched in Orca");
        setTimeout(() => setAgentFeedback(null), 2200);
      }
    } finally {
      setAgentBusy(false);
    }
  };

  const handleSendBriefToAgent = async (terminalId: string, name: string) => {
    setAgentBusy(true);
    setAgentFeedback(null);
    try {
      const ok = await sendToOrcaAgent({ terminalId });
      if (ok) {
        setAgentFeedback(`Sent brief to ${name}`);
        setTimeout(() => setAgentFeedback(null), 2200);
      }
    } finally {
      setAgentBusy(false);
    }
  };

  const resolveAgentForThread = (
    thread: CommentThread,
  ): { agent: (typeof terminalAgents)[number]; focusSessionId?: string } | null => {
    if (terminalAgents.length === 0) return null;

    let owningSessions: typeof focusSessions = [];
    if (thread.anchor.kind === "node-point") {
      const anchorNodeId = thread.anchor.nodeId;
      const anchorNode = document?.nodes.find((n) => n.id === anchorNodeId);
      owningSessions = focusSessions.filter(
        (s) =>
          s.nodeIds.includes(anchorNodeId) ||
          Boolean(anchorNode?.groupId && s.groupIds.includes(anchorNode.groupId)),
      );
    } else if (thread.focusSessionId) {
      const canvasSession = focusSessions.find((s) => s.id === thread.focusSessionId);
      if (canvasSession) {
        owningSessions = [canvasSession];
      }
    }

    const matchesSessionAgent = (
      agent: (typeof terminalAgents)[number],
      assignedAgent?: string | null,
    ) => {
      const needle = assignedAgent?.trim().toLowerCase();
      if (!needle) return false;
      const agentKind = (agent.agent ?? "").toLowerCase();
      const title = (agent.title ?? "").toLowerCase();
      return (
        agentKind === needle ||
        title === needle ||
        title.includes(needle) ||
        Boolean(agentKind && needle.includes(agentKind))
      );
    };

    const defaultOwningSession =
      owningSessions.find((s) => s.id === activeFocusSession?.id) ?? owningSessions[0] ?? null;

    if (selectedPinAgentId) {
      const explicit = terminalAgents.find((a) => a.terminalId === selectedPinAgentId);
      if (explicit) {
        const matchedOwning = owningSessions.find((s) =>
          matchesSessionAgent(explicit, s.assignedAgent),
        );
        return {
          agent: explicit,
          focusSessionId: matchedOwning?.id ?? defaultOwningSession?.id,
        };
      }
    }

    for (const session of owningSessions) {
      if (!session.assignedAgent?.trim()) continue;
      const matchedAgent = terminalAgents.find((a) =>
        matchesSessionAgent(a, session.assignedAgent),
      );
      if (matchedAgent) {
        return {
          agent: matchedAgent,
          focusSessionId: session.id,
        };
      }
    }

    if (!primaryAgent) return null;
    return {
      agent: primaryAgent,
      focusSessionId: defaultOwningSession?.id,
    };
  };

  const handleSendThreadToAgent = async (
    threadId: string,
    terminalId?: string,
    focusSessionId?: string,
  ) => {
    const resolvedTerminalId = terminalId ?? primaryAgent?.terminalId;
    if (!resolvedTerminalId) return;
    const ok = await sendToOrcaAgent({
      terminalId: resolvedTerminalId,
      threadId,
      focusSessionRef: focusSessionId,
    });
    if (ok) {
      setSentThreadId(threadId);
      setTimeout(() => setSentThreadId((cur) => (cur === threadId ? null : cur)), 2000);
    }
  };

  return (
    <div
      {...(mode === "sidebar"
        ? { "data-testid": "right-side-panel", "data-active-tab": activePanelTab }
        : {})}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Top Segmented Tab Bar (+ Collapse Button in floating standalone mode only) */}
      <div
        className={`flex shrink-0 items-center justify-between gap-1.5 border-b border-slate-100 bg-slate-50/70 px-2 py-2 dark:border-white/[0.06] dark:bg-[var(--dc-surface)] ${
          mode === "sidebar" ? "px-2.5 py-1.5" : ""
        }`}
      >
        <div className="grid flex-1 grid-cols-4 gap-0.5 rounded-xl bg-slate-200/60 p-0.5 dark:bg-[#141519]">
          {panelTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activePanelTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-panel-tab={tab.id}
                onClick={() => setActivePanelTab(tab.id)}
                title={tab.label}
                className={`flex min-w-0 items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[10px] font-semibold transition-all cursor-pointer ${
                  active
                    ? "bg-white text-slate-900 shadow-2xs dark:bg-[#2f323b] dark:text-[#f5f6f8] dark:shadow-none"
                    : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 shrink-0 ${
                    active
                      ? tab.id === "focus"
                        ? "text-amber-600 dark:text-[#f5f6f8]"
                        : "text-indigo-600 dark:text-[#f5f6f8]"
                      : ""
                  }`}
                />
                <span className="truncate">{tab.shortLabel}</span>
                {tab.badge !== undefined && (
                  <span
                    className={`shrink-0 rounded-full px-1 py-0.2 text-[9px] font-bold text-white ${
                      tab.badgeTone === "amber"
                        ? "bg-amber-500 dark:bg-amber-500/85 dark:text-[#141518]"
                        : tab.badgeTone === "rose"
                          ? "bg-rose-600 dark:bg-rose-500/85"
                          : "bg-indigo-600 dark:bg-[#414554]"
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {mode === "floating" && (
          <button
            type="button"
            onClick={toggleInspector}
            title="Collapse side panel"
            className="shrink-0 rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-800 transition-colors cursor-pointer"
          >
            <PanelRightClose className="h-4 w-4" />
          </button>
        )}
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
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>Group (⌘G)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void focusCurrentSelection(false)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-600 cursor-pointer dark:bg-[#352e22] dark:text-[#f5dba7] dark:hover:bg-[#423929]"
                  >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>Focus (F)</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void deleteSelectedNodes()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50/70 px-3 py-2 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer dark:border-transparent dark:bg-[#2c2125] dark:text-rose-300 dark:hover:bg-[#38292e]"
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
                          ? "bg-amber-500 text-white dark:bg-[#3d3424] dark:text-[#fcd34d]"
                          : "bg-amber-50 text-amber-800 hover:bg-amber-100 dark:bg-[#262830] dark:text-[#c7ccd6] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
                      }`}
                    >
                      <Crosshair className="h-3 w-3" />
                      <span>{isSelectedGroupFocused ? "Focused" : "Focus"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleGroupCollapse(selectedGroup.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200/80 cursor-pointer dark:bg-[#262830] dark:text-[#c7ccd6] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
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

                <div>
                  <input
                    value={groupTitleDraft}
                    onChange={(e) => {
                      markFieldDirty("groupTitle");
                      setGroupTitleDraft(e.target.value);
                    }}
                    onBlur={() => void commitGroupMeta("groupTitle")}
                    onKeyDown={(e) => e.key === "Enter" && void commitGroupMeta("groupTitle")}
                    placeholder="Group title"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:focus:bg-[#2c2f37]"
                  />
                  {renderFieldConflict("groupTitle", () =>
                    void commitGroupMeta("groupTitle", { forceLatest: true }),
                  )}
                </div>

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
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50 cursor-pointer dark:text-[#9ea4b2] dark:hover:bg-[#2a2d36] dark:hover:text-[#eceef2]"
                    >
                      <Maximize2 className="h-2.5 w-2.5" />
                      <span>Expand</span>
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={groupDescDraft}
                    onChange={(e) => {
                      markFieldDirty("groupDesc");
                      setGroupDescDraft(e.target.value);
                    }}
                    onBlur={() => void commitGroupMeta("groupDesc")}
                    placeholder="Shared context so the agent interprets every element in this box together…"
                    className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:placeholder:text-[#6e7482] dark:focus:bg-[#2c2f37]"
                  />
                  {renderFieldConflict("groupDesc", () =>
                    void commitGroupMeta("groupDesc", { forceLatest: true }),
                  )}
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
                          className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 text-xs dark:border-transparent dark:bg-[#23252b]"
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

                {selectedGroupSessions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {selectedGroupSessions.map((s) => (
                      <span
                        key={s.id}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[s.color].pill}`}
                      >
                        <Crosshair className="h-2.5 w-2.5" />
                        <span>{s.name}</span>
                        {s.exclusiveWriteLock && <Lock className="h-2.5 w-2.5" />}
                      </span>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => openEntityHistory(selectedGroup.id)}
                    className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700 transition-colors cursor-pointer dark:border-transparent dark:bg-[#26282f] dark:text-[#d5d9e2] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
                  >
                    <History className="h-3.5 w-3.5" />
                    <span>Group History</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteGroup(selectedGroup.id, false)}
                    className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-600 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 transition-colors cursor-pointer dark:border-transparent dark:bg-[#26282f] dark:text-[#d5d9e2] dark:hover:bg-[#38292e] dark:hover:text-rose-300"
                  >
                    <Ungroup className="h-3.5 w-3.5" />
                    <span>Ungroup</span>
                  </button>
                </div>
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
                          ? "bg-amber-500 text-white dark:bg-[#3d3424] dark:text-[#fcd34d]"
                          : "bg-amber-50 text-amber-800 hover:bg-amber-100 dark:bg-[#262830] dark:text-[#c7ccd6] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
                      }`}
                    >
                      <Crosshair className="h-3 w-3" />
                      <span>{isSelectedNodeFocused ? "Focused" : "Focus"}</span>
                    </button>

                    {(selectedNode.type === "image" ||
                      selectedNode.type === "video" ||
                      selectedNode.type === "web-preview") && (
                      <button
                        type="button"
                        onClick={() =>
                          void openExternalOrSave(
                            `/api/nodes/${selectedNode.id}/annotated`,
                            `${selectedNode.title}-annotated.png`,
                          )
                        }
                        title="Preview or save the pin-annotated frame that the agent receives"
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 transition-colors cursor-pointer dark:bg-[#262830] dark:text-[#c7ccd6] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
                      >
                        <span>Agent View</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <input
                    value={titleDraft}
                    onChange={(e) => {
                      markFieldDirty("title");
                      setTitleDraft(e.target.value);
                    }}
                    onBlur={() => void commitSelectedMeta("title")}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void commitSelectedMeta("title");
                    }}
                    placeholder="Item title"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:focus:bg-[#2c2f37]"
                  />
                  {renderFieldConflict("title", () =>
                    void commitSelectedMeta("title", { forceLatest: true }),
                  )}
                </div>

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
                      className="max-w-48 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2]"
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

                {/* Image Metadata & Non-Destructive Crop Controls */}
                {selectedNode.type === "image" && (() => {
                  const activeCrop = normalizeImageCrop(selectedNode.crop);
                  const croppedRect = getCroppedPixelRect(
                    selectedNode.naturalWidth,
                    selectedNode.naturalHeight,
                    activeCrop,
                  );
                  const isCroppingThis = croppingNodeId === selectedNode.id;
                  return (
                    <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-transparent dark:bg-[#23252b]">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold uppercase tracking-wider text-slate-500">
                          Image Info
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void openExternalOrSave(
                              activeCrop
                                ? `/api/nodes/${selectedNode.id}/annotated?pins=false`
                                : selectedNode.assetUrl,
                              activeCrop ? `${selectedNode.title}-cropped.png` : selectedNode.filename,
                            )
                          }
                          className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-600 hover:underline cursor-pointer dark:text-[#b4bac6] dark:hover:text-[#eceef2]"
                        >
                          <span>{activeCrop ? "Open cropped" : "Open file"}</span>
                          <ExternalLink className="h-2.5 w-2.5" />
                        </button>
                      </div>

                      <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                        <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                          <div className="text-[10px] text-slate-400">
                            {activeCrop ? "Cropped" : "Resolution"}
                          </div>
                          <div className="font-semibold text-slate-700">
                            {croppedRect.width}×{croppedRect.height}
                          </div>
                        </div>
                        <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                          <div className="text-[10px] text-slate-400">Original</div>
                          <div className="font-semibold text-slate-700">
                            {selectedNode.naturalWidth}×{selectedNode.naturalHeight}
                          </div>
                        </div>
                      </div>

                      <div className={`grid gap-1.5 ${activeCrop ? "grid-cols-2" : "grid-cols-1"}`}>
                        <button
                          type="button"
                          data-inspector-crop-btn
                          onClick={() => {
                            if (isCroppingThis) {
                              setCroppingNodeId(null);
                            } else {
                              setCroppingNodeId(selectedNode.id);
                            }
                          }}
                          className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer ${
                            isCroppingThis
                              ? "bg-indigo-600 text-white shadow-2xs dark:bg-[#3a3e4a] dark:text-[#f5f6f8] dark:shadow-none"
                              : "bg-white text-slate-700 ring-1 ring-slate-200/80 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-[#2c2f37] dark:text-[#d5d9e2] dark:ring-0 dark:hover:bg-[#363a45] dark:hover:text-[#f5f6f8]"
                          }`}
                        >
                          <Crop className="h-3.5 w-3.5" />
                          <span>
                            {isCroppingThis
                              ? "Cropping…"
                              : activeCrop
                                ? "Adjust Crop"
                                : "Crop Image"}
                          </span>
                        </button>

                        {activeCrop && (
                          <button
                            type="button"
                            data-inspector-reset-crop-btn
                            onClick={() => {
                              setCroppingNodeId(null);
                              const resetFrame = computeCroppedNodeFrame(selectedNode, null);
                              updateNodeLocal(selectedNode.id, resetFrame);
                              void persistNodePatch(selectedNode.id, resetFrame);
                            }}
                            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200/80 hover:bg-rose-50 hover:text-rose-700 transition-colors cursor-pointer dark:bg-[#2c2f37] dark:text-[#c7ccd6] dark:ring-0 dark:hover:bg-[#38292e] dark:hover:text-rose-300"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            <span>Reset Crop</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Video Metadata & Playback Preferences */}
                {selectedNode.type === "video" && (
                  <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-transparent dark:bg-[#23252b]">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold uppercase tracking-wider text-slate-500">
                        Video Info
                      </span>
                      <button
                        type="button"
                        onClick={() => void openExternalOrSave(selectedNode.assetUrl, selectedNode.filename)}
                        className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-600 hover:underline cursor-pointer dark:text-[#b4bac6] dark:hover:text-[#eceef2]"
                      >
                        <span>Open file</span>
                        <ExternalLink className="h-2.5 w-2.5" />
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                      <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                        <div className="text-[10px] text-slate-400">Resolution</div>
                        <div className="font-semibold text-slate-700">
                          {selectedNode.naturalWidth}×{selectedNode.naturalHeight}
                        </div>
                      </div>
                      <div className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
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
                            ? "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100 dark:bg-[#2c2f37] dark:text-[#9ea4b2] dark:ring-0 dark:hover:bg-[#343842] dark:hover:text-[#eceef2]"
                            : "bg-indigo-600 text-white shadow-2xs dark:bg-[#3a3e4a] dark:text-[#f5f6f8] dark:shadow-none"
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
                            ? "bg-indigo-600 text-white shadow-2xs dark:bg-[#3a3e4a] dark:text-[#f5f6f8] dark:shadow-none"
                            : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100 dark:bg-[#2c2f37] dark:text-[#9ea4b2] dark:ring-0 dark:hover:bg-[#343842] dark:hover:text-[#eceef2]"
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
                  <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-transparent dark:bg-[#23252b]">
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
                              ? "bg-indigo-100 text-indigo-700 dark:bg-[#363a45] dark:text-[#eceef2]"
                              : "bg-white text-slate-500 ring-1 ring-slate-200/80 hover:text-slate-800 dark:bg-[#2c2f37] dark:text-[#9ea4b2] dark:ring-0 dark:hover:text-[#eceef2]"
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
                      <div className="grid grid-cols-3 gap-1 rounded-xl dark:bg-[#15161a] dark:p-0.5">
                        {PRESET_LIST.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => void applyPreset(p.id)}
                            className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                              selectedNode.viewportPreset === p.id
                                ? "bg-indigo-600 text-white shadow-2xs dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none"
                                : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100 dark:bg-transparent dark:text-[#8e93a0] dark:ring-0 dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
                            }`}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {selectedNode.viewportPreset !== "responsive" && (
                      <>
                        <div>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={240}
                              max={3840}
                              value={vpWDraft}
                              onChange={(e) => {
                                markFieldDirty("vpW");
                                setVpWDraft(Number(e.target.value));
                              }}
                              onBlur={() => void commitCustomViewport()}
                              onKeyDown={(e) => e.key === "Enter" && void commitCustomViewport()}
                              aria-label="Viewport width"
                              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800 dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
                            />
                            <span className="text-[11px] text-slate-400">×</span>
                            <input
                              type="number"
                              min={200}
                              max={3840}
                              value={vpHDraft}
                              onChange={(e) => {
                                markFieldDirty("vpH");
                                setVpHDraft(Number(e.target.value));
                              }}
                              onBlur={() => void commitCustomViewport()}
                              onKeyDown={(e) => e.key === "Enter" && void commitCustomViewport()}
                              aria-label="Viewport height"
                              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800 dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
                            />
                          </div>
                          {renderFieldConflict(
                            "vpW",
                            () => void commitCustomViewport({ forceLatest: true }),
                            () => {
                              reloadInspectorField("vpW");
                              reloadInspectorField("vpH");
                            },
                          )}
                        </div>

                        <div>
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-medium text-slate-600">Dynamic Scale</span>
                            <span className="font-semibold text-indigo-600 dark:text-[#eceef2]">{currentScalePct}%</span>
                          </div>
                          <input
                            type="range"
                            min={25}
                            max={150}
                            step={5}
                            value={Math.max(25, Math.min(150, currentScalePct))}
                            onChange={(e) => applyDynamicScale(Number(e.target.value))}
                            className="mt-1 w-full accent-indigo-600 cursor-pointer dark:accent-[#a8aebc]"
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
                            onChange={(e) => {
                              markFieldDirty("url");
                              setUrlDraft(e.target.value);
                            }}
                            onBlur={() => void commitPreviewSource("url")}
                            onKeyDown={(e) => e.key === "Enter" && void commitPreviewSource("url")}
                            className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-800 dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              void persistNodePatch(selectedNode.id, { bumpRevision: true })
                            }
                            title="Reload URL"
                            className="rounded-lg bg-white p-1.5 text-slate-500 ring-1 ring-slate-200 hover:text-indigo-600 cursor-pointer dark:bg-[#2c2f37] dark:text-[#b4bac6] dark:ring-0 dark:hover:bg-[#363a45] dark:hover:text-[#eceef2]"
                          >
                            <RefreshCw className="h-3 w-3" />
                          </button>
                        </div>
                        {renderFieldConflict("url", () =>
                          void commitPreviewSource("url", { forceLatest: true }),
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div>
                          <div className="flex items-center justify-between">
                            <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                              Prototype HTML
                            </label>
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void commitPreviewSource()}
                              className="text-[10px] font-semibold text-indigo-600 hover:underline cursor-pointer"
                            >
                              Apply &amp; Reload
                            </button>
                          </div>
                          <textarea
                            rows={4}
                            value={htmlDraft}
                            onChange={(e) => {
                              markFieldDirty("html");
                              setHtmlDraft(e.target.value);
                            }}
                            onBlur={() => void commitHtmlSource()}
                            className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-slate-900 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-100 focus:outline-none"
                          />
                          {renderFieldConflict("html", () =>
                            void commitHtmlSource({ forceLatest: true }),
                          )}
                        </div>
                        <div>
                          <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Prototype CSS (optional)
                          </label>
                          <textarea
                            rows={3}
                            value={cssDraft}
                            onChange={(e) => {
                              markFieldDirty("css");
                              setCssDraft(e.target.value);
                            }}
                            onBlur={() => void commitCssSource()}
                            placeholder="/* Additional styles injected into <style> */"
                            className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-slate-900 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
                          />
                          {renderFieldConflict("css", () =>
                            void commitCssSource({ forceLatest: true }),
                          )}
                        </div>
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
                      <div className="grid grid-cols-3 gap-1 rounded-xl dark:bg-[#15161a] dark:p-0.5">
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
                                  ? "bg-slate-900 text-white shadow-2xs dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none"
                                  : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100 dark:bg-transparent dark:text-[#8e93a0] dark:ring-0 dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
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
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50 cursor-pointer dark:text-[#9ea4b2] dark:hover:bg-[#2a2d36] dark:hover:text-[#eceef2]"
                    >
                      <Maximize2 className="h-2.5 w-2.5" />
                      <span>Expand</span>
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={descDraft}
                    onChange={(e) => {
                      markFieldDirty("description");
                      setDescDraft(e.target.value);
                    }}
                    onBlur={() => void commitSelectedMeta("description")}
                    placeholder="Describe what the agent should take from this item…"
                    className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:placeholder:text-[#6e7482] dark:focus:bg-[#2c2f37]"
                  />
                  {renderFieldConflict("description", () =>
                    void commitSelectedMeta("description", { forceLatest: true }),
                  )}
                </div>

                {selectedNodeSessions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {selectedNodeSessions.map((s) => (
                      <span
                        key={s.id}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[s.color].pill}`}
                      >
                        <Crosshair className="h-2.5 w-2.5" />
                        <span>{s.name}</span>
                        {s.exclusiveWriteLock && <Lock className="h-2.5 w-2.5" />}
                      </span>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setTool("comment")}
                    className="flex items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-2.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70 transition-colors cursor-pointer dark:border-transparent dark:bg-[#2c2f38] dark:text-[#eceef2] dark:hover:bg-[#363a45]"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    <span>Pin Comment</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openEntityHistory(selectedNode.id)}
                    className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700 transition-colors cursor-pointer dark:border-transparent dark:bg-[#26282f] dark:text-[#d5d9e2] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
                  >
                    <History className="h-3.5 w-3.5" />
                    <span>Item History</span>
                  </button>
                </div>
              </div>
            )}

            {/* Empty State when Nothing is Selected */}
            {!selectedNode && !selectedGroup && selectedNodeIds.length <= 1 && (
              mode === "sidebar" ? (
                <div className="space-y-3">
                  {/* Compact Selection Hint + Board Summary */}
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-transparent dark:bg-[#23252b]">
                    <div className="flex items-center gap-2">
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white text-slate-500 ring-1 ring-slate-200/80 dark:bg-[#2d3038] dark:text-[#b4bac6] dark:ring-0">
                        <MousePointerClick className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800">No item selected</div>
                        <div className="text-[11px] text-slate-500">
                          Click any card or group on the canvas to edit it here.
                        </div>
                      </div>
                    </div>

                    <div className="mt-2.5 grid grid-cols-3 gap-1.5 text-center">
                      <div className="rounded-lg bg-white px-2 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                        <div className="text-xs font-bold text-slate-800">
                          {document?.nodes.length ?? 0}
                        </div>
                        <div className="text-[10px] text-slate-400">Items</div>
                      </div>
                      <div className="rounded-lg bg-white px-2 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                        <div className="text-xs font-bold text-slate-800">
                          {document?.groups.length ?? 0}
                        </div>
                        <div className="text-[10px] text-slate-400">Groups</div>
                      </div>
                      <div className="rounded-lg bg-white px-2 py-1.5 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0">
                        <div className="text-xs font-bold text-slate-800">{openThreadCount}</div>
                        <div className="text-[10px] text-slate-400">Open Pins</div>
                      </div>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
                      <span className="inline-flex items-center gap-1">
                        <kbd className="rounded bg-white px-1 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-[#2c2f37] dark:text-[#d8dce4] dark:ring-0">
                          V
                        </kbd>
                        Select
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <kbd className="rounded bg-white px-1 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-[#2c2f37] dark:text-[#d8dce4] dark:ring-0">
                          C
                        </kbd>
                        Pin
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <kbd className="rounded bg-white px-1 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-[#2c2f37] dark:text-[#d8dce4] dark:ring-0">
                          G
                        </kbd>
                        Group
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <kbd className="rounded bg-white px-1 py-0.5 font-semibold text-slate-700 ring-1 ring-slate-200 dark:bg-[#2c2f37] dark:text-[#d8dce4] dark:ring-0">
                          F
                        </kbd>
                        Focus
                      </span>
                    </div>
                  </div>

                  {/* Running Orca Agents + 1-Click Launch */}
                  <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-transparent dark:bg-[#23252b]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-[#dfe2e8]">
                        <Bot className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>Orca Agents</span>
                        {runningAgents.length > 0 && (
                          <span className="rounded-full bg-emerald-100 px-1.5 py-0.2 text-[10px] font-bold text-emerald-700 dark:bg-[#2c2f37] dark:text-[#d5d9e2]">
                            {runningAgents.length}
                          </span>
                        )}
                      </span>
                      {agentFeedback && (
                        <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                          {agentFeedback}
                        </span>
                      )}
                    </div>

                    {runningAgents.length === 0 ? (
                      <p className="text-[11px] leading-relaxed text-slate-500">
                        No running agent terminals in this workspace yet. Launch one below — Orca auto-wires the Design Canvas MCP server.
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {runningAgents.map((agent, idx) => {
                          const label = agent.title || agent.agent || "Agent";
                          const terminalId = agent.terminalId;
                          return (
                            <div
                              key={terminalId ?? `${label}-${idx}`}
                              className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-2 ring-1 ring-slate-200/80 dark:bg-[#2c2f37] dark:ring-0"
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className={`h-2 w-2 shrink-0 rounded-full ${
                                    agent.state === "working"
                                      ? "bg-emerald-500"
                                      : agent.state === "waiting" || agent.state === "blocked"
                                        ? "bg-amber-400"
                                        : "bg-slate-300 dark:bg-[#6e7380]"
                                  }`}
                                />
                                <div className="min-w-0">
                                  <div className="truncate text-xs font-semibold text-slate-800">
                                    {label}
                                  </div>
                                  <div className="truncate text-[10px] capitalize text-slate-400">
                                    {agent.agent ? `${agent.agent} · ${agent.state}` : agent.state}
                                  </div>
                                </div>
                              </div>
                              {terminalId && (
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => void focusOrcaTerminal(terminalId)}
                                    title={`Focus ${label} terminal`}
                                    className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer dark:text-[#9ea3ae] dark:hover:bg-[#383c47] dark:hover:text-[#eceef2]"
                                  >
                                    <Terminal className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={agentBusy}
                                    onClick={() => void handleSendBriefToAgent(terminalId, label)}
                                    title={`Send board brief to ${label}`}
                                    className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-indigo-50 px-2 py-1 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#eceef2] dark:hover:bg-[#424754]"
                                  >
                                    <Send className="h-2.5 w-2.5" />
                                    <span>Brief</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex items-center gap-1.5 pt-0.5">
                      <select
                        value={launchAgentKind}
                        onChange={(e) => setLaunchAgentKind(e.target.value)}
                        aria-label="Choose Orca agent to launch"
                        className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#16171b] dark:text-[#e4e6eb]"
                      >
                        {ORCA_AGENT_CHOICES.map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={agentBusy}
                        onClick={() => void handleLaunchOrcaAgent()}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#333640] dark:text-[#f5f6f8] dark:hover:bg-[#3e424e]"
                      >
                        <Rocket className="h-3 w-3 text-emerald-400" />
                        <span>Launch</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 p-6 text-center">
                  <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-slate-100 text-slate-400">
                    <MousePointerClick className="h-5 w-5" />
                  </div>
                  <p className="mt-3 text-xs font-semibold text-slate-700">No item selected</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Click any image, video, note, website preview, or group on the canvas to edit its properties, playback, and shared context.
                  </p>
                </div>
              )
            )}
          </div>
        )}

        {/* TAB 2: COMMENTS (Full Panel Height) */}
        {activePanelTab === "comments" && (
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5 dark:border-white/[0.06]">
              <span className="text-xs font-semibold text-slate-700">
                Comment Threads
              </span>
              <div className="flex items-center gap-0.5 rounded-lg bg-slate-100 p-0.5 text-[11px] font-medium dark:bg-[#141519]">
                {(["open", "resolved", "all"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setFilter(tab)}
                    className={`rounded-md px-2 py-0.5 capitalize transition-colors cursor-pointer ${
                      filter === tab
                        ? "bg-white text-slate-900 shadow-2xs dark:bg-[#30333d] dark:text-[#f5f6f8] dark:shadow-none"
                        : "text-slate-500 hover:text-slate-700 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>

            {inOrca && terminalAgents.length > 1 && (
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-4 py-1.5 text-[11px]">
                <span className="shrink-0 font-medium text-slate-500">Send pins to</span>
                <select
                  value={selectedPinAgentId}
                  onChange={(e) => setSelectedPinAgentId(e.target.value)}
                  aria-label="Target Orca agent for comment pins"
                  className="min-w-0 max-w-44 truncate rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 focus:border-indigo-400 focus:outline-none cursor-pointer"
                >
                  <option value="">Auto (Focus agent)</option>
                  {terminalAgents.map((agent, idx) => (
                    <option key={agent.terminalId ?? idx} value={agent.terminalId ?? ""}>
                      {agent.title || agent.agent || `Terminal ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>
            )}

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
                    <div
                      key={thread.id}
                      className={`rounded-xl border transition-all ${
                        isActive
                          ? "border-indigo-400 bg-indigo-50/50 ring-2 ring-indigo-100 dark:border-transparent dark:bg-[#2f323c] dark:ring-0"
                          : "border-slate-200/80 bg-white hover:border-slate-300 hover:bg-slate-50/60 dark:border-transparent dark:bg-[#23252b] dark:hover:bg-[#2a2d35]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const el = containerRef?.current;
                          focusThread(thread.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                        }}
                        className="w-full p-3 text-left cursor-pointer"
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

                      {(() => {
                        const resolved = inOrca ? resolveAgentForThread(thread) : null;
                        const targetAgent = resolved?.agent ?? null;
                        const targetTerminalId = targetAgent?.terminalId;
                        if (!targetAgent || !targetTerminalId) return null;
                        const targetLabel = targetAgent.title || targetAgent.agent || "Agent";
                        return (
                          <div className="flex items-center justify-end border-t border-slate-100 px-3 py-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleSendThreadToAgent(
                                  thread.id,
                                  targetTerminalId,
                                  resolved?.focusSessionId,
                                )
                              }
                              title={`Send pin #${thread.pinNumber} to ${targetLabel}`}
                              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold text-indigo-600 hover:bg-indigo-50 cursor-pointer"
                            >
                              {sentThreadId === thread.id ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-600" />
                                  <span className="text-emerald-600">Sent to {targetLabel}</span>
                                </>
                              ) : (
                                <>
                                  <Send className="h-2.5 w-2.5" />
                                  <span>Send to {targetLabel}</span>
                                </>
                              )}
                            </button>
                          </div>
                        );
                      })()}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 3: NAMED FOCUS SESSIONS & SANDBOXING */}
        {activePanelTab === "focus" && <FocusPanel containerRef={containerRef} />}

        {/* TAB 4: VERSION HISTORY & DECONFLICTION */}
        {activePanelTab === "history" && <HistoryPanel />}
    </div>
  );
}

export function InspectorDrawer({ containerRef }: InspectorDrawerProps) {
  const {
    document,
    inspectorOpen,
    activePanelTab,
    historyConflicts,
    openPanelTab,
  } = useCanvasStore();

  const openThreadCount = (document?.threads ?? []).filter((t) => t.status === "open").length;
  const totalFocusedCount = (document?.focusSessions ?? []).reduce(
    (sum, s) => sum + s.nodeIds.length + s.groupIds.length,
    0,
  );
  const panelTabs = buildPanelTabs({
    openThreadCount,
    totalFocusedCount,
    historyConflictCount: historyConflicts.length,
  });

  return (
    <>
      {/* Collapsed Right-Edge Icon Rail: 1-click access to Inspector, Comments, Focus, or History */}
      {!inspectorOpen && (
        <div
          data-testid="collapsed-panel-rail"
          className="fixed right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-l-2xl border border-r-0 border-slate-200/90 bg-white/95 p-1.5 shadow-lg shadow-slate-900/8 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_10px_28px_rgba(0,0,0,0.5)]"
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
                      tab.badgeTone === "amber"
                        ? "bg-amber-500"
                        : tab.badgeTone === "rose"
                          ? "bg-rose-600"
                          : "bg-indigo-600"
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

      {/* Unified 4-Tab Collapsible Right Side Panel (Standalone Web Mode) */}
      <aside
        aria-hidden={!inspectorOpen}
        data-testid="right-side-panel"
        data-active-tab={activePanelTab}
        className={`fixed bottom-4 right-4 top-16 z-20 flex w-[min(376px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white/95 shadow-xl shadow-slate-900/6 backdrop-blur-md transition-all duration-200 ease-out dark:border-transparent dark:bg-[#1c1d21]/98 dark:shadow-[0_16px_42px_rgba(0,0,0,0.55)] ${
          inspectorOpen
            ? "translate-x-0 opacity-100 pointer-events-auto"
            : "translate-x-[calc(100%+24px)] opacity-0 pointer-events-none"
        }`}
      >
        <InspectorPanelBody mode="floating" containerRef={containerRef} />
      </aside>
    </>
  );
}
