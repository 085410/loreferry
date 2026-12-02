import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Dialog and Select ship separate versions of these stateful primitives.
  // One shared focus/layer stack lets a portalled menu take focus inside a modal.
  resolve: {
    dedupe: [
      "@radix-ui/react-focus-scope",
      "@radix-ui/react-dismissable-layer",
      "@radix-ui/react-focus-guards",
    ],
  },
  oxc: { jsx: { runtime: "automatic" } },
  build: { outDir: "../dist/client", emptyOutDir: true, sourcemap: false },
  server: {
    host: "0.0.0.0",
    port: 4290,
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:4280" },
  },
});
