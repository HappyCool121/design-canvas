import { memo } from "react";
import { Check } from "lucide-react";
import type { CommentThread } from "../../shared/types";

interface CommentPinProps {
  thread: CommentThread;
  active: boolean;
  onClick: (e: React.MouseEvent) => void;
}

export const CommentPin = memo(function CommentPin({ thread, active, onClick }: CommentPinProps) {
  const isResolved = thread.status === "resolved";
  const firstAuthor = thread.messages[0]?.author;
  const hasAgentReply = thread.messages.some((m) => m.author === "agent");
  const isAgentPin = firstAuthor === "agent";

  const bgClass = isResolved
    ? "bg-slate-500 hover:bg-slate-600"
    : isAgentPin
      ? "bg-emerald-600 hover:bg-emerald-700"
      : "bg-indigo-600 hover:bg-indigo-700";

  const ringClass = active
    ? isAgentPin
      ? "ring-4 ring-emerald-400/50"
      : "ring-4 ring-indigo-400/50"
    : "ring-2 ring-white shadow-md";

  return (
    <button
      type="button"
      data-pin-id={thread.id}
      onClick={onClick}
      onPointerDown={(e) => e.stopPropagation()}
      title={`#${thread.pinNumber}: ${thread.messages[0]?.body ?? ""}`}
      style={{
        transform: `translate(-50%, -50%) scale(var(--canvas-pin-scale, 1))`,
      }}
      className={`group relative flex h-7 min-w-7 items-center justify-center rounded-full px-1.5 text-xs font-bold text-white transition-shadow cursor-pointer select-none ${bgClass} ${ringClass}`}
    >
      {isResolved ? (
        <span className="flex items-center gap-0.5">
          <Check className="h-3 w-3 stroke-[2.5]" />
          <span>{thread.pinNumber}</span>
        </span>
      ) : (
        <span>{thread.pinNumber}</span>
      )}

      {!isResolved && hasAgentReply && (
        <span
          className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white"
          title="Agent participated in this thread"
        />
      )}
    </button>
  );
});
