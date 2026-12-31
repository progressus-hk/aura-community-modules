#!/usr/bin/env node
/**
 * Packages the `crystal-design` Code Module into a standalone `crystal-design.zip`
 * (for direct Space Code Module zip import) with `aura-app.json`, `LICENSE`,
 * `README.md`, and `dist/` at archive root.
 *
 * For the full Aura Plugin `.aurapkg` archive (`cryistal.crystal-design-<ver>-universal.aurapkg`),
 * use `node scripts/release-package.mjs --pack cryistal.crystal-design`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleRoot = path.join(pkgRoot, "modules/crystal-design");
const distDir = path.join(moduleRoot, "dist");

if (
  !existsSync(path.join(distDir, "backend.cjs")) ||
  !existsSync(path.join(distDir, "ui.js"))
) {
  console.error(
    "Missing modules/crystal-design/dist/backend.cjs or dist/ui.js. Run build:backend and build:ui:shell (or build:full) first.",
  );
  process.exit(1);
}

const outZip = path.join(pkgRoot, "crystal-design.zip");
rmSync(outZip, { force: true });

const stageDir = mkdtempSync(path.join(os.tmpdir(), "crystal-design-zip-"));
try {
  cpSync(path.join(moduleRoot, "aura-app.json"), path.join(stageDir, "aura-app.json"));
  cpSync(path.join(pkgRoot, "LICENSE"), path.join(stageDir, "LICENSE"));
  cpSync(path.join(pkgRoot, "README.md"), path.join(stageDir, "README.md"));
  cpSync(distDir, path.join(stageDir, "dist"), { recursive: true });

  execFileSync("zip", ["-r", "-q", outZip, "aura-app.json", "LICENSE", "README.md", "dist"], {
    cwd: stageDir,
    stdio: "inherit",
  });
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

const mib = (statSync(outZip).size / (1024 * 1024)).toFixed(2);
console.log(`Packaged standalone Aura Code Module zip: ${outZip} (${mib} MiB)`);
