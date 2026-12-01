import { defineConfig } from "vite";

// `pnpm dev` serves the app with hot reload and sends /api to a running Scope Soup on 4310. SCOPESOUP_API sets another
// target, so `SCOPESOUP_API=http://127.0.0.1:4320 pnpm dev` works with `pnpm demo` and never with a real board.
export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  server: { proxy: { "/api": { target: process.env.SCOPESOUP_API ?? "http://127.0.0.1:4310", changeOrigin: false } } },
});
