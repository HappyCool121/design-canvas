import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebPreviewNode } from "../../shared/types";
import {
  attachMurReadyHandshake,
  CROSS_ORIGIN_URL_IFRAME_SANDBOX,
  getPreviewIframePolicy,
  hasTransparentPreviewBg,
  isCanvasOriginUrl,
  isLoopbackCrossOriginUrl,
  isMurEmbedUrl,
  MUR_READY_TIMEOUT_MS,
  RESTRICTED_IFRAME_SANDBOX,
  WebPreviewNodeBody,
} from "./WebPreviewNodeBody";

const originalWindow = (globalThis as { window?: unknown }).window;

function makePreviewNode(source: WebPreviewNode["source"], id = "wp_1"): WebPreviewNode {
  return {
    id,
    type: "web-preview",
    title: "Test Preview",
    description: "",
    x: 0,
    y: 0,
    width: 390,
    height: 844,
    zIndex: 1,
    createdBy: "human",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    source,
    viewportPreset: "mobile",
    viewportWidth: 390,
    viewportHeight: 844,
    revision: 1,
    renderMode: "live",
  };
}

describe("WebPreviewNodeBody — R1 & R3 security, MUR readiness, and transparent bg", () => {
  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("R1: enforces strict fail-closed isCanvasOriginUrl and split sandbox/referrerPolicy", () => {
    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "http://127.0.0.1:4310",
        protocol: "http:",
        port: "4310",
        hostname: "127.0.0.1",
      },
    };

    // 1. Cross-origin loopback URL (MUR on :4320) -> allow-same-origin + allow-modals + referrerPolicy="origin"
    const murUrl = "http://127.0.0.1:4320/embed?source=ws&device=iphone16pro&screen=meet&bg=transparent";
    expect(isCanvasOriginUrl(murUrl, 4310, 4310)).toBe(false);
    expect(isLoopbackCrossOriginUrl(murUrl, 4310, 4310)).toBe(true);
    expect(isMurEmbedUrl(murUrl, 4310, 4310)).toBe(true);
    expect(hasTransparentPreviewBg(murUrl)).toBe(true);
    expect(getPreviewIframePolicy({ kind: "url", url: murUrl }, 4310, 4310)).toEqual({
      sandbox: CROSS_ORIGIN_URL_IFRAME_SANDBOX,
      referrerPolicy: "origin",
      isCrossOriginUrl: true,
      isLoopbackUrl: true,
    });
    expect(CROSS_ORIGIN_URL_IFRAME_SANDBOX).toContain("allow-same-origin");
    expect(CROSS_ORIGIN_URL_IFRAME_SANDBOX).toContain("allow-modals");

    // 2. Cross-origin external HTTPS URL -> allow-same-origin + allow-modals + referrerPolicy="no-referrer"
    const externalUrl = "https://example.com/demo";
    expect(isCanvasOriginUrl(externalUrl, 4310, 4310)).toBe(false);
    expect(isLoopbackCrossOriginUrl(externalUrl, 4310, 4310)).toBe(false);
    expect(isMurEmbedUrl(externalUrl, 4310, 4310)).toBe(false);
    expect(getPreviewIframePolicy({ kind: "url", url: externalUrl }, 4310, 4310)).toEqual({
      sandbox: CROSS_ORIGIN_URL_IFRAME_SANDBOX,
      referrerPolicy: "no-referrer",
      isCrossOriginUrl: true,
      isLoopbackUrl: false,
    });

    // 3. Inline HTML preview NEVER gets allow-same-origin
    const htmlPolicy = getPreviewIframePolicy({ kind: "html", html: "<h1>Hi</h1>" }, 4310, 4310);
    expect(htmlPolicy.sandbox).toBe(RESTRICTED_IFRAME_SANDBOX);
    expect(htmlPolicy.sandbox).not.toContain("allow-same-origin");
    expect(htmlPolicy.referrerPolicy).toBe("no-referrer");

    // 4. Canvas-origin URLs (all loopback aliases, worker/configured/fallback ports) and non-http(s)/unparseable URLs fail closed
    const restrictedUrls = [
      "http://127.0.0.1:4310/",
      "http://localhost:4310/api/boards",
      "http://[::1]:4310/previews/foo",
      "http://127.0.0.1:4311/embed?source=ws", // matches custom serverPort
      "http://localhost:4312/embed?source=ws", // matches custom configuredPort
      "javascript:alert(1)",
      "data:text/html,<h1>xss</h1>",
      "blob:http://127.0.0.1:4320/1234",
      "file:///etc/passwd",
      "/relative/path",
      "",
      "not a valid url",
    ];
    for (const url of restrictedUrls) {
      expect(isCanvasOriginUrl(url, 4311, 4312), `Expected fail-closed for ${url}`).toBe(true);
      const policy = getPreviewIframePolicy({ kind: "url", url }, 4311, 4312);
      expect(policy.sandbox, `Expected restricted sandbox for ${url}`).toBe(RESTRICTED_IFRAME_SANDBOX);
      expect(policy.sandbox).not.toContain("allow-same-origin");
      expect(policy.referrerPolicy).toBe("no-referrer");
    }
  });

  it("R1 & R3: renders MUR iframe with allow-same-origin, referrerPolicy=origin, bg-transparent, and baked snapshot kept visible before mur:ready", () => {
    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "http://127.0.0.1:4310",
        protocol: "http:",
        port: "4310",
        hostname: "127.0.0.1",
        search: "",
      },
    };

    const murNode = makePreviewNode({
      kind: "url",
      url: "http://127.0.0.1:4320/embed?source=ws&device=iphone16pro&screen=meet&bg=transparent",
    });

    const murHtml = renderToStaticMarkup(
      React.createElement(WebPreviewNodeBody, {
        node: murNode,
        interactive: true,
        shouldMountLive: true,
        isNavigating: false,
        snapshotReason: null,
      }),
    );

    expect(murHtml).toContain(`sandbox="${CROSS_ORIGIN_URL_IFRAME_SANDBOX}"`);
    expect(murHtml).toContain('referrerPolicy="origin"');
    expect(murHtml).toContain("bg-transparent");
    expect(murHtml).not.toContain("bg-white");
    // Baked snapshot image is rendered while waiting for mur:ready, and iframe starts opacity-0
    expect(murHtml).toContain("/api/nodes/wp_1/snapshot");
    expect(murHtml).toContain("opacity-0");

    // Inline HTML preview never receives allow-same-origin and uses bg-white
    const inlineNode = makePreviewNode({ kind: "html", html: "<div>hi</div>" }, "wp_html");
    const inlineHtml = renderToStaticMarkup(
      React.createElement(WebPreviewNodeBody, {
        node: inlineNode,
        interactive: false,
        shouldMountLive: true,
        isNavigating: false,
        snapshotReason: null,
      }),
    );
    expect(inlineHtml).toContain(`sandbox="${RESTRICTED_IFRAME_SANDBOX}"`);
    expect(inlineHtml).not.toContain("allow-same-origin");
    expect(inlineHtml).toContain('referrerPolicy="no-referrer"');
    expect(inlineHtml).toContain("bg-white");
  });

  it("R3: attachMurReadyHandshake fires onReady for matching iframe source/origin and triggers 5s timeout fallback otherwise", () => {
    vi.useFakeTimers();

    const listeners = new Set<(event: MessageEvent) => void>();
    const fakeWindow = {
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.add(cb as (event: MessageEvent) => void);
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.delete(cb as (event: MessageEvent) => void);
      },
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;

    const emitMessage = (event: Partial<MessageEvent>) => {
      for (const fn of listeners) {
        fn(event as MessageEvent);
      }
    };

    const iframeWin = { id: "mur-iframe" } as unknown as MessageEventSource;
    const otherWin = { id: "other-iframe" } as unknown as MessageEventSource;

    // Case 1: ignores wrong source / wrong origin, triggers onTimeout after 5s, and recovers if mur:ready arrives later
    const onReady1 = vi.fn();
    const onTimeout1 = vi.fn();
    const dispose1 = attachMurReadyHandshake({
      targetWindow: fakeWindow,
      getIframeWindow: () => iframeWin,
      expectedOrigin: "http://127.0.0.1:4320",
      onReady: onReady1,
      onTimeout: onTimeout1,
    });

    // Wrong source -> ignored
    emitMessage({ source: otherWin, origin: "http://127.0.0.1:4320", data: { type: "mur:ready" } });
    // Wrong origin -> ignored
    emitMessage({ source: iframeWin, origin: "http://127.0.0.1:9999", data: { type: "mur:ready" } });
    // Wrong type -> ignored
    emitMessage({ source: iframeWin, origin: "http://127.0.0.1:4320", data: { type: "mur:route" } });
    expect(onReady1).not.toHaveBeenCalled();
    expect(onTimeout1).not.toHaveBeenCalled();

    // Advance 5 seconds -> timeout fallback triggers
    vi.advanceTimersByTime(MUR_READY_TIMEOUT_MS);
    expect(onTimeout1).toHaveBeenCalledTimes(1);
    expect(onReady1).not.toHaveBeenCalled();

    // Late mur:ready arrives -> still transitions to ready
    emitMessage({ source: iframeWin, origin: "http://127.0.0.1:4320", data: { type: "mur:ready" } });
    expect(onReady1).toHaveBeenCalledTimes(1);
    dispose1();
    expect(listeners.size).toBe(0);

    // Case 2: mur:ready arrives before 5s -> cancels timeout
    const onReady2 = vi.fn();
    const onTimeout2 = vi.fn();
    const dispose2 = attachMurReadyHandshake({
      targetWindow: fakeWindow,
      getIframeWindow: () => iframeWin,
      expectedOrigin: "http://127.0.0.1:4320",
      onReady: onReady2,
      onTimeout: onTimeout2,
    });

    vi.advanceTimersByTime(1000);
    emitMessage({ source: iframeWin, origin: "http://127.0.0.1:4320", data: { type: "mur:ready" } });
    expect(onReady2).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MUR_READY_TIMEOUT_MS);
    expect(onTimeout2).not.toHaveBeenCalled();
    dispose2();
  });
});
