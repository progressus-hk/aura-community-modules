# Crystal Design for Aura Workspace (`cryistal.crystal-design`)

An open-source **Aura Plugin & Tier-2 Code Module** adapting [crystal-inc/crystal](https://github.com/crystal-inc/crystal) to Aura Workspace's **Native Workbench** design system with **bidirectional AgHub Context feed integration**.

## What This Plugin Provides

1. **Aura-Native Design System Adaptation (`modules/crystal-design/src/ui/aura-theme.css`)**:
   - Remaps Crystal's Tailwind v4 tokens onto Aura's `/__aura_runtime__/aura-tokens.css` variables (`light` and `.dark` synced automatically via `@aura/app-sdk`).
   - Enforces Aura's **Flat Workbench**, **One Accent (Workbench Blue)**, **No Display Voice (System UI stack)**, and **CJK/Latin Coexistence** rules without invasive edits to upstream Crystal packages.
2. **Bidirectional AgHub Context Feed (`modules/crystal-design/src/backend/aghub-feed.ts` & `AgHubContextRail`)**:
   - **Inbound (AgHub → Crystal):** Reads Space-mounted AgHub Contexts (`rw` and `ro`), surfaces active `constraints/*`, `decisions/*`, and `subjects/*`, imports semantic tokens into Crystal's `TokenStore`, and lints canvas layers for unbound raw colors and token drift.
   - **Outbound (Crystal → AgHub):** Preserves governed design context in AgHub Local without dumping raw node trees or binary blobs:
     - `subjects/<slug>` — Living UI design structure (`#ui-design`, `#tokens`) linked to `.crystal` `codePaths[]`.
     - `references/sources/design-<slug>` — Lightweight file pointer + deterministic `workspacePageFingerprint`.
     - `decisions/ui-<slug>` — Settled UX/visual choices with rejected canvas variations captured in `alternatives[]`.
     - `questions/design-<slug>-<thread>` — Open canvas comment threads synced as `open_question` (superseded automatically when resolved on the canvas).
   - Respects ADR 0029 governance: `commitChangeset` on user-confirmed `rw` mounts, `createProposal` on `ro` mounts or agent-triggered runs.
3. **Aura-Native Agent Tools (`modules/crystal-design/src/backend/agent-tools.ts`)**:
   - Replaces Crystal's closed-source local server helper with 7 Aura Tier-2 `contributes.agentTools` (`crystal_list_designs`, `crystal_read_design`, `crystal_patch_design`, `crystal_manage_tokens`, `crystal_manage_comments`, `crystal_export_assets`, `crystal_sync_aghub`).
   - `crystal_patch_design` broadcasts live updates over App Host WebSockets and emits a validated Aura **`deliverable_ready`** card to open/focus Crystal in Aura's Artifact Panel.
4. **Dual-Authority Persistence (`modules/crystal-design/src/backend/document-hub.ts`)**:
   - Saves human- and Git-friendly `.crystal` files in `designs/<id>.crystal` via `workspace.fs` in folder-backed Spaces, with automatic fallback to durable `aura.state` in folderless Spaces.

## Upstream Crystal Integration (`upstream/`)

`packages/cryistal.crystal-design/upstream` is a pinned Git submodule pointing to [crystal-inc/crystal](https://github.com/crystal-inc/crystal).

- **Fast local dev & tests** (no Emscripten/Rust build needed):
  ```bash
  pnpm --filter @aura-community/crystal-design test
  pnpm --filter @aura-community/crystal-design typecheck
  pnpm --filter @aura-community/crystal-design build:backend
  pnpm --filter @aura-community/crystal-design build:ui:shell
  pnpm validate
  pnpm pack:all
  ```
- **Full WebGL2/Skia WASM editor build** (requires pinned `emsdk` 6.0.1 + Rust `1.96.0` `wasm32-unknown-emscripten` + `rust-src`):
  ```bash
  git submodule update --init --depth=1 packages/cryistal.crystal-design/upstream
  pnpm --filter @aura-community/crystal-design build:full
  node scripts/release-package.mjs --pack cryistal.crystal-design
  ```

## License

Licensed under **GNU Affero General Public License v3.0 (AGPL-3.0-only)** — see [`LICENSE`](./LICENSE). Derived from [crystal-inc/crystal](https://github.com/crystal-inc/crystal).
