import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, FileText, FolderOpen, X } from "lucide-react";
import { useCanvasStore } from "../store/useCanvasStore";

export function ContextEditorModal() {
  const {
    document,
    contextEditorTarget,
    setContextEditorTarget,
    persistNodePatch,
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
  const targetKey = contextEditorTarget
    ? `${document?.id ?? "default"}:${contextEditorTarget.kind}:${contextEditorTarget.id}`
    : null;

  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const lastTargetKeyRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const editStartVersionRef = useRef<number | undefined>(undefined);
  const editGenRef = useRef(0);

  useEffect(() => {
    if (targetKey !== lastTargetKeyRef.current) {
      lastTargetKeyRef.current = targetKey;
      dirtyRef.current = false;
      editStartVersionRef.current = targetKey ? document?.currentVersion : undefined;
      setSaving(false);
      setSaveError(null);
      setDraft(activeItem?.description ?? "");
      return;
    }
    if (!dirtyRef.current) {
      editStartVersionRef.current = document?.currentVersion;
      setDraft(activeItem?.description ?? "");
    }
  }, [targetKey, activeItem?.description, document?.currentVersion]);

  if (!activeItem || !contextEditorTarget) return null;

  const discardAndClose = () => {
    dirtyRef.current = false;
    editStartVersionRef.current = undefined;
    setSaveError(null);
    setSaving(false);
    setContextEditorTarget(null);
  };

  const reloadLatest = () => {
    dirtyRef.current = false;
    editStartVersionRef.current =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    setSaveError(null);
    setDraft(activeItem.description ?? "");
  };

  const saveAndClose = async (options?: { forceLatest?: boolean }) => {
    if (saving) return;
    if (draft === activeItem.description) {
      dirtyRef.current = false;
      editStartVersionRef.current = undefined;
      setSaveError(null);
      setContextEditorTarget(null);
      return;
    }

    const currentTargetKey = targetKey;
    const commitGen = editGenRef.current;
    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    const expectedVersion = options?.forceLatest
      ? latestVersion
      : (editStartVersionRef.current ?? latestVersion);

    setSaving(true);
    setSaveError(null);

    let ok = false;
    try {
      if (targetGroup) {
        ok = await persistGroupPatch(targetGroup.id, {
          description: draft,
          expectedVersion,
        });
      } else if (targetNode) {
        ok = await persistNodePatch(targetNode.id, {
          description: draft,
          expectedVersion,
        });
      }
    } finally {
      setSaving(false);
    }

    if (lastTargetKeyRef.current !== currentTargetKey) return;

    if (ok) {
      if (editGenRef.current === commitGen) {
        dirtyRef.current = false;
        editStartVersionRef.current = undefined;
        setSaveError(null);
        setContextEditorTarget(null);
      } else {
        editStartVersionRef.current =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        setSaveError(null);
      }
    } else {
      dirtyRef.current = true;
      const storeErr = useCanvasStore.getState().errorMessage;
      setSaveError(
        storeErr ||
          "Could not save context — a newer edit arrived while you were typing. Your draft is preserved.",
      );
    }
  };

  return (
    <div
      onClick={() => void saveAndClose()}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-xs dark:bg-black/65"
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-2xl dark:border-transparent dark:bg-[#1c1d21] dark:shadow-[0_24px_64px_rgba(0,0,0,0.65)]"
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4 dark:border-white/[0.06]">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl ${
                isGroup
                  ? "bg-violet-50 text-violet-600 dark:bg-[#2a2d35] dark:text-[#d5d9e2]"
                  : "bg-indigo-50 text-indigo-600 dark:bg-[#2a2d35] dark:text-[#d5d9e2]"
              }`}
            >
              {isGroup ? <FolderOpen className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-slate-900 dark:text-[#eceef2]">
                {isGroup ? "Group Context" : "Context"} — {activeItem.title}
              </h2>
              <p className="text-xs text-slate-500 dark:text-[#8e93a0]">
                {isGroup
                  ? "Shared context sent to AI agents so all items inside this bounding box are interpreted together"
                  : "Shared directly with the AI agent whenever it reads or inspects this item"}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => void saveAndClose()}
            title="Save and close"
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2a2d35] dark:hover:text-[#eceef2]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-3 p-6">
          <textarea
            autoFocus
            rows={11}
            value={draft}
            onChange={(e) => {
              if (!dirtyRef.current && editStartVersionRef.current === undefined) {
                editStartVersionRef.current = document?.currentVersion;
              }
              dirtyRef.current = true;
              editGenRef.current += 1;
              setDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void saveAndClose();
              } else if (e.key === "Escape") {
                e.preventDefault();
                void saveAndClose();
              }
            }}
            placeholder={
              isGroup
                ? "Describe how all items in this group relate — e.g. 'These 3 screens form the dark-mode onboarding flow; match spacing & glass tokens across them.'"
                : "Write detailed design notes, layout instructions, copy changes, or constraints for the agent…"
            }
            className="w-full resize-y rounded-2xl border border-slate-200 bg-slate-50/70 p-4 text-sm leading-relaxed text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-100 dark:border-transparent dark:bg-[#15161a] dark:text-[#eceef2] dark:placeholder:text-[#6e7482] dark:focus:bg-[#18191e] dark:focus:ring-0"
          />

          {saveError && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-transparent dark:bg-[#272219] dark:text-[#f2d399]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="min-w-0 flex-1 leading-relaxed">{saveError}</span>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={reloadLatest}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-300/80 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100/60 disabled:opacity-50 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f5dba7] dark:hover:bg-[#413829]"
                >
                  <span>Reload Latest</span>
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void saveAndClose({ forceLatest: true })}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700 disabled:opacity-50 cursor-pointer dark:bg-[#4c3f28] dark:text-[#fde68a] dark:hover:bg-[#5c4c30]"
                >
                  <span>Force Save</span>
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 px-6 py-3.5 dark:border-white/[0.06] dark:bg-[#18191d]">
          <span className="text-xs text-slate-400 dark:text-[#848996]">
            {draft.length} chars ·{" "}
            <kbd className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 ring-1 ring-slate-200 dark:bg-[#2a2d35] dark:text-[#d5d9e2] dark:ring-0">
              ⌘↵
            </kbd>{" "}
            to save &amp; close
          </span>
          <div className="flex items-center gap-2">
            {saveError && (
              <button
                type="button"
                disabled={saving}
                onClick={discardAndClose}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50 cursor-pointer dark:border-transparent dark:bg-[#26282f] dark:text-[#d5d9e2] dark:hover:bg-[#31343e]"
              >
                <span>Discard &amp; Close</span>
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveAndClose()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
            >
              <Check className="h-3.5 w-3.5" />
              <span>{saving ? "Saving…" : "Save & Close"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
