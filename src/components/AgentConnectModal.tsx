import { useEffect, useState } from "react";
import { Bot, Check, Copy, FileText, Plug, X } from "lucide-react";
import { useCanvasStore } from "../store/useCanvasStore";
import { fetchExportContext } from "../api/client";

export function AgentConnectModal() {
  const { agentModalOpen, setAgentModalOpen } = useCanvasStore();
  const [tab, setTab] = useState<"mcp" | "context">("mcp");
  const [markdown, setMarkdown] = useState<string>("");
  const [dataDir, setDataDir] = useState<string>("");
  const [loadingContext, setLoadingContext] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!agentModalOpen) return;
    setLoadingContext(true);
    fetchExportContext()
      .then((res) => {
        setMarkdown(res.markdown);
        setDataDir(res.dataDir);
      })
      .catch(() => {
        setMarkdown("Failed to load canvas context.");
      })
      .finally(() => setLoadingContext(false));
  }, [agentModalOpen]);

  if (!agentModalOpen) return null;

  const projectRoot = dataDir ? dataDir.replace(/\/data$/, "") : "<path-to-canvas-repo>";
  const httpEndpoint = `${window.location.protocol}//${window.location.hostname}:4310/mcp`;

  const httpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        "design-canvas": {
          url: httpEndpoint,
        },
      },
    },
    null,
    2,
  );

  const stdioConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        "design-canvas": {
          command: "pnpm",
          args: ["--dir", projectRoot, "mcp"],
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
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-slate-900 text-emerald-400">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900">Connect an AI Agent</h2>
              <p className="text-xs text-slate-500">
                Let your agent inspect pin-annotated images, reply to threads, and edit live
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

              <div className="rounded-2xl border border-emerald-200/80 bg-emerald-50/70 p-4 text-xs leading-relaxed text-emerald-900">
                <p className="font-semibold">Available MCP Tools</p>
                <p className="mt-1 text-emerald-800">
                  <code>get_canvas</code>, <code>inspect_node</code> (returns pin-annotated images &amp; live Chrome screenshots of web previews),{" "}
                  <code>list_comments</code>, <code>create_comment</code>, <code>reply_to_comment</code>,{" "}
                  <code>set_comment_status</code>, <code>add_note</code>, <code>add_image_from_path</code>,{" "}
                  <code>add_web_preview</code>, <code>update_web_preview</code>, and <code>update_node</code>.
                </p>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-slate-500">
                  Paste this structured design brief into any AI chat if MCP isn&apos;t connected yet.
                </p>
                <button
                  type="button"
                  onClick={() => void copyText("md", markdown)}
                  disabled={loadingContext}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                >
                  {copiedKey === "md" ? (
                    <>
                      <Check className="h-3.5 w-3.5" /> Copied!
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
