import { ExternalLink, Pause, Play, Repeat, Volume2, VolumeX } from "lucide-react";
import type { CommentThread, VideoNode } from "../../shared/types";
import { openExternalOrSave } from "../api/assetCache";
import { formatMediaTime } from "../canvas/media";

interface VideoTransportBarProps {
  node: VideoNode;
  threads: CommentThread[];
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onTogglePlay: () => void;
  onSeek: (time: number) => void;
  onToggleMute: () => void;
  onToggleLoop: () => void;
  onPinClick: (threadId: string) => void;
}

export function VideoTransportBar({
  node,
  threads,
  isPlaying,
  currentTime,
  duration,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onToggleLoop,
  onPinClick,
}: VideoTransportBarProps) {
  const effectiveDuration = duration > 0 ? duration : node.duration > 0 ? node.duration : 0;
  const muted = node.muted ?? true;
  const loop = node.loop ?? true;
  const isCompact = node.width < 340;

  const timestampedPins =
    effectiveDuration > 0
      ? threads.filter(
          (t) =>
            t.anchor.kind === "node-point" &&
            t.anchor.timestamp !== undefined &&
            t.anchor.timestamp >= 0,
        )
      : [];

  return (
    <div
      data-video-controls={node.id}
      onPointerDown={(e) => e.stopPropagation()}
      className="canvas-heavy-chrome mt-1.5 flex items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white/95 px-2 py-1.5 shadow-xs backdrop-blur-xs dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_18px_rgba(0,0,0,0.4)]"
    >
      {/* Play / Pause */}
      <button
        type="button"
        onClick={onTogglePlay}
        title={isPlaying ? "Pause video" : "Play video"}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white hover:bg-indigo-600 transition-colors cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
      >
        {isPlaying ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3 translate-x-[0.5px]" />}
      </button>

      {/* Time Readout */}
      <span className="shrink-0 font-mono text-[10px] font-medium tabular-nums text-slate-500 dark:text-[#9ea4b2]">
        {formatMediaTime(currentTime)}
        {!isCompact && effectiveDuration > 0 ? ` / ${formatMediaTime(effectiveDuration)}` : ""}
      </span>

      {/* Timeline Scrubber + Comment Pin Markers */}
      <div className="relative flex min-w-0 flex-1 items-center">
        <input
          type="range"
          min={0}
          max={effectiveDuration > 0 ? effectiveDuration : 1}
          step={0.05}
          value={Math.min(currentTime, effectiveDuration > 0 ? effectiveDuration : 1)}
          disabled={effectiveDuration <= 0}
          onChange={(e) => onSeek(Number(e.target.value))}
          aria-label="Seek video timeline"
          className="h-1.5 w-full accent-indigo-600 cursor-pointer disabled:opacity-40 dark:accent-[#a8aebc]"
        />
        {timestampedPins.map((thread) => {
          if (thread.anchor.kind !== "node-point" || thread.anchor.timestamp === undefined) return null;
          const pct = Math.max(0, Math.min(100, (thread.anchor.timestamp / effectiveDuration) * 100));
          return (
            <button
              key={thread.id}
              type="button"
              onClick={() => {
                onSeek(thread.anchor.kind === "node-point" ? (thread.anchor.timestamp ?? 0) : 0);
                onPinClick(thread.id);
              }}
              style={{ left: `${pct}%` }}
              title={`Pin #${thread.pinNumber} @ ${formatMediaTime(thread.anchor.timestamp)}`}
              className="absolute -top-1.5 h-2 w-2 -translate-x-1/2 rounded-full bg-indigo-600 ring-2 ring-white hover:scale-125 transition-transform cursor-pointer dark:bg-[#e5e7eb] dark:ring-[#1e2025]"
            />
          );
        })}
      </div>

      {/* Mute / Unmute */}
      <button
        type="button"
        onClick={onToggleMute}
        title={muted ? "Unmute video" : "Mute video"}
        className={`rounded-lg p-1 transition-colors cursor-pointer ${
          muted
            ? "bg-slate-100 text-slate-400 hover:bg-slate-200/80 hover:text-slate-700 dark:bg-[#262830] dark:text-[#848996] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
            : "bg-indigo-50 text-indigo-600 hover:bg-indigo-100 dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
        }`}
      >
        {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
      </button>

      {/* Loop Toggle */}
      <button
        type="button"
        onClick={onToggleLoop}
        title={loop ? "Loop enabled — click to disable" : "Loop disabled — click to enable"}
        className={`rounded-lg p-1 transition-colors cursor-pointer ${
          loop
            ? "bg-indigo-50 text-indigo-600 hover:bg-indigo-100 dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
            : "bg-slate-100 text-slate-400 hover:bg-slate-200/80 hover:text-slate-700 dark:bg-[#262830] dark:text-[#848996] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
        }`}
      >
        <Repeat className="h-3 w-3" />
      </button>

      {/* Open / Save Video */}
      {!isCompact && (
        <button
          type="button"
          onClick={() => void openExternalOrSave(node.assetUrl, node.filename)}
          title="Open or save video file"
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2c2f37] dark:hover:text-[#eceef2]"
        >
          <ExternalLink className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}
