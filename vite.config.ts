import path from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const serverPort = Number(process.env.CANVAS_PORT || 4310);
const htmlEntry = process.env.VITE_HTML_ENTRY;

export default defineConfig({
  base: process.env.VITE_BASE || "/",
  plugins: [react(), tailwindcss()],
  build: htmlEntry
    ? {
        rollupOptions: {
          input: path.resolve(process.cwd(), htmlEntry),
        },
      }
    : undefined,
  test: {
    exclude: ["node_modules", "dist", "dist-server", "orca-plugin", "plugin", ".orca"],
  },
  server: {
    port: 5173,
    proxy: {
      "/api": `http://localhost:${serverPort}`,
      "/assets": `http://localhost:${serverPort}`,
      "/previews": `http://localhost:${serverPort}`,
      "/mcp": `http://localhost:${serverPort}`,
      "/ws": {
        target: `ws://localhost:${serverPort}`,
        ws: true,
      },
    },
  },
});
