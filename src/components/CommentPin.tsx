import { Check, Sparkles } from "lucide-react";
import type { CommentThread } from "../../shared/types";

interface CommentPinProps {
  thread: CommentThread;
  active: boolean;
  zoom: number;
  onClick: (e: React.MouseEvent) => void;
}

export function CommentPin({ thread, active, zoom, onClick }: CommentPinProps) {
  const isResolved = thread.status === "resolved";
  const firstAuthor = thread.messages[0]?.author;
  const hasAgentReply = thread.messages.some((m) => m.author === "agent");
  const isAgentPin = firstAuthor === "agent";

  // Keep pins crisp & readable across zoom levels
  const inverseScale = Math.max(0.65, Math.min(1.65, 1 / zoom));

  const bgClass = isResolved
    ? "bg-slate-500 hover:bg-slate-600"
    : isAgentPin
      ? "bg-emerald-600 hover:bg-emerald-700"
      : "bg-indigo-600 hover:bg-indigo-700";

  const ringClass = active
    ? isAgentPin
      ? "ring-4 ring-emerald-400/50 scale-110"
      : "ring-4 ring-indigo-400/50 scale-110"
    : "ring-2 ring-white shadow-md hover:scale-110";

  return (
    <button
      type="button"
      data-pin-id={thread.id}
      onClick={onClick}
      onPointerDown={(e) => e.stopPropagation()}
      title={`#${thread.pinNumber}: ${thread.messages[0]?.body ?? ""}`}
      style={{
        transform: `translate(-50%, -50%) scale(${inverseScale})`,
      }}
      className={`group relative flex h-7 min-w-7 items-center justify-center rounded-full px-1.5 text-xs font-bold text-white transition-transform cursor-pointer select-none ${bgClass} ${ringClass}`}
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
          className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-500 ring-2 ring-white"
          title="Agent participated in this thread"
        >
          <Sparkles className="h-2 w-2 text-white" />
        </span>
      )}
    </button>
  );
}
