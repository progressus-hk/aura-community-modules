#!/usr/bin/env node
/**
 * Release & packaging helper for Aura Community Plugin packages.
 *
 * Follows the same `packages/<publisher>.<slug>/plugin.json` +
 * `modules/<moduleId>/aura-app.json` layout as `progressus-hk/aura-official-modules`.
 *
 * Usage:
 *   node scripts/release-package.mjs --validate-all
 *   node scripts/release-package.mjs --pack-all [--out out]
 *   node scripts/release-package.mjs --validate cryistal.crystal-design
 *   node scripts/release-package.mjs --pack cryistal.crystal-design [--target universal] [--out out]
 *   node scripts/release-package.mjs --publish cryistal.crystal-design [--target universal] [--visibility public]
 *   node scripts/release-package.mjs --list-targets cryistal.crystal-design
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");

const MAX_ARCHIVE_ENTRIES = 5_000;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;

function listPackageIds() {
  if (!existsSync(PACKAGES_DIR)) return [];
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith(".") &&
        existsSync(path.join(PACKAGES_DIR, d.name, "plugin.json")),
    )
    .map((d) => d.name)
    .sort();
}

function readBuildConfig(pkgDir) {
  const buildPath = path.join(pkgDir, "build.json");
  if (!existsSync(buildPath)) return null;
  return JSON.parse(readFileSync(buildPath, "utf8"));
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function findAuraPkgBinary() {
  if (process.env.AURA_PKG_BIN && existsSync(process.env.AURA_PKG_BIN)) {
    return process.env.AURA_PKG_BIN;
  }
  const localBin = path.join(
    REPO_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "aura-pkg.cmd" : "aura-pkg",
  );
  if (existsSync(localBin)) return localBin;

  const probe = spawnSync("which", ["aura-pkg"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim()) {
    return probe.stdout.trim();
  }
  return null;
}

function runCommand(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function runAuraPkg(args) {
  const bin = findAuraPkgBinary();
  if (!bin) {
    throw new Error(
      "Could not find `aura-pkg` binary. Install `@progressus-hk/aura-pkg` or set AURA_PKG_BIN.",
    );
  }
  runCommand(bin, args, { cwd: REPO_ROOT });
}

function checkManifestParity(pkgId) {
  const pkgDir = path.join(PACKAGES_DIR, pkgId);
  const pluginPath = path.join(pkgDir, "plugin.json");
  if (!existsSync(pluginPath)) {
    throw new Error(`Missing plugin.json in ${pkgDir}`);
  }
  const plugin = JSON.parse(readFileSync(pluginPath, "utf8"));
  if (plugin.name !== pkgId) {
    throw new Error(
      `Directory "${pkgId}" does not match plugin.json name "${plugin.name}"`,
    );
  }
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(plugin.name)) {
    throw new Error(
      `Invalid plugin.json name "${plugin.name}": expected "<publisher>.<slug>"`,
    );
  }
  const ext = plugin.extensions?.["com.progressushk.aura"];
  if (!ext || typeof ext !== "object") {
    throw new Error(
      `Missing extensions["com.progressushk.aura"] in ${pluginPath}`,
    );
  }
  const moduleRelDirs = ext.modules ?? [];
  if (!Array.isArray(moduleRelDirs) || moduleRelDirs.length === 0) {
    throw new Error(`No modules declared in ${pluginPath}`);
  }
  const modules = [];
  for (const relDir of moduleRelDirs) {
    const modDir = path.resolve(pkgDir, relDir);
    const modManifestPath = path.join(modDir, "aura-app.json");
    if (!existsSync(modManifestPath)) {
      throw new Error(`Declared module manifest missing: ${modManifestPath}`);
    }
    const mod = JSON.parse(readFileSync(modManifestPath, "utf8"));
    if (mod.version !== plugin.version) {
      throw new Error(
        `Version mismatch in ${pkgId}: plugin.json is ${plugin.version} but ${relDir}/aura-app.json is ${mod.version}`,
      );
    }
    modules.push({ relDir, modDir, manifest: mod });
  }
  return { pkgDir, plugin, modules };
}

function collectFilesRecursive(rootDir, currentDir = rootDir) {
  const out = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(rootDir, abs));
    } else if (entry.isFile()) {
      out.push({
        abs,
        rel: path.relative(rootDir, abs).replace(/\\/g, "/"),
        size: statSync(abs).size,
      });
    }
  }
  return out;
}

/**
 * Copies only the distributable Aura Plugin payload for `packages/<pkgId>` into
 * a clean staging folder:
 * - Root `plugin.json`, `README.md`, `LICENSE`
 * - Each declared `./modules/<id>`:
 *   - `aura-app.json`
 *   - For prebundled modules (`entries.ui` under `dist/`): `dist/**`
 *   - For source modules (`entries.ui` under `src/`): source files excluding dev/build junk
 * - Never includes `upstream/`, `node_modules/`, `tests/`, `scripts/`, `build.json`, or stray zips.
 */
