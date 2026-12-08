import { createCanvasApp } from "./app.js";

const PORT = Number(process.env.CANVAS_PORT || 4310);

const { httpServer, store } = createCanvasApp();

httpServer.listen(PORT, "127.0.0.1", () => {
  console.log(`[design-canvas] Server running at http://127.0.0.1:${PORT}`);
  console.log(`[design-canvas] MCP Streamable HTTP endpoint: http://127.0.0.1:${PORT}/mcp`);
  console.log(`[design-canvas] Local data directory: ${store.dataDir}`);
});
