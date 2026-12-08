import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  FileText,
  Lock,
  Plug,
  Rocket,
  Send,
  Shield,
  Terminal,
  X,
} from "lucide-react";
import { ORCA_AGENT_CHOICES } from "../../shared/types";
import { FOCUS_COLOR_THEMES } from "../canvas/focusColors";
import { useCanvasStore } from "../store/useCanvasStore";
import { fetchExportContext } from "../api/client";

export function AgentConnectModal() {
  const {
    document,
    runtimeMode,
    activeBoardId,
    orcaContext,
    agentModalOpen,
    setAgentModalOpen,
    refreshOrcaContext,
    launchOrcaAgent,
    sendToOrcaAgent,
    focusOrcaTerminal,
  } = useCanvasStore();

  const inOrca = runtimeMode !== "standalone";
  const [tab, setTab] = useState<"orca" | "mcp" | "context">(inOrca ? "orca" : "mcp");
  const [selectedSessionRef, setSelectedSessionRef] = useState<string>("");
  const [agentNameDraft, setAgentNameDraft] = useState<string>("");
  const [launchAgentKind, setLaunchAgentKind] = useState<string>(orcaContext?.defaultAgent || "claude");
  const [launchPrompt, setLaunchPrompt] = useState<string>("");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [markdown, setMarkdown] = useState<string>("");
  const [dataDir, setDataDir] = useState<string>("");
  const [loadingContext, setLoadingContext] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const sessions = document?.focusSessions ?? [];
  const chosenSession =
    sessions.find((s) => s.id === selectedSessionRef || s.name === selectedSessionRef) ?? null;

  useEffect(() => {
    if (!agentModalOpen) return;
    if (inOrca) {
      setTab((prev) => (prev === "context" ? prev : "orca"));
      void refreshOrcaContext();
    }
    setActionSuccess(null);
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
  }, [agentModalOpen, chosenSession?.name, inOrca, refreshOrcaContext]);

  useEffect(() => {
    if (chosenSession?.assignedAgent) {
      setAgentNameDraft(chosenSession.assignedAgent);
    }
  }, [chosenSession?.id, chosenSession?.assignedAgent]);

  if (!agentModalOpen) return null;

  const projectRoot = dataDir ? dataDir.replace(/\/data$/, "") : "<path-to-canvas-repo>";
  const query = new URLSearchParams();
  if (document?.id && document.id !== "default") query.set("board", document.id);
  if (chosenSession) query.set("focus", chosenSession.name);
  if (agentNameDraft.trim()) query.set("agent", agentNameDraft.trim());
  const qs = query.toString();
  const basePort = orcaContext?.serverPort ?? 4310;
  const hostOrigin =
    inOrca || window.location.protocol === "orca-plugin-frame:"
      ? `http://127.0.0.1:${basePort}`
      : `${window.location.protocol}//${window.location.hostname}:${basePort}`;
  const httpEndpoint = `${hostOrigin}/mcp${qs ? `?${qs}` : ""}`;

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

  const stdioEnv: Record<string, string> = {
    DESIGN_CANVAS_URL: hostOrigin,
  };
  if (chosenSession) stdioEnv.CANVAS_FOCUS = chosenSession.name;
  if (agentNameDraft.trim()) stdioEnv.CANVAS_AGENT = agentNameDraft.trim();

  const stdioBoardId = activeBoardId || (document?.id && document.id !== "default" ? document.id : null);
  const stdioArgs = stdioBoardId
    ? ["--dir", projectRoot, "mcp", "--board", stdioBoardId]
    : ["--dir", projectRoot, "mcp"];

  const stdioConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "pnpm",
          args: stdioArgs,
          env: stdioEnv,
        },
      },
    },
    null,
    2,
  );

  const manifestMcpPort = orcaContext?.manifestMcpPort ?? 4310;
  const hasPortDrift = Boolean(
    orcaContext &&
      (orcaContext.portConflict ||
        (orcaContext.manifestMcpPort && orcaContext.serverPort !== orcaContext.manifestMcpPort)),
  );
  const activeMcpUrl = orcaContext?.mcpUrl ?? httpEndpoint;

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleLaunch = async () => {
    setActionBusy(true);
    setActionSuccess(null);
    const res = await launchOrcaAgent({
      agent: launchAgentKind,
      focusSessionRef: chosenSession?.name,
      prompt: launchPrompt.trim() || undefined,
    });
    setActionBusy(false);
    if (res) {
      setLaunchPrompt("");
      setActionSuccess(`Launched ${launchAgentKind} in Orca terminal ${res.terminalId}`);
    }
  };

  const handleSendBrief = async (terminalId: string) => {
    setActionBusy(true);
    setActionSuccess(null);
    const ok = await sendToOrcaAgent({
      terminalId,
      focusSessionRef: chosenSession?.name,
    });
    setActionBusy(false);
    if (ok) {
      setActionSuccess("Sent canvas focus brief directly to the running agent terminal.");
    }
  };

  const liveAgents = orcaContext?.agents ?? [];

  return (
    <div
      onClick={() => setAgentModalOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs dark:bg-black/65"
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl dark:border-transparent dark:bg-[#1c1d21] dark:shadow-[0_24px_64px_rgba(0,0,0,0.65)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4 dark:border-white/[0.06]">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-slate-900 text-emerald-400 dark:bg-[#2a2d35]">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-[#eceef2]">
                {inOrca ? "Orca Agents & Live MCP" : "Connect AI Agents"}
              </h2>
              <p className="text-xs text-slate-500 dark:text-[#8e93a0]">
                {inOrca
                  ? "design-canvas MCP is automatically injected into Orca agents — launch or drive terminals directly"
                  : "Connect shared or focus-sandboxed agents with live sync & full version history"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAgentModalOpen(false)}
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2a2d35] dark:hover:text-[#eceef2]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap gap-2 border-b border-slate-100 bg-slate-50/70 px-6 py-2.5 dark:border-white/[0.06] dark:bg-[#18191d]">
          {inOrca && (
            <button
              type="button"
              onClick={() => setTab("orca")}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                tab === "orca"
                  ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200 dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none dark:ring-0"
                  : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
              }`}
            >
              <Rocket className="h-3.5 w-3.5 text-indigo-600 dark:text-[#a8aebc]" />
              Orca Agents ({liveAgents.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab("mcp")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === "mcp"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200 dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none dark:ring-0"
                : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
            }`}
          >
            <Plug className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            {inOrca ? "Manual MCP Config" : "MCP Server (Live Sync)"}
          </button>
          <button
            type="button"
            onClick={() => setTab("context")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === "context"
                ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200 dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none dark:ring-0"
                : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
            }`}
          >
            <FileText className="h-3.5 w-3.5 text-indigo-600 dark:text-[#a8aebc]" />
            Copy Markdown Context
          </button>
        </div>

        {/* Scope Selector (shared across tabs) */}
        <div className="border-b border-slate-100 bg-white px-6 py-3 dark:border-white/[0.06] dark:bg-[#1c1d21]">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-[#848996]">
                Focus Session Scope
              </label>
              <select
                value={selectedSessionRef}
                onChange={(e) => setSelectedSessionRef(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs font-medium text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:focus:bg-[#2c2f37]"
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
              <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-[#848996]">
                Agent Name (Attribution)
              </label>
              <input
                value={agentNameDraft}
                onChange={(e) => setAgentNameDraft(e.target.value)}
                placeholder="e.g. claude-hero, codex-pricing"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2] dark:placeholder:text-[#6e7482] dark:focus:bg-[#2c2f37]"
              />
            </div>
          </div>

          {chosenSession && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-[11px] text-slate-700 dark:border-transparent dark:bg-[#23252b] dark:text-[#d5d9e2]">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[chosenSession.color].pill}`}
              >
                {chosenSession.name}
              </span>
              <span className="inline-flex items-center gap-1 font-medium text-slate-600 dark:text-[#b4bac6]">
                <Shield className="h-3 w-3 text-indigo-600 dark:text-[#9aa0ae]" />
                Sandbox: <strong className="text-slate-900 dark:text-[#eceef2]">{chosenSession.restrictionMode}</strong>
              </span>
              {chosenSession.exclusiveWriteLock && (
                <span className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-300">
                  <Lock className="h-3 w-3" />
                  Exclusive Write-Lock
                </span>
              )}
              <span className="text-slate-500 dark:text-[#8e93a0]">
                ({chosenSession.groupIds.length + chosenSession.nodeIds.length} targets)
              </span>
            </div>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {hasPortDrift && orcaContext && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/85 px-4 py-3 text-xs text-amber-900 dark:border-transparent dark:bg-[#272219] dark:text-[#f2d399]">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0">
                  <p className="font-semibold">MCP Port Drift Detected</p>
                  <p className="mt-0.5 text-amber-800 dark:text-[#d8c196]">
                    The static Orca manifest advertises <code>:{manifestMcpPort}</code>, while the live worker is
                    serving on <code>:{orcaContext.serverPort}</code>. Use the active endpoint{" "}
                    <code>{activeMcpUrl}</code> for manual MCP connections.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void copyText("active-mcp-url", activeMcpUrl)}
                className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-amber-900 shadow-2xs hover:bg-amber-100/60 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f5dba7] dark:shadow-none dark:hover:bg-[#413829]"
              >
                {copiedKey === "active-mcp-url" ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Copied URL</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy MCP URL</span>
                  </>
                )}
              </button>
            </div>
          )}

          {tab === "orca" && inOrca ? (
            <>
              {/* Auto-MCP Banner */}
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-200/80 bg-emerald-50/70 px-4 py-3 text-xs text-emerald-900 dark:border-transparent dark:bg-[#1e2623] dark:text-[#d6ece2]">
                <div>
                  <p className="font-semibold">Zero-Config Orca MCP Active</p>
                  <p className="mt-0.5 text-emerald-800 dark:text-[#9ebdb0]">
                    Every agent launched in Orca automatically sees the <code>design-canvas</code> MCP server (
                    <code>{orcaContext?.mcpUrl ?? httpEndpoint}</code>) routed to this workspace&apos;s active board.
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-emerald-600 px-2.5 py-0.5 text-[10px] font-bold text-white dark:bg-emerald-500/20 dark:text-emerald-300">
                  AUTO
                </span>
              </div>

              {actionSuccess && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-medium text-indigo-800 dark:border-transparent dark:bg-[#2a2d36] dark:text-[#e2e5ec]">
                  {actionSuccess}
                </div>
              )}

              {/* Launch New Orca Agent */}
              <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 space-y-3 dark:border-transparent dark:bg-[#23252b]">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-[#eceef2]">
                    Launch New Orca Agent on {chosenSession ? `"${chosenSession.name}"` : "This Board"}
                  </h3>
                  {orcaContext?.workspace && (
                    <span className="text-[11px] text-slate-500 dark:text-[#8e93a0]">
                      {orcaContext.workspace.displayName} ({orcaContext.workspace.branch})
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <select
                    value={launchAgentKind}
                    onChange={(e) => setLaunchAgentKind(e.target.value)}
                    className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
                  >
                    {ORCA_AGENT_CHOICES.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                  <input
                    value={launchPrompt}
                    onChange={(e) => setLaunchPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleLaunch();
                    }}
                    placeholder="Optional instruction (e.g. fix Pin #1 spacing)..."
                    className="sm:col-span-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2] dark:placeholder:text-[#6e7482]"
                  />
                </div>
                <button
                  type="button"
                  disabled={actionBusy || !orcaContext?.workspace}
                  onClick={() => void handleLaunch()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>{actionBusy ? "Launching…" : "Launch Agent in Workspace"}</span>
                </button>
              </div>

              {/* Running Workspace Agents */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-[#eceef2]">
                  Running Orca Agents in Workspace ({liveAgents.length})
                </h3>
                {liveAgents.length === 0 ? (
                  <p className="rounded-2xl border border-dashed border-slate-200 px-4 py-5 text-center text-xs text-slate-500 dark:border-transparent dark:bg-[#23252b] dark:text-[#8e93a0]">
                    No running agent terminals in this workspace yet. Launch one above!
                  </p>
                ) : (
                  <div className="space-y-2">
                    {liveAgents.map((agent, idx) => (
                      <div
                        key={agent.terminalId || `${agent.agent || "agent"}-${idx}`}
                        className="flex items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 dark:border-transparent dark:bg-[#23252b]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-semibold text-slate-900 dark:text-[#eceef2]">
                              {agent.title || agent.agent || "Agent"}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                agent.state === "working"
                                  ? "bg-indigo-100 text-indigo-700 dark:bg-[#323542] dark:text-[#d5d9e2]"
                                  : agent.state === "waiting" || agent.state === "blocked"
                                    ? "bg-amber-100 text-amber-800 dark:bg-[#352e22] dark:text-amber-300"
                                    : "bg-emerald-100 text-emerald-700 dark:bg-[#1e2c26] dark:text-emerald-300"
                              }`}
                            >
                              {agent.state}
                            </span>
                          </div>
                          {agent.task?.title && (
                            <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-[#8e93a0]">{agent.task.title}</p>
                          )}
                        </div>
                        {agent.terminalId && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void focusOrcaTerminal(agent.terminalId!)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer dark:border-transparent dark:bg-[#2d3039] dark:text-[#d5d9e2] dark:hover:bg-[#373b46]"
                            >
                              <Terminal className="h-3 w-3" />
                              Focus
                            </button>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => void handleSendBrief(agent.terminalId!)}
                              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
                            >
                              <Send className="h-3 w-3 text-emerald-400" />
                              Send Focus
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : tab === "mcp" ? (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800 dark:text-[#eceef2]">
                    Option A — Streamable HTTP MCP (Recommended)
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText("http", httpConfigSnippet)}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200 cursor-pointer dark:bg-[#2a2d35] dark:text-[#d5d9e2] dark:hover:bg-[#353944]"
                  >
                    {copiedKey === "http" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" /> Copy JSON
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-2xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100 dark:bg-[#141518]">
                  {httpConfigSnippet}
                </pre>
              </div>

              {!inOrca && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-800 dark:text-[#eceef2]">
                      Option B — Stdio MCP Bridge
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText("stdio", stdioConfigSnippet)}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200 cursor-pointer dark:bg-[#2a2d35] dark:text-[#d5d9e2] dark:hover:bg-[#353944]"
                    >
                      {copiedKey === "stdio" ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" /> Copy JSON
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="overflow-x-auto rounded-2xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100 dark:bg-[#141518]">
                    {stdioConfigSnippet}
                  </pre>
                </div>
              )}

              <div className="rounded-2xl border border-emerald-200/80 bg-emerald-50/70 p-4 text-xs leading-relaxed text-emerald-900 space-y-1.5 dark:border-transparent dark:bg-[#1e2623] dark:text-[#d6ece2]">
                <p className="font-semibold">Available MCP Tools</p>
                <p className="text-emerald-800 dark:text-[#9ebdb0]">
                  <strong>Canvas &amp; Visuals:</strong> <code>list_boards</code>, <code>get_canvas</code>,{" "}
                  <code>inspect_node</code>, <code>inspect_group</code>, <code>add_note</code>,{" "}
                  <code>add_image_from_path</code>, <code>add_video_from_path</code>, <code>add_web_preview</code>,{" "}
                  <code>update_web_preview</code>, <code>patch_web_preview</code>, <code>update_node</code>,{" "}
                  <code>delete_node</code>, <code>create_group</code>, <code>update_group</code>,{" "}
                  <code>delete_group</code>, <code>list_comments</code>, <code>create_comment</code>,{" "}
                  <code>reply_to_comment</code>, <code>set_comment_status</code>.
                </p>
                <p className="text-emerald-800 dark:text-[#9ebdb0]">
                  <strong>Multi-Agent Focus:</strong> <code>list_focus_sessions</code>, <code>get_focus</code>,{" "}
                  <code>create_focus_session</code>, <code>set_focus</code>, <code>claim_focus_session</code>,{" "}
                  <code>delete_focus_session</code>.
                </p>
                <p className="text-emerald-800 dark:text-[#9ebdb0]">
                  <strong>Version History:</strong> <code>list_history</code>, <code>get_version</code>,{" "}
                  <code>compare_versions</code>, <code>create_checkpoint</code>, <code>revert_version</code> (full or surgical).
                </p>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-slate-500 dark:text-[#8e93a0]">
                  {chosenSession
                    ? `Structured brief focused on "${chosenSession.name}".`
                    : "Paste this structured design brief into any AI chat if MCP isn't connected yet."}
                </p>
                <button
                  type="button"
                  onClick={() => void copyText("md", markdown)}
                  disabled={loadingContext}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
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
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs leading-relaxed text-slate-800 dark:border-transparent dark:bg-[#141518] dark:text-[#d5d9e2]">
                {loadingContext ? "Generating context…" : markdown}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