function stageForTarget(pkgId, target, options = {}) {
  const { pkgDir, plugin, modules } = checkManifestParity(pkgId);
  const buildCfg = readBuildConfig(pkgDir);
  const nativeSpec = buildCfg?.targets?.[target] ?? null;

  if (!nativeSpec && target !== "universal") {
    throw new Error(
      `Package "${pkgId}" does not define a "${target}" build in build.json`,
    );
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), `aura-mod-${pkgId}-`));
  const stageDir = path.join(tmpRoot, pkgId);
  mkdirSync(stageDir, { recursive: true });

  for (const topFile of ["plugin.json", "README.md", "LICENSE"]) {
    const src = path.join(pkgDir, topFile);
    if (existsSync(src)) {
      cpSync(src, path.join(stageDir, topFile));
    }
  }

  for (const mod of modules) {
    const stageModDir = path.resolve(stageDir, mod.relDir);
    mkdirSync(stageModDir, { recursive: true });
    cpSync(
      path.join(mod.modDir, "aura-app.json"),
      path.join(stageModDir, "aura-app.json"),
    );

    const uiEntry = String(mod.manifest.entries?.ui ?? "");
    const backendEntry = mod.manifest.entries?.backend
      ? String(mod.manifest.entries.backend)
      : null;
    const isPrebundled = uiEntry === "dist/ui.js" || uiEntry.startsWith("dist/");

    if (isPrebundled) {
      const distSrc = path.join(mod.modDir, "dist");
      const uiAbs = path.resolve(mod.modDir, uiEntry);
      const backendAbs = backendEntry
        ? path.resolve(mod.modDir, backendEntry)
        : null;
      if (!existsSync(uiAbs) || (backendAbs && !existsSync(backendAbs))) {
        if (!options.allowUnbuilt) {
          throw new Error(
            `Missing prebundled dist output for ${pkgId} (${mod.relDir}). Build backend + UI before packing.`,
          );
        }
      } else {
        cpSync(distSrc, path.join(stageModDir, "dist"), {
          recursive: true,
          filter: (srcPath) => !srcPath.endsWith(".DS_Store"),
        });
      }
    } else {
      cpSync(mod.modDir, stageModDir, {
        recursive: true,
        filter: (srcPath) => {
          const rel = path.relative(mod.modDir, srcPath).replace(/\\/g, "/");
          if (!rel) return true;
          if (
            rel === ".DS_Store" ||
            rel.endsWith("/.DS_Store") ||
            rel === "node_modules" ||
            rel.startsWith("node_modules/") ||
            rel === ".build" ||
            rel.startsWith(".build/")
          ) {
            return false;
          }
          return true;
        },
      });
    }
  }

  if (nativeSpec) {
    const modDir = path.join(stageDir, "modules", nativeSpec.moduleId);
    const modManifestPath = path.join(modDir, "aura-app.json");
    const modManifest = JSON.parse(readFileSync(modManifestPath, "utf8"));
    const nativeEntries = [];

    for (const bin of nativeSpec.binaries ?? []) {
      const srcAbs = path.join(pkgDir, "modules", nativeSpec.moduleId, bin.source);
      const outAbs = path.join(modDir, bin.output);
      if (!existsSync(srcAbs)) {
        throw new Error(`Native binary source not found: ${srcAbs}`);
      }
      mkdirSync(path.dirname(outAbs), { recursive: true });
      const [cmd, ...rawArgs] = bin.command;
      const args = rawArgs.map((a) =>
        a.replaceAll("{source}", srcAbs).replaceAll("{output}", outAbs),
      );
      console.log(`[${pkgId}][${target}] Compiling ${bin.source} -> ${bin.output}`);
      runCommand(cmd, args, { cwd: modDir });
      chmodSync(outAbs, 0o755);
      const sha256 = sha256File(outAbs);
      console.log(`[${pkgId}][${target}] Built ${bin.output} (sha256:${sha256})`);
      nativeEntries.push({
        path: bin.output,
        sha256,
        ...(bin.description ? { description: bin.description } : {}),
      });
    }

    modManifest.permissions = {
      ...(modManifest.permissions ?? {}),
      nativeBinaries: nativeEntries,
    };
    writeFileSync(
      modManifestPath,
      `${JSON.stringify(modManifest, null, 2)}\n`,
      "utf8",
    );
  }

  return {
    tmpRoot,
    stageDir,
    version: plugin.version,
    cleanup: () => rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

function validateStagedLimits(stageDir, pkgId) {
  const files = collectFilesRecursive(stageDir);
  if (files.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(
      `${pkgId}: ${files.length} staged files exceeds Aura .aurapkg cap (${MAX_ARCHIVE_ENTRIES}).`,
    );
  }
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
    if (file.size > MAX_ENTRY_BYTES) {
      throw new Error(
        `${pkgId}: ${file.rel} (${(file.size / (1024 * 1024)).toFixed(2)} MiB) exceeds Aura .aurapkg 32 MiB entry cap.`,
      );
    }
  }
  if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new Error(
      `${pkgId}: uncompressed payload (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB) exceeds Aura .aurapkg 128 MiB cap.`,
    );
  }
  return { fileCount: files.length, totalBytes };
}

