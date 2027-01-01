#!/usr/bin/env node
import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleRoot = path.join(pkgRoot, "modules/crystal-design");
const target = process.argv[2] ?? "all";

async function buildBackend() {
  await esbuild.build({
    entryPoints: [path.join(pkgRoot, "src/backend/index.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(moduleRoot, "dist/backend.cjs"),
    sourcemap: true,
  });
}

async function buildUiShell() {
  await esbuild.build({
    entryPoints: [path.join(pkgRoot, "src/ui/index.tsx")],
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    target: "es2022",
    external: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "@aura/app-sdk",
      "@aura/charts",
      "@aura/ui",
      "lucide-react",
      "zod",
    ],
    outfile: path.join(moduleRoot, "dist/ui.js"),
    sourcemap: true,
  });
}

if (target === "backend") {
  await buildBackend();
} else if (target === "ui") {
  await buildUiShell();
} else {
  await Promise.all([buildBackend(), buildUiShell()]);
}
