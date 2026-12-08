import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OrcaBrowserTabResult {
  ok: boolean;
  reused?: boolean;
  pageId?: string | null;
  url: string;
  reason?: "browser_use_disabled" | "cli_unavailable" | "failed";
  message?: string;
}

interface OrcaCliResponse {
  ok?: boolean;
  result?: {
    tabs?: Array<{
      browserPageId?: string;
      url?: string;
      index?: number;
    }>;
    browserPageId?: string;
    pageId?: string;
  };
  error?: {
    code?: string;
    message?: string;
  };
}

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim();
  if (fromEnv) return fromEnv;
  if (process.env.ORCA_DEV_REPO_ROOT) return "orca-dev";
  return "orca";
}

async function runOrcaCliJson(args: string[], timeoutMs = 4500): Promise<OrcaCliResponse> {
  const bin = resolveOrcaExecutable();
  try {
    const { stdout } = await execFileAsync(bin, [...args, "--json"], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout) as OrcaCliResponse;
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string; code?: string };
    if (execErr.stdout) {
      try {
        return JSON.parse(execErr.stdout) as OrcaCliResponse;
      } catch {
        // Fall through
      }
    }
    return {
      ok: false,
      error: {
        code: execErr.code === "ENOENT" ? "cli_unavailable" : "failed",
        message: execErr.stderr?.trim() || execErr.message || "Failed to execute orca CLI",
      },
    };
  }
}

export function buildWorktreeSelector(workspacePath?: string | null): string {
  if (workspacePath && workspacePath.trim()) {
    return `path:${workspacePath.trim()}`;
  }
  return "active";
}

export async function probeBrowserUseAvailability(workspacePath?: string | null): Promise<{
  available: boolean;
  reason?: string | null;
}> {
  const selector = buildWorktreeSelector(workspacePath);
  const res = await runOrcaCliJson(["tab", "list", "--worktree", selector], 2500);
  if (res.ok) {
    return { available: true, reason: null };
  }
  if (res.error?.code === "browser_use_disabled") {
    return {
      available: false,
      reason: res.error.message || "Enable Settings → Browser → Agent Browser Use to open tabs in Orca.",
    };
  }
  return {
    available: false,
    reason: res.error?.message || "Orca Embedded Browser CLI unavailable.",
  };
}

export function matchesOrcaCanvasTabUrl(
  tabUrl: string | undefined,
  targetUrl: string,
  boardId: string,
): boolean {
  if (!tabUrl) return false;
  try {
    const parsedTab = new URL(tabUrl);
    const parsedTarget = new URL(targetUrl);
    if (parsedTab.origin !== parsedTarget.origin) return false;
    const normPath = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
    if (normPath(parsedTab.pathname) !== normPath(parsedTarget.pathname)) return false;
    const tabBoard = parsedTab.searchParams.get("board")?.trim() || "";
    const targetBoard = (parsedTarget.searchParams.get("board")?.trim() || boardId).trim();
    return Boolean(tabBoard) && tabBoard === targetBoard;
  } catch {
    return false;
  }
}

function urlHasBootstrapTicket(url: string): boolean {
  try {
    return Boolean(new URL(url).searchParams.get("bootstrap")?.trim());
  } catch {
    return false;
  }
}

/**
 * Opens or focuses a Design Canvas tab in Orca's Embedded Browser for the given worktree.
 * Reuses an existing tab matching the exact parsed origin, pathname, and canonical boardId.
 * When `url` carries a fresh `bootstrap=` ticket (e.g. after startup or worker restart),
 * navigates the matching tab to `url` (or falls back to opening a fresh tab) so surviving
 * tabs always pick up the new authenticated session cookie and bridge token.
 */
export async function openOrFocusOrcaBrowserTab(params: {
  url: string;
  originPrefix: string;
  boardId: string;
  workspacePath?: string | null;
}): Promise<OrcaBrowserTabResult> {
  const selector = buildWorktreeSelector(params.workspacePath);
  const listRes = await runOrcaCliJson(["tab", "list", "--worktree", selector], 4000);

  if (!listRes.ok) {
    if (listRes.error?.code === "browser_use_disabled") {
      return {
        ok: false,
        url: params.url,
        reason: "browser_use_disabled",
        message: listRes.error.message || "Agent Browser Use is turned off in Settings → Browser.",
      };
    }
    if (listRes.error?.code === "cli_unavailable") {
      return {
        ok: false,
        url: params.url,
        reason: "cli_unavailable",
        message: listRes.error.message,
      };
    }
  }

  const tabs = listRes.result?.tabs ?? [];
  const matchingTab = tabs.find((tab) => matchesOrcaCanvasTabUrl(tab.url, params.url, params.boardId));
  const requiresBootstrapNavigation = urlHasBootstrapTicket(params.url);

  if (matchingTab?.browserPageId) {
    const switchRes = await runOrcaCliJson([
      "tab",
      "switch",
      "--page",
      matchingTab.browserPageId,
      "--worktree",
      selector,
      "--focus",
    ]);
    if (switchRes.ok) {
      if (!requiresBootstrapNavigation) {
        return {
          ok: true,
          reused: true,
          pageId: matchingTab.browserPageId,
          url: params.url,
        };
      }
      const gotoRes = await runOrcaCliJson([
        "goto",
        "--url",
        params.url,
        "--page",
        matchingTab.browserPageId,
        "--worktree",
        selector,
      ]);
      if (gotoRes.ok) {
        return {
          ok: true,
          reused: true,
          pageId: matchingTab.browserPageId,
          url: params.url,
        };
      }
      if (gotoRes.error?.code === "browser_use_disabled") {
        return {
          ok: false,
          url: params.url,
          reason: "browser_use_disabled",
          message: gotoRes.error.message || "Agent Browser Use is turned off in Settings → Browser.",
        };
      }
      // If navigating the surviving tab failed or is unsupported, fall through to open a fresh authenticated tab
    }
  }

  const createRes = await runOrcaCliJson([
    "tab",
    "create",
    "--url",
    params.url,
    "--worktree",
    selector,
    "--focus",
  ]);
  if (createRes.ok) {
    return {
      ok: true,
      reused: false,
      pageId: createRes.result?.browserPageId ?? createRes.result?.pageId ?? null,
      url: params.url,
    };
  }

  return {
    ok: false,
    url: params.url,
    reason: createRes.error?.code === "browser_use_disabled" ? "browser_use_disabled" : "failed",
    message: createRes.error?.message || "Failed to open Orca browser tab",
  };
}
