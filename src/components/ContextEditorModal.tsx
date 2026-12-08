import { useEffect, useRef, useState } from "react";
import { Check, FileText, FolderOpen, X } from "lucide-react";
import { useCanvasStore } from "../store/useCanvasStore";

export function ContextEditorModal() {
  const {
    document,
    contextEditorTarget,
    setContextEditorTarget,
    updateNodeLocal,
    persistNodePatch,
    updateGroupLocal,
    persistGroupPatch,
  } = useCanvasStore();

  const targetNode =
    contextEditorTarget?.kind === "node"
      ? document?.nodes.find((n) => n.id === contextEditorTarget.id) ?? null
      : null;

  const targetGroup =
    contextEditorTarget?.kind === "group"
      ? document?.groups.find((g) => g.id === contextEditorTarget.id) ?? null
      : null;

  const activeItem = targetNode ?? targetGroup;
  const isGroup = Boolean(targetGroup);
  const targetKey = contextEditorTarget ? `${contextEditorTarget.kind}:${contextEditorTarget.id}` : null;

  const [draft, setDraft] = useState("");
  const lastTargetKeyRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (targetKey !== lastTargetKeyRef.current) {
      lastTargetKeyRef.current = targetKey;
      dirtyRef.current = false;
      setDraft(activeItem?.description ?? "");
      return;
    }
    if (!dirtyRef.current) {
      setDraft(activeItem?.description ?? "");
    }
  }, [targetKey, activeItem?.description]);

  if (!activeItem || !contextEditorTarget) return null;

  const saveAndClose = () => {
    dirtyRef.current = false;
    if (draft !== activeItem.description) {
      if (targetGroup) {
        updateGroupLocal(targetGroup.id, { description: draft });
        void persistGroupPatch(targetGroup.id, { description: draft });
      } else if (targetNode) {
        updateNodeLocal(targetNode.id, { description: draft });
        void persistNodePatch(targetNode.id, { description: draft });
      }
    }
    setContextEditorTarget(null);
  };

  return (
    <div
      onClick={saveAndClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl ${
                isGroup ? "bg-violet-50 text-violet-600" : "bg-indigo-50 text-indigo-600"
              }`}
            >
              {isGroup ? <FolderOpen className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-slate-900">
                {isGroup ? "Group Context" : "Context"} — {activeItem.title}
              </h2>
              <p className="text-xs text-slate-500">
                {isGroup
                  ? "Shared context sent to AI agents so all items inside this bounding box are interpreted together"
                  : "Shared directly with the AI agent whenever it reads or inspects this item"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={saveAndClose}
            title="Save and close"
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 p-6">
          <textarea
            autoFocus
            rows={11}
            value={draft}
            onChange={(e) => {
              dirtyRef.current = true;
              setDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                saveAndClose();
              } else if (e.key === "Escape") {
                e.preventDefault();
                saveAndClose();
              }
            }}
            placeholder={
              isGroup
                ? "Describe how all items in this group relate — e.g. 'These 3 screens form the dark-mode onboarding flow; match spacing & glass tokens across them.'"
                : "Write detailed design notes, layout instructions, copy changes, or constraints for the agent…"
            }
            className="w-full resize-y rounded-2xl border border-slate-200 bg-slate-50/70 p-4 text-sm leading-relaxed text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-100"
          />
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/70 px-6 py-3.5">
          <span className="text-xs text-slate-400">
            {draft.length} chars ·{" "}
            <kbd className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 ring-1 ring-slate-200">
              ⌘↵
            </kbd>{" "}
            to save &amp; close
          </span>
          <button
            type="button"
            onClick={saveAndClose}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 cursor-pointer"
          >
            <Check className="h-3.5 w-3.5" />
            <span>Save &amp; Close</span>
          </button>
        </div>
      </div>
    </div>
  );
}
