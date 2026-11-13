import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri expects a fixed dev server port and host.
// `vite build --mode vscode` emits the webview bundle for the VS Code extension.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  ...(mode === "vscode"
    ? {
        base: "./",
        build: {
          outDir: "extension/media",
          emptyOutDir: true,
          chunkSizeWarningLimit: 2000,
          rollupOptions: { output: { entryFileNames: "assets/index.js", assetFileNames: "assets/[name][extname]" } },
        },
      }
    : {}),
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      // Don't watch the Rust backend folder.
      ignored: ["**/src-tauri/**"],
    },
  },
}));
