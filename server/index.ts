import { createCanvasApp } from "./app.js";

const PORT = Number(process.env.CANVAS_PORT || 4310);

const { httpServer, store } = createCanvasApp();

httpServer.listen(PORT, () => {
  console.log(`[design-canvas] Server running at http://localhost:${PORT}`);
  console.log(`[design-canvas] MCP Streamable HTTP endpoint: http://localhost:${PORT}/mcp`);
  console.log(`[design-canvas] Local data directory: ${store.dataDir}`);
});
