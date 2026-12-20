import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { CHAT_BASE } from "./workspace.js";

export default defineConfig({
  base: CHAT_BASE,
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      [CHAT_BASE + "api/"]: {
        target: "http://127.0.0.1:3000",
        rewrite: (path) => "/" + path.slice(CHAT_BASE.length),
      },
    },
  },
  build: {
    sourcemap: false,
  },
});
