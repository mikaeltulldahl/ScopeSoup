import { defineConfig } from "vite";

// Two pages: index.html is a project's board, app.html the app's page with a tab per project (src/app/server.ts serves it).
// Assets are addressed relative to the page (`base: "./"`), so a board loads them under the app's /p/<slug>/ as on its own server.
// `pnpm dev` serves the app with hot reload and sends /api to a running Scope Soup on 4310 (`scopesoup start` with SCOPESOUP_PORT=4310). SCOPESOUP_API sets another
// target, so `SCOPESOUP_API=http://127.0.0.1:4320 pnpm dev` works with `pnpm demo` and never with a real board.
export default defineConfig({
  base: "./",
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", rollupOptions: { input: { index: "index.html", app: "app.html" } } },
  server: { proxy: { "/api": { target: process.env.SCOPESOUP_API ?? "http://127.0.0.1:4310", changeOrigin: false } } },
});
