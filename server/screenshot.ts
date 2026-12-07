import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nanoid } from "nanoid";

const execFileAsync = promisify(execFile);

const CANDIDATE_CHROME_PATHS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

export function findChromeExecutable(): string | null {
  for (const candidate of CANDIDATE_CHROME_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface WebScreenshotResult {
  buffer: Buffer;
  width: number;
  height: number;
}

async function runChromeScreenshot(params: {
  chromeBin: string;
  targetUrl: string;
  width: number;
  height: number;
  waitBudgetMs: number;
  timeoutMs: number;
  useSwiftShader: boolean;
}): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-shot-"));
  const outPng = path.join(tmpDir, `${nanoid(8)}.png`);
  const userDataDir = path.join(tmpDir, "profile");

  const gpuFlags = params.useSwiftShader
    ? [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
      ]
    : ["--disable-gpu"];

  try {
    await execFileAsync(
      params.chromeBin,
      [
        "--headless=new",
        ...gpuFlags,
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        `--user-data-dir=${userDataDir}`,
        `--window-size=${params.width},${params.height}`,
        `--virtual-time-budget=${params.waitBudgetMs}`,
        `--screenshot=${outPng}`,
        params.targetUrl,
      ],
      {
        timeout: params.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    if (!fs.existsSync(outPng)) {
      throw new Error("Chrome exited without producing a screenshot");
    }

    return fs.readFileSync(outPng);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function captureWebPreviewScreenshot(params: {
  targetUrl: string;
  width: number;
  height: number;
  timeoutMs?: number;
  waitBudgetMs?: number;
}): Promise<WebScreenshotResult> {
  const parsed = new URL(params.targetUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol for screenshot: ${parsed.protocol}`);
  }

  const chromeBin = findChromeExecutable();
  if (!chromeBin) {
    throw new Error(
      "Local Chrome/Chromium binary not found. Set CHROME_PATH env var to enable live website preview screenshots.",
    );
  }

  const safeW = Math.max(240, Math.min(2560, Math.round(params.width)));
  const safeH = Math.max(200, Math.min(2560, Math.round(params.height)));
  const timeoutMs = params.timeoutMs ?? 18_000;
  const waitBudgetMs = Math.max(400, Math.min(10_000, Math.round(params.waitBudgetMs ?? 2200)));

  try {
    // Prefer SwiftShader software WebGL so WebGL shaders (e.g. Fluted Glass) render accurately into baked PNGs
    const buffer = await runChromeScreenshot({
      chromeBin,
      targetUrl: params.targetUrl,
      width: safeW,
      height: safeH,
      waitBudgetMs,
      timeoutMs,
      useSwiftShader: true,
    });
    return { buffer, width: safeW, height: safeH };
  } catch {
    // Fallback to --disable-gpu if host Chromium rejects SwiftShader flags
    const buffer = await runChromeScreenshot({
      chromeBin,
      targetUrl: params.targetUrl,
      width: safeW,
      height: safeH,
      waitBudgetMs,
      timeoutMs,
      useSwiftShader: false,
    });
    return { buffer, width: safeW, height: safeH };
  }
}
