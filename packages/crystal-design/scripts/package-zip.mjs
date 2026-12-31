#!/usr/bin/env node
/**
 * Packages packages/crystal-design into an installable Aura Code Module zip
 * containing `aura-app.json`, `LICENSE`, `README.md`, and `dist/`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(pkgRoot, "dist");

if (!existsSync(path.join(distDir, "backend.cjs")) || !existsSync(path.join(distDir, "ui.js"))) {
  console.error("Missing dist/backend.cjs or dist/ui.js. Run build:backend and build:ui:shell (or build:full) first.");
  process.exit(1);
}

const outZip = path.join(pkgRoot, "crystal-design.zip");
rmSync(outZip, { force: true });
execFileSync("zip", ["-r", outZip, "aura-app.json", "LICENSE", "README.md", "dist"], {
  cwd: pkgRoot,
  stdio: "inherit",
});
const mib = (statSync(outZip).size / (1024 * 1024)).toFixed(2);
console.log(`Packaged Aura Code Module archive: ${outZip} (${mib} MiB)`);
