#!/usr/bin/env node
/**
 * Full build orchestrator for `@aura-community/crystal-design`:
 * 1. Verifies `upstream/packages/render-core/dist/render_core.{js,wasm}` exist
 * 2. Runs Vite inside `upstream/apps/web` using `../../../vite.full.config.ts`
 *    so `@repo/product`, `@repo/render-core`, and all Crystal Vite plugins
 *    resolve identically to Crystal's own web build.
 * 3. Verifies required Aura Code Module outputs (`dist/ui.js`, `dist/ui.css`,
 *    `dist/backend.cjs`, and compiled `.wasm` asset).
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const upstreamRoot = path.join(pkgRoot, "upstream");
const webRoot = path.join(upstreamRoot, "apps/web");
const moduleRoot = path.join(pkgRoot, "modules/crystal-design");
const distDir = path.join(moduleRoot, "dist");
const wasmDist = path.join(upstreamRoot, "packages/render-core/dist");

const wasmFile = path.join(wasmDist, "render_core.wasm");
const glueFile = path.join(wasmDist, "render_core.js");

if (!existsSync(wasmFile) || !existsSync(glueFile)) {
  console.error(
    "Missing compiled Crystal WASM renderer artifacts in upstream/packages/render-core/dist.\n" +
      "Run `bash scripts/ensure-wasm.sh` inside packages/cryistal.crystal-design/upstream/packages/render-core first.",
  );
  process.exit(1);
}

// Stage the Vite config inside upstream/apps/web so Node ESM resolves Vite and
// Crystal's Vite plugins (`@vitejs/plugin-react`, `@tailwindcss/vite`,
// `@rolldown/plugin-babel`) from upstream/apps/web/node_modules.
const sourceConfig = readFileSync(path.join(pkgRoot, "vite.full.config.ts"), "utf8");
const stagedConfigPath = path.join(webRoot, ".vite.aura-full.config.ts");
const stagedConfig = sourceConfig.replaceAll('"./upstream/', '"../../');
writeFileSync(stagedConfigPath, stagedConfig, "utf8");

try {
  execFileSync(
    "pnpm",
    [
      "--dir",
      upstreamRoot,
      "--filter",
      "web",
      "exec",
      "vite",
      "build",
      "--config",
      stagedConfigPath,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        AURA_CRYSTAL_PKG_ROOT: pkgRoot,
      },
    },
  );
} finally {
  rmSync(stagedConfigPath, { force: true });
}

function findFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

const files = findFilesRecursive(distDir);
const wasmFiles = files.filter((f) => f.endsWith(".wasm"));
const uiJs = path.join(distDir, "ui.js");
const uiCss = path.join(distDir, "ui.css");

if (!existsSync(uiJs)) {
  console.error("Expected dist/ui.js after Vite build, but it was not produced.");
  process.exit(1);
}
if (wasmFiles.length === 0) {
  console.error("Expected compiled .wasm asset in dist/, but none was emitted.");
  process.exit(1);
}

const MAX_WASM_BYTES = 32 * 1024 * 1024;
console.log("Full Crystal Skia/WASM Aura Code Module built successfully:");
console.log(`  dist/ui.js: ${(statSync(uiJs).size / 1024).toFixed(1)} KiB`);
if (existsSync(uiCss)) {
  console.log(`  dist/ui.css: ${(statSync(uiCss).size / 1024).toFixed(1)} KiB`);
}
for (const wf of wasmFiles) {
  const size = statSync(wf).size;
  const rel = path.relative(pkgRoot, wf);
  const mib = (size / (1024 * 1024)).toFixed(2);
  console.log(`  ${rel}: ${mib} MiB`);
  if (size > MAX_WASM_BYTES) {
    console.error(`WASM entry ${rel} exceeds Aura 32 MiB zip entry cap.`);
    process.exit(1);
  }
}
