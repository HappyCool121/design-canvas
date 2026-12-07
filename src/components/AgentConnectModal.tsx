import { useEffect, useState } from "react";
import { Bot, Check, Copy, FileText, Lock, Plug, Shield, X } from "lucide-react";
import { FOCUS_COLOR_THEMES } from "../canvas/focusColors";
import { useCanvasStore } from "../store/useCanvasStore";
import { fetchExportContext } from "../api/client";

export function AgentConnectModal() {
  const { document, agentModalOpen, setAgentModalOpen } = useCanvasStore();
  const [tab, setTab] = useState<"mcp" | "context">("mcp");
  const [selectedSessionRef, setSelectedSessionRef] = useState<string>("");
  const [agentNameDraft, setAgentNameDraft] = useState<string>("");
  const [markdown, setMarkdown] = useState<string>("");
  const [dataDir, setDataDir] = useState<string>("");
  const [loadingContext, setLoadingContext] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const sessions = document?.focusSessions ?? [];
  const chosenSession =
    sessions.find((s) => s.id === selectedSessionRef || s.name === selectedSessionRef) ?? null;

  useEffect(() => {
    if (!agentModalOpen) return;
    setLoadingContext(true);
    fetchExportContext(chosenSession?.name)
      .then((res) => {
        setMarkdown(res.markdown);
        setDataDir(res.dataDir);
      })
      .catch(() => {
        setMarkdown("Failed to load canvas context.");
      })
      .finally(() => setLoadingContext(false));
  }, [agentModalOpen, chosenSession?.name]);

  useEffect(() => {
    if (chosenSession?.assignedAgent) {
      setAgentNameDraft(chosenSession.assignedAgent);
    }
  }, [chosenSession?.id, chosenSession?.assignedAgent]);

  if (!agentModalOpen) return null;

  const projectRoot = dataDir ? dataDir.replace(/\/data$/, "") : "<path-to-canvas-repo>";
  const query = new URLSearchParams();
  if (chosenSession) query.set("focus", chosenSession.name);
  if (agentNameDraft.trim()) query.set("agent", agentNameDraft.trim());
  const qs = query.toString();
  const httpEndpoint = `${window.location.protocol}//${window.location.hostname}:4310/mcp${qs ? `?${qs}` : ""}`;

  const serverKey = chosenSession
    ? `design-canvas-${chosenSession.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
    : "design-canvas";

  const httpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          url: httpEndpoint,
        },
      },
    },
    null,
    2,
  );

  const stdioEnv: Record<string, string> = {};
  if (chosenSession) stdioEnv.CANVAS_FOCUS = chosenSession.name;
  if (agentNameDraft.trim()) stdioEnv.CANVAS_AGENT = agentNameDraft.trim();

  const stdioConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "pnpm",
          args: ["--dir", projectRoot, "mcp"],
          ...(Object.keys(stdioEnv).length > 0 ? { env: stdioEnv } : {}),
        },
      },
    },
    null,
    2,
  );

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div
      onClick={() => setAgentModalOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-slate-900 text-emerald-400">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900">Connect AI Agents</h2>
              <p className="text-xs text-slate-500">
                Connect shared or focus-sandboxed agents with live sync &amp; full version history
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAgentModalOpen(false)}
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-2 border-b border-slate-100 bg-slate-50/70 px-6 py-2.5">
          <button
            type="button"
            onClick={() => setTab("mcp")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === "mcp"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200"
                : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <Plug className="h-3.5 w-3.5 text-emerald-600" />
            MCP Server (Live Sync)
          </button>
          <button
            type="button"
            onClick={() => setTab("context")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === "context"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200"
                : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <FileText className="h-3.5 w-3.5 text-indigo-600" />
            Copy Markdown Context
          </button>
        </div>

        {/* Scope Selector (shared across both tabs) */}
        <div className="border-b border-slate-100 bg-white px-6 py-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Focus Session Scope
              </label>
              <select
                value={selectedSessionRef}
                onChange={(e) => setSelectedSessionRef(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-medium text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
              >
                <option value="">Unscoped (Shared Canvas Access)</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.restrictionMode}
                    {s.exclusiveWriteLock ? " · 🔒 locked" : ""})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Agent Name (Attribution)
              </label>
              <input
                value={agentNameDraft}
                onChange={(e) => setAgentNameDraft(e.target.value)}
                placeholder="e.g. claude-hero, codex-pricing"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          {chosenSession && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-[11px] text-slate-700">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[chosenSession.color].pill}`}
              >
                {chosenSession.name}
              </span>
              <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                <Shield className="h-3 w-3 text-indigo-600" />
                Sandbox: <strong className="text-slate-900">{chosenSession.restrictionMode}</strong>
              </span>
              {chosenSession.exclusiveWriteLock && (
                <span className="inline-flex items-center gap-1 font-semibold text-amber-700">
                  <Lock className="h-3 w-3" />
                  Exclusive Write-Lock
                </span>
              )}
              <span className="text-slate-500">
                ({chosenSession.groupIds.length + chosenSession.nodeIds.length} targets)
              </span>
            </div>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {tab === "mcp" ? (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    Option A — Streamable HTTP MCP (Recommended)
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText("http", httpConfigSnippet)}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200 cursor-pointer"
                  >
                    {copiedKey === "http" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" /> Copy JSON
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-2xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100">
                  {httpConfigSnippet}
                </pre>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    Option B — Stdio MCP Bridge
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText("stdio", stdioConfigSnippet)}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200 cursor-pointer"
                  >
                    {copiedKey === "stdio" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" /> Copy JSON
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-2xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100">
                  {stdioConfigSnippet}
                </pre>
              </div>

              <div className="rounded-2xl border border-emerald-200/80 bg-emerald-50/70 p-4 text-xs leading-relaxed text-emerald-900 space-y-1.5">
                <p className="font-semibold">Available MCP Tools</p>
                <p className="text-emerald-800">
                  <strong>Canvas &amp; Visuals:</strong> <code>get_canvas</code>, <code>inspect_node</code>,{" "}
                  <code>inspect_group</code>, <code>add_note</code>, <code>add_image_from_path</code>,{" "}
                  <code>add_video_from_path</code>, <code>add_web_preview</code>, <code>update_web_preview</code>,{" "}
                  <code>update_node</code>, <code>delete_node</code>, <code>create_group</code>,{" "}
                  <code>update_group</code>, <code>delete_group</code>, <code>list_comments</code>,{" "}
                  <code>create_comment</code>, <code>reply_to_comment</code>, <code>set_comment_status</code>.
                </p>
                <p className="text-emerald-800">
                  <strong>Multi-Agent Focus:</strong> <code>list_focus_sessions</code>, <code>get_focus</code>,{" "}
                  <code>create_focus_session</code>, <code>set_focus</code>, <code>claim_focus_session</code>,{" "}
                  <code>delete_focus_session</code>.
                </p>
                <p className="text-emerald-800">
                  <strong>Version History:</strong> <code>list_history</code>, <code>get_version</code>,{" "}
                  <code>compare_versions</code>, <code>create_checkpoint</code>, <code>revert_version</code> (full or surgical).
                </p>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-slate-500">
                  {chosenSession
                    ? `Structured brief focused on "${chosenSession.name}".`
                    : "Paste this structured design brief into any AI chat if MCP isn't connected yet."}
                </p>
                <button
                  type="button"
                  onClick={() => void copyText("md", markdown)}
                  disabled={loadingContext}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                >
                  {copiedKey === "md" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-300" /> Copied!
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> Copy Context
                    </>
                  )}
                </button>
              </div>
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs leading-relaxed text-slate-800">
                {loadingContext ? "Generating context…" : markdown}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
