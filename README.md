# Aura Community Modules

Open-source community **Code Modules** for [Aura Workspace](https://github.com/progressus-hk/agent-workspace).

Each package under `packages/` is a self-contained Aura Code Module with its own `aura-app.json` manifest, `LICENSE`, build configuration, and tests.

## Packages

| Package | Module ID | Tier | License | Description |
| :--- | :--- | :---: | :--- | :--- |
| [`packages/crystal-design`](./packages/crystal-design) | `crystal-design` | Tier 2 | GNU AGPL-3.0 | Agentic vector & UI design editor forked from [crystal-inc/crystal](https://github.com/crystal-inc/crystal), adapted to Aura's Native Workbench design system with bidirectional **AgHub Context** feed integration. |

## Repository Structure

```text
aura-community-modules/
├── packages/
│   └── crystal-design/          # Aura Code Module wrapping crystal-inc/crystal (AGPL-3.0)
│       ├── aura-app.json        # Declarative Aura Code Module manifest
│       ├── LICENSE              # Per-package license (GNU AGPL-3.0)
│       ├── src/
│       │   ├── shared/          # Contracts, .crystal & AgHub feed types
│       │   ├── backend/         # Aura App Host (utilityProcess) backend, tools, AgHub bridge
│       │   └── ui/              # AuraClientHost, Aura theme overrides, AgHub Context Rail
│       ├── tests/               # Manifest, backend, agent tools & AgHub sync tests
│       └── upstream/            # Pinned git submodule -> crystal-inc/crystal (optional init)
├── .github/workflows/           # CI build, test, WASM build, and installable .zip packaging
├── package.json
└── pnpm-workspace.yaml
```

## Licensing Policy

This repository hosts community modules under **per-package licensing**. Each directory in `packages/*` declares its own `LICENSE` file and retains its upstream license obligations:

- `packages/crystal-design` is derived from [crystal-inc/crystal](https://github.com/crystal-inc/crystal) and is licensed under **GNU AGPL-3.0**. Its complete corresponding source code is published here, and it is distributed independently of Aura Workspace as an installable Code Module package.

## Development

```bash
# Install workspace dependencies (fast; does not require initializing large upstream submodules)
pnpm install

# Run typecheck and unit/integration tests across all community modules
pnpm typecheck
pnpm test

# To build the full Crystal WebGL2/Skia WASM renderer + editor bundle:
git submodule update --init --depth=1 packages/crystal-design/upstream
pnpm --filter @aura-community/crystal-design build:full
```

## Installing a Module in Aura Workspace

1. Download the prebuilt `<module-id>.zip` release artifact from GitHub Releases (or build locally into `packages/<module-id>/dist/`).
2. In Aura Workspace, open **App Store → Import Module** (zip or folder) inside your target Space.
3. Review and approve the module's declared Tier-2 permissions (`wasm`, `aghub`, `workspace.fs`, `agent.tools`) in Aura's Review-to-Install dialog.
