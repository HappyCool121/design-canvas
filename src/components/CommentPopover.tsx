import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, RotateCcw, Send, Trash2, User, X } from "lucide-react";
import type { CanvasNode, CommentAnchor, CommentThread } from "../../shared/types";
import { formatMediaTime } from "../canvas/media";

interface CommentPopoverProps {
  screenX: number;
  screenY: number;
  containerWidth: number;
  containerHeight: number;
  thread?: CommentThread;
  draftAnchor?: CommentAnchor;
  targetNode?: CanvasNode;
  onClose: () => void;
  onSubmitNew?: (body: string) => Promise<void>;
  onReply?: (threadId: string, body: string) => Promise<boolean | void>;
  onToggleStatus?: (threadId: string, nextStatus: "open" | "resolved") => Promise<void>;
  onDelete?: (threadId: string) => Promise<void>;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function CommentPopover({
  screenX,
  screenY,
  containerWidth,
  containerHeight,
  thread,
  draftAnchor,
  targetNode,
  onClose,
  onSubmitNew,
  onReply,
  onToggleStatus,
  onDelete,
}: CommentPopoverProps) {
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [thread?.id, draftAnchor]);

  const popoverW = 320;
  const popoverH = thread ? 340 : 185;
  const margin = 16;

  // Prefer placing to the right of the pin; flip left if near right edge
  let left = screenX + 22;
  if (left + popoverW > containerWidth - margin) {
    left = Math.max(margin, screenX - popoverW - 22);
  }
  let top = screenY - 24;
  if (top + popoverH > containerHeight - margin) {
    top = Math.max(margin, containerHeight - popoverH - margin);
  }
  top = Math.max(72, top);

  const anchor = thread?.anchor ?? draftAnchor;
  const anchorLabel = (() => {
    if (!anchor) return "";
    if (anchor.kind === "canvas-point") {
      return `Canvas (${Math.round(anchor.x)}, ${Math.round(anchor.y)})`;
    }
    const pct = `${Math.round(anchor.nx * 100)}%, ${Math.round(anchor.ny * 100)}%`;
    const tsSuffix = anchor.timestamp !== undefined ? ` · @ ${formatMediaTime(anchor.timestamp)}` : "";
    return targetNode ? `${targetNode.title} · ${pct}${tsSuffix}` : `${pct}${tsSuffix}`;
  })();

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      if (thread && onReply) {
        await onReply(thread.id, trimmed);
      } else if (!thread && onSubmitNew) {
        await onSubmitNew(trimmed);
      }
      setText("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-popover="comment"
      style={{ left, top, width: popoverW }}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      className="absolute z-40 rounded-2xl border border-slate-200/90 bg-white/95 shadow-2xl shadow-slate-900/12 backdrop-blur-md overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5">
        <div className="min-w-0 flex items-center gap-2">
          <span
            className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-bold text-white ${
              thread?.status === "resolved"
                ? "bg-slate-500"
                : thread?.messages[0]?.author === "agent"
                  ? "bg-emerald-600"
                  : "bg-indigo-600"
            }`}
          >
            {thread ? `#${thread.pinNumber}` : "+"}
          </span>
          <span className="truncate text-xs font-medium text-slate-600" title={anchorLabel}>
            {anchorLabel || "New comment"}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {thread && onToggleStatus && (
            <button
              type="button"
              onClick={() =>
                onToggleStatus(thread.id, thread.status === "open" ? "resolved" : "open")
              }
              title={thread.status === "open" ? "Mark resolved" : "Reopen thread"}
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-emerald-600 transition-colors cursor-pointer"
            >
              {thread.status === "open" ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <RotateCcw className="h-4 w-4" />
              )}
            </button>
          )}
          {thread && onDelete && (
            <button
              type="button"
              onClick={() => onDelete(thread.id)}
              title="Delete comment thread"
              className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition-colors cursor-pointer"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="Close"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Existing Messages */}
      {thread && (
        <div className="max-h-56 overflow-y-auto px-3.5 py-2.5 space-y-2.5">
          {thread.messages.map((msg) => {
            const isAgent = msg.author === "agent";
            return (
              <div key={msg.id} className="flex items-start gap-2.5">
                <div
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                    isAgent ? "bg-emerald-100 text-emerald-700" : "bg-indigo-100 text-indigo-700"
                  }`}
                >
                  {isAgent ? <Bot className="h-3.5 w-3.5" /> : <User className="h-3.5 w-3.5" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span
                      className={`text-xs font-semibold ${
                        isAgent ? "text-emerald-700" : "text-slate-800"
                      }`}
                    >
                      {msg.authorName}
                    </span>
                    <span className="text-[10px] text-slate-400">{formatTime(msg.createdAt)}</span>
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-700">
                    {msg.body}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-slate-100 bg-slate-50/70 p-2.5">
        <textarea
          ref={inputRef}
          rows={thread ? 2 : 3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              onClose();
            }
          }}
          placeholder={
            thread
              ? "Reply to thread… (Enter to send)"
              : "Describe what you want here… e.g. 'Use this card shadow & pill radius'"
          }
          className="w-full resize-none rounded-xl border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100"
        />
        <div className="mt-2 flex items-center justify-between">
          <span className="text-[11px] text-slate-400">
            {thread ? "Visible to agent immediately" : "Agent sees pin + exact spot"}
          </span>
          <button
            type="submit"
            disabled={!text.trim() || submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <Send className="h-3 w-3" />
            {thread ? "Reply" : "Pin note"}
          </button>
        </div>
      </form>
    </div>
  );
}
