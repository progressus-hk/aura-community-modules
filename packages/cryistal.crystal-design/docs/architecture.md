# Crystal Design for Aura — Architecture & AgHub Integration

## 1. Two-Layer Architecture

`packages/crystal-design` wraps [crystal-inc/crystal](https://github.com/crystal-inc/crystal) (pinned in `upstream/`) as an **Aura Tier-2 Code Module** ([ADR 0027](https://github.com/progressus-hk/agent-workspace/blob/main/docs/adr/0027-code-modules-runtime-and-isolation.md)) with zero private cloud dependencies:

- **Iframe UI (`src/ui/`)** — Served by Aura's `CodeModuleRouter` at `http://<spaceHash>-crystal-design.localhost:<routerPort>/` with `wasm: true` (`'wasm-unsafe-eval'`, `worker-src 'self' blob:`, `COOP: same-origin`, `COEP: credentialless`, `CORP: same-origin`).
  - Applies [`aura-theme.css`](../src/ui/aura-theme.css) after Crystal's Tailwind v4 styles to adopt Aura's Native Workbench design language.
  - Bridges `@aura/app-sdk` theme/command/param events and opens an authenticated live WebSocket (`/api/ws/doc/:designId`) to Aura's per-Space App Host.
  - Embeds the collapsible [`AgHubContextRail`](../src/ui/components/AgHubContextRail.tsx) for inbound context inspection, token sync, constraint linting, and governed outbound AgHub sync.
- **Space App Host Backend (`src/backend/`)** — Runs in Aura's isolated per-Space `utilityProcess` (`dist/backend.cjs`):
  - [`CrystalDocumentHub`](../src/backend/document-hub.ts): Dual-authority `.crystal` persistence (`designs/<id>.crystal` via `workspace.fs` in folder-backed Spaces; durable `aura.state` fallback in folderless Spaces) + live WebSocket broadcast.
  - [`CrystalAghubFeedService`](../src/backend/aghub-feed.ts): Bidirectional AgHub Context feed (token pull, constraint/drift lint, atomic `commitChangeset` on `rw` mounts, `createProposal` on `ro` mounts / agent runs).
  - [`createCrystalAgentTools`](../src/backend/agent-tools.ts): 7 Aura-native `contributes.agentTools` replacing Crystal's closed-source local server helper, emitting validated `deliverable_ready` envelopes to Aura Chat.

## 2. AgHub Context Resource Mapping (ADR 0029)

| Crystal Artifact | AgHub Resource Kind & URI | Direction | Governance |
| :--- | :--- | :---: | :--- |
| Screen hierarchy & token summary | `subject`: `aghub://contexts/<slug>/subjects/ui-<design>` | Outbound | `patch_section` / `create` (`#ui-design`, `#tokens`) |
| `.crystal` source path & fingerprint | `reference`: `aghub://contexts/<slug>/references/sources/design-<design>` | Outbound | Pointer + fingerprint only (never raw node trees/blobs) |
| Settled UX/layout choice + rejected variations | `decision`: `aghub://contexts/<slug>/decisions/ui-<design>-<title>` | Outbound | Rejected canvas explorations recorded in `alternatives[]` |
| Open / resolved canvas review threads | `open_question`: `aghub://contexts/<slug>/questions/design-<design>-<thread>` | Bidirectional | Open -> `create`/`update`; resolved -> `supersede` |
| Brand palette, tokens & hard rules | `constraint` & `subjects/design-system` | Inbound | Token pull + canvas color/drift linter |

## 3. Recommended Aura Host Enablers (`progressus-hk/agent-workspace`)

This module already works with Aura's current Code Module runtime (`listMounts`, `listResources`, `commitChangeset`, `createProposal`). Adding three generic, non-AGPL upgrades in `agent-workspace` unlocks the full experience:

1. **AgHub VFS read methods** (`listTree`, `getOverview`, `readResource`, `search`, `getWhy`, `assembleMountPack`) on `CodeModuleAghubApi` — automatically detected and used by `CrystalAghubFeedService`.
2. **Higher `.wasm` zip entry cap** in `CodeModuleStorage` (`MAX_ENTRY_BYTES` raised from 8 MiB to 32 MiB for prebuilt `render_core.wasm`) and `workspace.fs.writeBytes` for binary PNG/PDF/bundle exports.
3. **ADR 0028 `contributes.fileViewers`** (`*.crystal`) and `aura.chat.attachSelection()` for click-to-edit selection chips from Crystal directly into Aura's `ModuleComposer`.
