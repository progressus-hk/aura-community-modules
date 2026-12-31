/**
 * Full Vite build configuration for compiling Crystal's `@repo/product` +
 * `@repo/render-core` (WebGL2/Skia WASM) into an installable Aura Code Module
 * `dist/` bundle.
 *
 * Requires `packages/crystal-design/upstream` to be initialized with its pnpm
 * workspace installed and `render_core.wasm` built (`pnpm build:wasm`).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.dirname(fileURLToPath(import.meta.url));
const upstreamRoot = path.resolve(pkgRoot, "upstream");

export async function createFullViteConfig() {
  const { defineConfig } = await import(
    path.join(upstreamRoot, "apps/web/node_modules/vite/dist/node/index.js")
  );
  const react = (
    await import(
      path.join(
        upstreamRoot,
        "apps/web/node_modules/@vitejs/plugin-react/dist/index.mjs",
      )
    )
  ).default;
  const tailwindcss = (
    await import(
      path.join(
        upstreamRoot,
        "apps/web/node_modules/@tailwindcss/vite/dist/index.mjs",
      )
    )
  ).default;
  const { viteExtensions } = await import(
    path.join(
      upstreamRoot,
      "packages/tooling/platform-resolution/src/index.ts",
    )
  );

  return defineConfig({
    root: pkgRoot,
    base: "./",
    resolve: {
      dedupe: ["react", "react-dom"],
      alias: {
        "@": path.resolve(upstreamRoot, "packages/client/product/src"),
        "@repo/render-core": path.resolve(
          upstreamRoot,
          "packages/render-core",
        ),
      },
      extensions: viteExtensions({ host: "web" }),
    },
    plugins: [tailwindcss(), react()],
    worker: {
      format: "es",
    },
    build: {
      outDir: path.resolve(pkgRoot, "dist"),
      emptyOutDir: false,
      rollupOptions: {
        input: path.resolve(pkgRoot, "src/ui/full/crystal-full-entry.tsx"),
        external: ["@aura/app-sdk"],
        output: {
          entryFileNames: "ui.js",
          assetFileNames: (assetInfo: { name?: string }) =>
            assetInfo.name?.endsWith(".css") ? "ui.css" : "assets/[name]-[hash][extname]",
          chunkFileNames: "chunks/[name]-[hash].js",
        },
      },
    },
  });
}
