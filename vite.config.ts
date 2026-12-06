import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const serverPort = Number(process.env.CANVAS_PORT || 4310);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  test: {
    exclude: ["node_modules", "dist", "dist-server"],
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
