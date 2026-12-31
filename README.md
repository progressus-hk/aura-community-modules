# Aura Community Modules

Open-source community Aura Plugins & Code Modules for **Aura Workspace**, structured to match `progressus-hk/aura-official-modules` (`packages/<publisher>.<slug>/plugin.json` + `modules/<moduleId>/aura-app.json`).

## Packages

| Package ID | Name | Version | Targets | License | Description |
|---|---|---|---|---|---|
| [`cryistal.crystal-design`](./packages/cryistal.crystal-design) | Crystal Design | `0.1.0` | `universal` | `AGPL-3.0-only` | Open-source agentic vector & UI design editor (forked from `crystal-inc/crystal`) adapted to Aura's Native Workbench theme with bidirectional AgHub Context feed integration. |

## Local Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @aura-community/crystal-design build:backend
pnpm --filter @aura-community/crystal-design build:ui:shell
pnpm validate
pnpm pack:all
```

### Full Crystal Skia/WASM Build & Packaging

See [`packages/cryistal.crystal-design/README.md`](./packages/cryistal.crystal-design/README.md) or run the **`Build & Release Crystal WASM Aura Plugin`** workflow in GitHub Actions to produce both:
- `out/cryistal.crystal-design-0.1.0-universal.aurapkg` (Aura Plugin / App Store package)
- `packages/cryistal.crystal-design/crystal-design.zip` (standalone Space Code Module archive)

### Publishing to Aura Registry

1. Bump `"version"` in both `packages/cryistal.crystal-design/plugin.json` and `packages/cryistal.crystal-design/modules/crystal-design/aura-app.json`.
2. Configure `UAT` / `PROD` GitHub Environments with `AURA_REGISTRY_URL` (var) and `AURA_REGISTRY_TOKEN` (secret).
3. Run **Actions → Release Package to Aura Registry → Run workflow** (or push tag `cryistal.crystal-design@<version>` for a GitHub Release with attached `.aurapkg` + `.zip`).
