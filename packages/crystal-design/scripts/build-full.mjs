#!/usr/bin/env node
/**
 * Full build orchestrator for `@aura-community/crystal-design`:
 * 1. Verifies `upstream/packages/render-core/dist/render_core.{js,wasm}` exist
 * 2. Copies the Skia WASM artifacts into `dist/`
 * 3. Runs Vite using `vite.full.config.ts` to emit `dist/ui.js` + `dist/ui.css`
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(pkgRoot, "dist");
const wasmDist = path.join(pkgRoot, "upstream/packages/render-core/dist");

const wasmFile = path.join(wasmDist, "render_core.wasm");
const glueFile = path.join(wasmDist, "render_core.js");

if (!existsSync(wasmFile) || !existsSync(glueFile)) {
  console.error(
    "Missing compiled Crystal WASM renderer artifacts in upstream/packages/render-core/dist.\n" +
      "Initialize the submodule and run `pnpm --filter @aura-community/crystal-design build:wasm` first.",
  );
  process.exit(1);
}

mkdirSync(distDir, { recursive: true });
copyFileSync(wasmFile, path.join(distDir, "render_core.wasm"));
copyFileSync(glueFile, path.join(distDir, "render_core.js"));

const { createFullViteConfig } = await import(
  path.join(pkgRoot, "vite.full.config.ts")
);
const { build } = await import(
  path.join(
    pkgRoot,
    "upstream/apps/web/node_modules/vite/dist/node/index.js",
  )
);

const config = await createFullViteConfig();
await build(config);
console.log("Built full Crystal Skia/WASM Aura Code Module into dist/");