function validatePackage(pkgId, target = "universal", options = {}) {
  const staged = stageForTarget(pkgId, target, options);
  try {
    console.log(`\n=== Validating ${pkgId}@${staged.version} (${target}) ===`);
    const stats = validateStagedLimits(staged.stageDir, pkgId);
    console.log(
      `Staged payload OK: ${stats.fileCount} files, ${(stats.totalBytes / (1024 * 1024)).toFixed(2)} MiB uncompressed.`,
    );
    if (findAuraPkgBinary() && !options.skipAuraPkg) {
      runAuraPkg(["validate", staged.stageDir]);
    } else {
      console.log(
        "Note: `aura-pkg` CLI not installed; ran local manifest parity & Aura .aurapkg limit checks.",
      );
    }
  } finally {
    staged.cleanup();
  }
}

function packPackage(
  pkgId,
  target = "universal",
  outDir = path.join(REPO_ROOT, "out"),
  options = {},
) {
  mkdirSync(outDir, { recursive: true });
  const staged = stageForTarget(pkgId, target, options);
  try {
    const stats = validateStagedLimits(staged.stageDir, pkgId);
    const outFile = path.join(
      outDir,
      `${pkgId}-${staged.version}-${target}.aurapkg`,
    );
    rmSync(outFile, { force: true });
    console.log(
      `\n=== Packing ${pkgId}@${staged.version} (${target}) -> ${outFile} ===`,
    );
    if (findAuraPkgBinary() && !options.skipAuraPkg) {
      runAuraPkg(["pack", staged.stageDir, "-o", outFile]);
    } else {
      runCommand("zip", ["-r", "-q", outFile, "."], { cwd: staged.stageDir });
    }
    const zipMib = (statSync(outFile).size / (1024 * 1024)).toFixed(2);
    const rawMib = (stats.totalBytes / (1024 * 1024)).toFixed(2);
    console.log(
      `Packed ${path.basename(outFile)}: ${zipMib} MiB compressed (${rawMib} MiB uncompressed, ${stats.fileCount} files)`,
    );
    return outFile;
  } finally {
    staged.cleanup();
  }
}

