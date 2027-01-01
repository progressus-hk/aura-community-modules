/**
 * Full Vite configuration for bundling Crystal's `@repo/product` +
 * `@repo/render-core` (WebGL2/Skia WASM) into `packages/crystal-design/dist/`.
 *
 * Run from `packages/crystal-design/upstream` via:
 *   pnpm --filter web exec vite build --config ../../../vite.full.config.ts
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  documentPreviewAssets,
  documentPreviewDependencies,
  documentPreviewPrebundle,
  documentPreviewRuntimes,
  documentPreviewSharedData,
  documentPreviewSingleEngine,
} from "./upstream/packages/client/product/scripts/document-preview-assets.ts";
import {
  e2eBuildFlagPlugin,
  viteExtensions,
} from "./upstream/packages/tooling/platform-resolution/src/index";
import { analyticsSymbolsPlugin } from "./upstream/scripts/analytics-symbols.ts";
import { buildAssetFileNames } from "./upstream/scripts/build-asset-names.ts";

const pkgRoot = process.env.AURA_CRYSTAL_PKG_ROOT
  ? resolve(process.env.AURA_CRYSTAL_PKG_ROOT)
  : resolve(fileURLToPath(new URL(".", import.meta.url)));
const upstreamRoot = resolve(pkgRoot, "upstream");
const webRoot = resolve(upstreamRoot, "apps/web");

/**
 * Re-anchor bare imports (`react`, `@repo/product/*`, `@repo/workspace/*`, etc.)
 * originating from Aura wrapper files under `packages/crystal-design/src/`
 * (outside `upstream/`) so Vite resolves them from `upstream/apps/web/`.
 */
const AURA_RUNTIME_EXTERNALS = new Set([
  "@aura/app-sdk",
  "@aura/charts",
  "@aura/ui",
]);

function auraResolveFromWebPlugin(): Plugin {
  const webSyntheticImporter = resolve(webRoot, "src/main.tsx");
  const productSyntheticImporter = resolve(
    upstreamRoot,
    "packages/client/product/src/ProductApp.tsx",
  );
  const pkgPrefix = `${pkgRoot}/`;
  const upstreamPrefix = `${upstreamRoot}/`;
  return {
    name: "aura-resolve-from-crystal-web",
    async resolveId(source, importer, options) {
      if (!importer) return null;
      if (AURA_RUNTIME_EXTERNALS.has(source)) return null;
      if (
        source.startsWith(".") ||
        source.startsWith("/") ||
        source.startsWith("\0") ||
        source.startsWith("virtual:")
      ) {
        return null;
      }
      if (importer.startsWith(pkgPrefix) && !importer.startsWith(upstreamPrefix)) {
        const fromWeb = await this.resolve(source, webSyntheticImporter, {
          ...options,
          skipSelf: true,
        });
        if (fromWeb) return fromWeb;
        return this.resolve(source, productSyntheticImporter, {
          ...options,
          skipSelf: true,
        });
      }
      return null;
    },
  };
}

export default defineConfig({
  root: webRoot,
  publicDir: false,
  base: "./",
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: [
      {
        find: "@/features/auth/account-menu/AccountMenu",
        replacement: resolve(pkgRoot, "src/ui/full/AuraAccountMenu.tsx"),
      },
      {
        find: "@",
        replacement: resolve(upstreamRoot, "packages/client/product/src"),
      },
      {
        find: "@repo/render-core",
        replacement: resolve(upstreamRoot, "packages/render-core"),
      },
      {
        find: "@repo/crystal-format",
        replacement: resolve(upstreamRoot, "packages/crystal-format/src/index.ts"),
      },
    ],
    extensions: viteExtensions({ host: "web" }),
  },
  plugins: [
    auraResolveFromWebPlugin(),
    analyticsSymbolsPlugin(),
    documentPreviewAssets(),
    documentPreviewSharedData(),
    documentPreviewSingleEngine(),
    documentPreviewRuntimes({ source: "cdn" }),
    e2eBuildFlagPlugin(),
    tailwindcss(),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
  ],
  optimizeDeps: {
    include: ["kiwi-schema", "pako", "jszip", ...documentPreviewPrebundle].map(
      (dependency) => `@repo/product > ${dependency}`,
    ),
    exclude: ["harfbuzzjs", ...documentPreviewDependencies],
  },
  worker: {
    format: "es",
    plugins: () => [
      documentPreviewSharedData(),
      documentPreviewRuntimes({ source: "cdn" }),
    ],
    rolldownOptions: { output: { assetFileNames: buildAssetFileNames } },
  },
  build: {
    outDir: resolve(pkgRoot, "modules/crystal-design/dist"),
    emptyOutDir: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(pkgRoot, "src/ui/full/crystal-full-entry.tsx"),
      external: ["@aura/app-sdk", "@aura/charts", "@aura/ui"],
      output: {
        entryFileNames: "ui.js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? (assetInfo.name ? [assetInfo.name] : []);
          if (names.some((n) => n.endsWith(".css"))) {
            return "ui.css";
          }
          return buildAssetFileNames(assetInfo);
        },
      },
    },
  },
});
