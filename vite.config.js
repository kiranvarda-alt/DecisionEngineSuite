import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    proxy: {
      ...(mode === "python" ? { "^/api/workspaces(?:/|\\?|$)": `http://127.0.0.1:${process.env.PYTHON_API_PORT || 3002}` } : {}),
      ...(mode === "python" ? { "^/api/applications(?:\\?|$|/\\d+(?:\\?|$))": `http://127.0.0.1:${process.env.PYTHON_API_PORT || 3002}` } : {}),
      ...(mode === "python" ? { "^/api/(?:applications/\\d+/active-rules|rules/\\d+/versions)(?:\\?|$)": `http://127.0.0.1:${process.env.PYTHON_API_PORT || 3002}` } : {}),
      "/api": `http://127.0.0.1:${process.env.API_PORT || 3001}`,
    },
  },
}));