function publishPackage(pkgId, opts) {
  const target = opts.target ?? "universal";
  const staged = stageForTarget(pkgId, target);
  try {
    console.log(`\n=== Validating ${pkgId}@${staged.version} (${target}) ===`);
    validateStagedLimits(staged.stageDir, pkgId);
    runAuraPkg(["validate", staged.stageDir]);

    const publishArgs = ["publish", staged.stageDir, "--target", target];
    if (opts.visibility) publishArgs.push("--visibility", opts.visibility);
    if (opts.registry) publishArgs.push("--registry", opts.registry);
    if (opts.changelog) publishArgs.push("--changelog", opts.changelog);

    console.log(`\n=== Publishing ${pkgId}@${staged.version} (${target}) ===`);
    runAuraPkg(publishArgs);
  } finally {
    staged.cleanup();
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-all") opts.mode = "validate-all";
    else if (arg === "--pack-all") opts.mode = "pack-all";
    else if (arg === "--allow-unbuilt") opts.allowUnbuilt = true;
    else if (arg === "--skip-aura-pkg") opts.skipAuraPkg = true;
    else if (arg === "--validate" && argv[i + 1]) {
      opts.mode = "validate";
      opts.pkg = argv[++i];
    } else if (arg === "--pack" && argv[i + 1]) {
      opts.mode = "pack";
      opts.pkg = argv[++i];
    } else if (arg === "--publish" && argv[i + 1]) {
      opts.mode = "publish";
      opts.pkg = argv[++i];
    } else if (arg === "--list-targets" && argv[i + 1]) {
      opts.mode = "list-targets";
      opts.pkg = argv[++i];
    } else if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === "--visibility" && argv[i + 1]) {
      opts.visibility = argv[++i];
    } else if (arg === "--registry" && argv[i + 1]) {
      opts.registry = argv[++i];
    } else if (arg === "--changelog" && argv[i + 1]) {
      opts.changelog = argv[++i];
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allPackages = listPackageIds();

  if (opts.mode === "validate-all") {
    for (const pkgId of allPackages) {
      validatePackage(pkgId, "universal", opts);
    }
    console.log(`\nValidated ${allPackages.length} community plugin package(s) cleanly.`);
    return;
  }

  if (opts.mode === "pack-all") {
    for (const pkgId of allPackages) {
      packPackage(pkgId, "universal", opts.out, opts);
    }
    return;
  }

  if (opts.mode === "list-targets") {
    if (!opts.pkg || !allPackages.includes(opts.pkg)) {
      throw new Error(`Unknown package: ${opts.pkg}`);
    }
    const buildCfg = readBuildConfig(path.join(PACKAGES_DIR, opts.pkg));
    const nativeTargets = Object.keys(buildCfg?.targets ?? {});
    console.log(JSON.stringify(["universal", ...nativeTargets]));
    return;
  }

  if (!opts.pkg || !allPackages.includes(opts.pkg)) {
    console.error(
      "Usage: node scripts/release-package.mjs (--validate-all | --pack-all | --validate <pkg> | --pack <pkg> | --publish <pkg> | --list-targets <pkg>)",
    );
    console.error(`Available packages: ${allPackages.join(", ")}`);
    process.exit(1);
  }

  if (opts.mode === "validate") {
    validatePackage(opts.pkg, opts.target ?? "universal", opts);
  } else if (opts.mode === "pack") {
    packPackage(opts.pkg, opts.target ?? "universal", opts.out, opts);
  } else if (opts.mode === "publish") {
    publishPackage(opts.pkg, opts);
  }
}

main();
