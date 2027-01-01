import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import activate from "../src/backend/index";
import type {
  AghubCapability,
  HostWebSocketConnection,
  ModuleActivationContext,
  StateCapability,
  WorkspaceFsCapability,
} from "../src/backend/host-types";
import type { AgHubMountSummary } from "../src/shared/types";
import {
  createStarterCrystalSource,
  extractCrystalTokensFromSource,
  normalizeCrystalSourceForFormat,
} from "../src/shared/crystal-parser";
import {
  buildLiveSyncProtocols,
  buildLiveSyncWebSocketUrl,
} from "../src/ui/host/aura-client-host";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MANIFEST_PATH = path.resolve(__dirname, "../plugin.json");
const MANIFEST_PATH = path.resolve(
  __dirname,
  "../modules/crystal-design/aura-app.json",
);

function createMemoryState(delayMs = 0): StateCapability {
  const store = new Map<string, unknown>();
  const wait = () =>
    delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve();
  return {
    async get<T>(key: string) {
      await wait();
      return (store.get(key) as T | undefined) ?? null;
    },
    async set(key: string, value: unknown) {
      await wait();
      store.set(key, structuredClone(value));
    },
    async delete(key: string) {
      await wait();
      store.delete(key);
    },
    async list() {
      await wait();
      return [...store.keys()];
    },
  };
}

function createMemoryWorkspaceFs(options?: {
  folderless?: boolean;
  onMkdir?: (dirPath: string) => void;
}): WorkspaceFsCapability {
  const files = new Map<string, string>();
  const failIfFolderless = () => {
    if (options?.folderless) {
      const err = new Error("This Space has no attached folder.") as Error & {
        code?: string;
        status?: number;
      };
      err.code = "space_root_missing";
      err.status = 409;
      throw err;
    }
  };
  return {
    async readFile(relPath: string) {
      failIfFolderless();
      const content = files.get(relPath);
      if (content === undefined) {
        const err = new Error(`ENOENT: ${relPath}`) as Error & { code?: string };
        err.code = "ENOENT";
        throw err;
      }
      return content;
    },
    async readBytes(relPath: string) {
      return Buffer.from(await this.readFile(relPath), "utf8");
    },
    async writeFile(relPath: string, content: string) {
      failIfFolderless();
      files.set(relPath, content);
    },
    async listDir(dir = ".") {
      failIfFolderless();
      const prefix = dir === "." ? "" : `${dir.replace(/\/+$/, "")}/`;
      const out: Array<{ name: string; path: string; kind: string }> = [];
      for (const filePath of files.keys()) {
        if (prefix && !filePath.startsWith(prefix)) continue;
        const rest = prefix ? filePath.slice(prefix.length) : filePath;
        if (!rest.includes("/")) {
          out.push({ name: rest, path: filePath, kind: "file" });
        }
      }
      return out;
    },
    async stat(targetPath: string) {
      const content = await this.readFile(targetPath);
      return {
        path: targetPath,
        kind: "file",
        size: Buffer.byteLength(content, "utf8"),
        modifiedAt: new Date().toISOString(),
      };
    },
    async mkdir(dirPath: string) {
      failIfFolderless();
      options?.onMkdir?.(dirPath);
    },
    async deleteFile(targetPath: string) {
      failIfFolderless();
      files.delete(targetPath);
    },
  };
}

class FakeWebSocket extends EventEmitter implements HostWebSocketConnection {
  readonly sent: string[] = [];
  closed = false;
  constructor(
    public readonly id: string,
    public readonly path: string,
  ) {
    super();
  }
  readonly headers = {};
  send(data: string | Uint8Array | Buffer): void {
    this.sent.push(
      typeof data === "string" ? data : Buffer.from(data).toString("utf8"),
    );
  }
  close(): void {
    this.closed = true;
    this.emit("close", 1000, "");
  }
}

function buildAgHubUri(
  contextSlug: string,
  kind: string,
  slug: string,
  refKind?: string,
): string {
  if (kind === "subject") return `aghub://contexts/${contextSlug}/subjects/${slug}`;
  if (kind === "decision") return `aghub://contexts/${contextSlug}/decisions/${slug}`;
  if (kind === "constraint") return `aghub://contexts/${contextSlug}/constraints/${slug}`;
  if (kind === "open_question") return `aghub://contexts/${contextSlug}/questions/${slug}`;
  if (kind === "reference") {
    return `aghub://contexts/${contextSlug}/references/${refKind ?? "sources"}/${slug}`;
  }
  return `aghub://contexts/${contextSlug}/${kind}/${slug}`;
}

function createFakeAghub(mode: "rw" | "ro" = "rw"): {
  api: AghubCapability;
  changesets: Array<{
    contextId?: string;
    reason: string;
    operations: readonly Record<string, unknown>[];
  }>;
  proposals: Array<Record<string, unknown>>;
  resources: Array<Record<string, unknown>>;
} {
  const changesets: Array<{
    contextId?: string;
    reason: string;
    operations: readonly Record<string, unknown>[];
  }> = [];
  const proposals: Array<Record<string, unknown>> = [];
  const resources: Array<Record<string, unknown>> = [
    {
      id: "res-ds-1",
      contextId: "ctx-1",
      uri: "aghub://contexts/acme-q3/subjects/design-system",
      kind: "subject",
      title: "Design System",
      revision: 2,
      l0Abstract: "Brand design tokens and workbench layout conventions.",
      payload: {
        codePaths: ["styles/tokens.css"],
        aliases: ["Brand Tokens"],
      },
    },
    {
      id: "res-con-1",
      contextId: "ctx-1",
      uri: "aghub://contexts/acme-q3/constraints/one-accent-palette",
      kind: "constraint",
      title: "One Accent Palette Rule",
      revision: 1,
      l0Abstract: "Use semantic palette tokens only.",
      payload: {
        rule: "All canvas colors must bind to semantic design tokens from the brand palette.",
        rationale: "Enforces Aura Native Workbench visual discipline.",
        enforcement: "hard",
        appliesToPaths: ["designs/"],
      },
    },
  ];

  const mount: AgHubMountSummary = {
    id: "mnt-1",
    contextId: "ctx-1",
    contextUri: "aghub://contexts/acme-q3",
    mode,
    isPrimary: true,
    context: {
      id: "ctx-1",
      slug: "acme-q3",
      uri: "aghub://contexts/acme-q3",
      title: "Acme Q3 Product",
      charter: "Design & engineering workspace for Acme Q3.",
      primaryLanguage: "en",
      headRevision: 5,
    },
  };

  const api: AghubCapability = {
    async listMounts() {
      return [mount];
    },
    async listResources() {
      return resources;
    },
    async readResource(input) {
      const found = resources.find((r) => r.uri === input.uri);
      if (!found) return { found: false, uri: input.uri };
      if (input.uri === "aghub://contexts/acme-q3/subjects/design-system") {
        return {
          found: true,
          uri: input.uri,
          resource: found,
          sections: [
            {
              sectionSlug: "tokens",
              heading: "Design Tokens",
              summary: "Brand palette tokens",
              bodyMd: [
                "| Token | Category | Value |",
                "| :--- | :--- | :--- |",
                "| `color.brand-primary` | color | `#3d63dd` |",
              ].join("\n"),
            },
          ],
        };
      }
      return { found: true, uri: input.uri, resource: found, sections: [] };
    },
    async commitChangeset(input) {
      changesets.push(input);
      // Validate strict AgHubStore ChangesetOperation invariants and mirror created resources.
      for (const op of input.operations) {
        if (op.op === "create") {
          expect(typeof op.slug).toBe("string");
          expect(typeof op.kind).toBe("string");
          expect(typeof op.title).toBe("string");
          expect(typeof op.l0Abstract).toBe("string");
          const uri = buildAgHubUri(
            "acme-q3",
            String(op.kind),
            String(op.slug),
            typeof op.refKind === "string" ? op.refKind : undefined,
          );
          resources.push({
            id: `res-${resources.length + 1}`,
            contextId: "ctx-1",
            uri,
            kind: op.kind,
            title: op.title,
            revision: 1,
            payload: op.payload,
          });
        } else if (op.op === "patch_section") {
          expect(typeof op.uri).toBe("string");
          expect(typeof op.sectionSlug).toBe("string");
          expect(typeof op.bodyMd).toBe("string");
        } else if (op.op === "update" || op.op === "supersede") {
          expect(typeof op.uri).toBe("string");
          if (op.op === "supersede") {
            expect(typeof op.title).toBe("string");
            expect(typeof op.l0Abstract).toBe("string");
          }
        }
      }
      return { ok: true, changesetId: `cs-${changesets.length}` };
    },
    async createProposal(input) {
      proposals.push(input as unknown as Record<string, unknown>);
      return { ok: true, proposalId: `prop-${proposals.length}` };
    },
  };

  return { api, changesets, proposals, resources };
}

describe("@aura-community/crystal-design", () => {
  it("declares valid Aura plugin.json and module aura-app.json manifests with version parity and static SDK imports", () => {
    const plugin = JSON.parse(readFileSync(PLUGIN_MANIFEST_PATH, "utf8")) as {
      name: string;
      version: string;
      license: string;
      extensions: {
        "com.progressushk.aura": {
          kind: string;
          modules: string[];
          engines: { aura: string };
        };
      };
    };
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      id: string;
      version: string;
      entries: { ui: string; backend?: string };
      permissions: Record<string, unknown>;
      contributes: {
        views: Array<{ id: string; surface: string }>;
        agentTools: Array<{ name: string }>;
      };
    };

    expect(plugin.name).toBe("cryistal.crystal-design");
    expect(plugin.license).toBe("AGPL-3.0-only");
    expect(plugin.extensions["com.progressushk.aura"].kind).toBe("plugin");
    expect(plugin.extensions["com.progressushk.aura"].modules).toContain(
      "./modules/crystal-design",
    );
    expect(manifest.version).toBe(plugin.version);
    expect(manifest.id).toMatch(/^[a-z][a-z0-9-]{1,47}$/);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(manifest.entries.ui).toBe("dist/ui.js");
    expect(manifest.entries.backend).toBe("dist/backend.cjs");
    expect(manifest.permissions.wasm).toBe(true);
    expect(manifest.permissions.aghub).toBe("rw");
    expect(manifest.permissions["workspace.fs"]).toBe("space-root");
    expect(manifest.permissions["ai.roles"]).toBeUndefined();
    expect(manifest.contributes.views.map((v) => v.surface)).toEqual([
      "space-module",
      "artifact-tab",
    ]);
    for (const tool of manifest.contributes.agentTools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
    }

    const compositionSrc = readFileSync(
      path.resolve(__dirname, "../src/ui/full/auraProductComposition.ts"),
      "utf8",
    );
    // Implements Crystal's full PasswordAuthApi without unsafe casts and uses offline local-library mode.
    expect(compositionSrc).not.toContain("as unknown as");
    expect(compositionSrc).toContain('status: "failed"');
    expect(compositionSrc).toContain("providerSignIn: () => null");
    expect(compositionSrc).toContain("listProviders:");
    expect(compositionSrc).toContain("register:");
    expect(compositionSrc).toContain("confirm:");
    expect(compositionSrc).toContain("forgotPassword:");
    expect(compositionSrc).toContain("resetPassword:");
    expect(compositionSrc).toContain("resendVerification:");

    const clientHostSrc = readFileSync(
      path.resolve(__dirname, "../src/ui/full/createAuraCrystalClientHost.ts"),
      "utf8",
    );
    expect(clientHostSrc).toContain("localLibraryIdentity:");

    // AccountMenu override removes cloud Sign in / Sign out items cleanly.
    const accountMenuSrc = readFileSync(
      path.resolve(__dirname, "../src/ui/full/AuraAccountMenu.tsx"),
      "utf8",
    );
    expect(accountMenuSrc).not.toContain("Sign in");
    expect(accountMenuSrc).not.toContain("Sign out");
    expect(accountMenuSrc).toContain("Settings");

    const viteFullSrc = readFileSync(
      path.resolve(__dirname, "../vite.full.config.ts"),
      "utf8",
    );
    expect(viteFullSrc).toContain("@/features/auth/account-menu/AccountMenu");
    expect(viteFullSrc).toContain("AuraAccountMenu.tsx");
    expect(viteFullSrc).toContain("@repo/crystal-format");

    // Static @aura/app-sdk imports prevent missing aura:init handshake on iframe.onload.
    for (const entryRel of [
      "../src/ui/index.tsx",
      "../src/ui/full/crystal-full-entry.tsx",
    ]) {
      const uiSrc = readFileSync(path.resolve(__dirname, entryRel), "utf8");
      expect(uiSrc).toMatch(/import\s+\{[^}]*\baura\b[^}]*\}\s+from\s+"@aura\/app-sdk"/);
      expect(uiSrc).not.toContain('import("@aura/app-sdk")');
    }
  });

  it("builds Aura-router-compatible /api/ws/doc WebSocket URLs and aura-nonce subprotocols", () => {
    expect(
      buildLiveSyncWebSocketUrl(
        "http:",
        "abc123def456-crystal-design.localhost:41234",
        "checkout flow",
      ),
    ).toBe(
      "ws://abc123def456-crystal-design.localhost:41234/api/ws/doc/checkout%20flow",
    );
    expect(buildLiveSyncProtocols("nonce_abc")).toEqual([
      "aura-ws",
      "aura-nonce.nonce_abc",
    ]);
    expect(buildLiveSyncProtocols(undefined)).toEqual(["aura-ws"]);
  });

  it("normalizes legacy shorthand .crystal markup into Crystal v1 format and extracts native v1 tokens", () => {
    const legacyStagingSample = `<Crystal title="Aura 工作區首頁" format="1">
<Tokens>
<Token name="color.ink" category="color" value="#192A28" />
<Token name="radius.control" category="radius" value="6px" />
</Tokens>
<Page id="page-1" name="工作區首頁">
<Frame id="frame-root" name="Aura Home" x={0} y={0} w={1280} h={800} fill="#FAF9F4">
<Text id="logo" x={56} y={21} content="✳ Aura" fontSize={28} fontWeight={800} color="$color.ink" />
<Rect id="search" x={912} y={20} w={248} h={40} radius={20} fill="#EEEDE6" />
<Ellipse id="avatar" x={1184} y={20} w={40} h={40} fill="#D7D0FF" />
</Frame>
</Page>
</Crystal>`;

    const normalized = normalizeCrystalSourceForFormat(legacyStagingSample);
    expect(normalized).toContain('<Crystal version="1" baseFontSize={16}>');
    expect(normalized).not.toContain('format="1"');
    expect(normalized).toContain('color.ink: color = "#192A28"');
    expect(normalized).toContain('radius.control: borderRadius = "6px"');
    expect(normalized).toContain('fill="{color.ink}"');
    expect(normalized).toContain(
      '<p><span size={28} weight={800}>✳ Aura</span></p></Text>',
    );

    // Starter template uses native Crystal v1 syntax and extracts tokens cleanly.
    const starter = createStarterCrystalSource("Design System");
    expect(starter).toContain('<Crystal version="1" baseFontSize={16}>');
    const tokens = extractCrystalTokensFromSource(starter);
    expect(tokens.map((t) => t.name)).toContain("color.workbench-blue");
    expect(tokens.map((t) => t.name)).toContain("radius.control");
  });

  it("persists .crystal files to workspace.fs, broadcasts /api/ws/doc updates (including wildcard *), normalizes HTTP routes, and emits Aura Deliverable Cards", async () => {
    const fs = createMemoryWorkspaceFs();
    const state = createMemoryState();
    const { api: aghub } = createFakeAghub("rw");
    const ctx: ModuleActivationContext = {
      moduleId: "crystal-design",
      workspace: { fs },
      state,
      aghub,
    };

    const mod = activate(ctx);
    const ws = new FakeWebSocket("ws-1", "/api/ws/doc/checkout");
    const wildcardWs = new FakeWebSocket("ws-all", "/api/ws/doc/*");
    mod.websocket(ws, { path: "/api/ws/doc/checkout", headers: {} });
    mod.websocket(wildcardWs, { path: "/api/ws/doc/*", headers: {} });

    // Both /api/health and /health work via route normalization.
    expect((await mod.fetch(new Request("http://localhost/api/health"))).status).toBe(200);
    expect((await mod.fetch(new Request("http://localhost/health"))).status).toBe(200);

    const longDataUrl = `data:image/png;base64,${"A".repeat(400)}`;
    const source = `<Crystal title="Checkout"><Page id="p1" name="Checkout Flow"><Frame id="f1" name="Cart Summary" fill="#ff00aa"><Image src="${longDataUrl}" /></Frame></Page></Crystal>`;

    const patchRes = (await mod.tools.crystal_patch_design!({
      designId: "checkout",
      title: "Checkout Flow",
      crystalSource: source,
      summary: "Created Cart Summary screen",
    })) as {
      ok: boolean;
      filePath: string;
      deliverable: {
        id: string;
        target: { tab: string; params?: Record<string, unknown> };
        producer: { kind: string; moduleId: string };
      };
    };

    expect(patchRes.ok).toBe(true);
    expect(patchRes.filePath).toBe("designs/checkout.crystal");
    expect(patchRes.deliverable.id).toBe("crystal-design:checkout");
    expect(patchRes.deliverable.producer).toEqual({
      kind: "code-module",
      moduleId: "crystal-design",
    });
    expect(patchRes.deliverable.target.tab).toBe("code-mod:crystal-design:preview");

    // Verify file written to Space folder
    const diskContent = await fs.readFile("designs/checkout.crystal");
    expect(diskContent).toBe(source);

    // Verify WebSocket broadcast reached both design-scoped and wildcard (`*`) subscribers
    expect(
      ws.sent.some((raw) => raw.includes('"type":"design_updated"')),
    ).toBe(true);
    expect(
      wildcardWs.sent.some((raw) => raw.includes('"designId":"checkout"')),
    ).toBe(true);

    // Verify crystal_read_design elides large inline base64 data URLs
    const readRes = (await mod.tools.crystal_read_design!({
      designId: "checkout",
    })) as { crystalSource: string; pages: Array<{ frameNames: string[] }> };
    expect(readRes.crystalSource).toContain("asset:image/png;");
    expect(readRes.crystalSource).not.toContain("AAAA".repeat(50));
    expect(readRes.pages[0]?.frameNames).toEqual(["Cart Summary"]);

    await mod.deactivate();
  });

  it("validates agent tool inputs with Zod and rejects path traversal in outputPath", async () => {
    const fs = createMemoryWorkspaceFs();
    const state = createMemoryState();
    const mod = activate({ workspace: { fs }, state });

    await expect(mod.tools.crystal_read_design!({})).rejects.toThrow(
      /Invalid arguments for crystal_read_design/,
    );
    await expect(
      mod.tools.crystal_export_assets!({
        designId: "checkout",
        format: "crystal",
        outputPath: "../outside.crystal",
      }),
    ).rejects.toThrow(/Invalid arguments for crystal_export_assets/);
    await expect(
      mod.tools.crystal_manage_tokens!({
        designId: "checkout",
        action: "invalid_action",
      }),
    ).rejects.toThrow(/Invalid arguments for crystal_manage_tokens/);
  });

  it("falls back cleanly to aura.state in folderless Spaces and handles concurrent cold hydration", async () => {
    const fs = createMemoryWorkspaceFs({ folderless: true });
    const state = createMemoryState(5);
    const mod = activate({ workspace: { fs }, state });

    const createResp = await mod.fetch(
      new Request("http://localhost/api/designs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Folderless Sketch" }),
      }),
    );
    expect(createResp.status).toBe(201);
    const created = (await createResp.json()) as {
      design: { id: string; filePath: string | null };
    };
    expect(created.design.filePath).toBeNull();

    // Folderless binary export returns 409 space_root_missing cleanly.
    const modWithWriteBytes = activate({
      workspace: {
        fs: {
          ...fs,
          async writeBytes() {
            const err = new Error("No attached folder") as Error & {
              code?: string;
              status?: number;
            };
            err.code = "space_root_missing";
            err.status = 409;
            throw err;
          },
        },
      },
      state,
    });
    const export409 = await modWithWriteBytes.fetch(
      new Request("http://localhost/api/exports/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: "preview.png",
          bytesBase64: Buffer.from([1, 2, 3]).toString("base64"),
        }),
      }),
    );
    expect(export409.status).toBe(409);

    // Simulate Aura restart with concurrent requests hitting cold hydration at once.
    const mod2 = activate({ workspace: { fs }, state });
    const [respA, respB] = await Promise.all([
      mod2.fetch(new Request("http://localhost/api/designs")),
      mod2.fetch(
        new Request(`http://localhost/api/designs/${encodeURIComponent(created.design.id)}`),
      ),
    ]);
    const listed = (await respA.json()) as { designs: Array<{ id: string }> };
    expect(listed.designs.map((d) => d.id)).toContain(created.design.id);
    expect(respB.status).toBe(200);
  });

  it("supports bidirectional AgHub Context feed with Aura AgHubStore-compliant schemas: pull tokens via VFS, lint constraints, commit rw changeset, and supersede resolved comment questions", async () => {
    const fs = createMemoryWorkspaceFs();
    const state = createMemoryState();
    const fakeAghub = createFakeAghub("rw");
    const mod = activate({ workspace: { fs }, state, aghub: fakeAghub.api });

    // Create a design with an unbound raw hex color
    await mod.tools.crystal_patch_design!({
      designId: "onboarding",
      title: "Onboarding",
      crystalSource: `<Crystal title="Onboarding"><Page id="p1" name="Welcome"><Frame id="f1" name="Hero" fill="#ff0099" /></Page></Crystal>`,
    });

    // Pull brand tokens from AgHub subjects/design-system (hydrated via readResource sections)
    const pullRes = (await mod.commands["crystal.pullTokensFromAghub"]!({
      designId: "onboarding",
    })) as { imported: number; tokens: Array<{ name: string; value: string }> };
    expect(pullRes.imported).toBe(1);
    expect(pullRes.tokens[0]?.name).toBe("color.brand-primary");

    // Lint catches the unbound raw hex `#ff0099` against AgHub's One Accent constraint (`payload.rule`)
    const lintResp = await mod.fetch(
      new Request("http://localhost/api/designs/onboarding/lint"),
    );
    const lintData = (await lintResp.json()) as {
      findings: Array<{ target?: string }>;
    };
    expect(lintData.findings.some((f) => f.target === "#ff0099")).toBe(true);

    // Pin an open canvas review comment
    const commentRes = (await mod.tools.crystal_manage_comments!({
      designId: "onboarding",
      action: "create",
      pageId: "p1",
      nodeId: "f1",
      body: "Should onboarding support SSO sign-in on step 1?",
    })) as { thread: { id: string } };

    // Sync to AgHub via HTTP user action (rw mount -> atomic commitChangeset)
    const syncResp = await mod.fetch(
      new Request("http://localhost/api/designs/onboarding/sync-aghub", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "changeset",
          settledDecision: {
            title: "Single-column welcome card",
            rationale: "Keeps first-run focus clear on 1280px laptop viewports.",
            alternatives: ["Two-column split hero", "Fullscreen modal carousel"],
          },
        }),
      }),
    );
    expect(syncResp.status).toBe(200);
    const syncData = (await syncResp.json()) as {
      operationsApplied: number;
      sync: {
        mode: string;
        subjectUri: string;
        referenceUri: string;
        decisionUris: string[];
        questionUris: string[];
      };
    };

    expect(syncData.sync.mode).toBe("changeset");
    expect(syncData.operationsApplied).toBe(4); // subject + reference + decision + open_question
    expect(syncData.sync.subjectUri).toBe(
      "aghub://contexts/acme-q3/subjects/ui-onboarding",
    );
    expect(syncData.sync.referenceUri).toBe(
      "aghub://contexts/acme-q3/references/sources/design-onboarding",
    );
    expect(syncData.sync.decisionUris).toHaveLength(1);
    expect(syncData.sync.questionUris).toHaveLength(1);
    expect(fakeAghub.changesets).toHaveLength(1);

    // Verify exact Aura AgHubStore resource payload schemas
    const firstCsOps = fakeAghub.changesets[0]!.operations;
    const subjectOp = firstCsOps.find((o) => o.kind === "subject")!;
    expect(subjectOp.slug).toBe("ui-onboarding");
    expect(Array.isArray(subjectOp.sections)).toBe(true);
    const sections = subjectOp.sections as Array<Record<string, unknown>>;
    expect(sections.map((s) => s.sectionSlug)).toEqual(["ui-design", "tokens"]);
    expect(typeof sections[0]?.bodyMd).toBe("string");

    const refOp = firstCsOps.find((o) => o.kind === "reference")!;
    expect(refOp.refKind).toBe("sources");
    expect((refOp.payload as Record<string, unknown>).refKind).toBe("sources");
    expect((refOp.payload as Record<string, unknown>).provider).toBe("file");

    const decOp = firstCsOps.find((o) => o.kind === "decision")!;
    const decPayload = decOp.payload as {
      decision: string;
      alternatives: Array<{ option: string; reasonRejected: string }>;
    };
    expect(decPayload.decision).toBe("Single-column welcome card");
    expect(decPayload.alternatives[0]).toMatchObject({
      option: "Two-column split hero",
      reasonRejected: expect.any(String),
    });

    const qOp = firstCsOps.find((o) => o.kind === "open_question")!;
    expect((qOp.payload as Record<string, unknown>).question).toContain("SSO");
    const qFacts = qOp.facts as Array<Record<string, unknown>>;
    expect(qFacts[0]?.origin).toBe("user_confirmed");

    // Resolve the comment thread and re-sync -> should patch both subject sections + supersede open_question
    await mod.tools.crystal_manage_comments!({
      designId: "onboarding",
      action: "resolve",
      threadId: commentRes.thread.id,
    });
    const resyncResp = await mod.fetch(
      new Request("http://localhost/api/designs/onboarding/sync-aghub", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "changeset" }),
      }),
    );
    const resyncData = (await resyncResp.json()) as {
      plannedOperations: Array<{ action: string; kind: string; uri: string }>;
    };
    expect(
      resyncData.plannedOperations.some(
        (op) => op.kind === "open_question" && op.action === "supersede",
      ),
    ).toBe(true);
    expect(
      resyncData.plannedOperations.filter(
        (op) => op.kind === "subject" && op.action === "patch_section",
      ),
    ).toHaveLength(2);
  });

  it("enforces ADR 0029 governance: routes ro mount syncs through createProposal with nested proposedPayload", async () => {
    const fs = createMemoryWorkspaceFs();
    const state = createMemoryState();
    const fakeAghub = createFakeAghub("ro");
    const mod = activate({ workspace: { fs }, state, aghub: fakeAghub.api });

    await mod.tools.crystal_patch_design!({
      designId: "brand-kit",
      title: "Brand Kit",
      crystalSource: `<Crystal title="Brand Kit"><Page id="p1" name="Palette" /></Crystal>`,
    });

    const syncRes = (await mod.tools.crystal_sync_aghub!({
      designId: "brand-kit",
      mode: "changeset", // Even if changeset requested, ro mount MUST downgrade to proposal
    })) as { sync: { mode: string }; proposalsCreated: number };

    expect(syncRes.sync.mode).toBe("proposal");
    expect(syncRes.proposalsCreated).toBeGreaterThanOrEqual(2);
    expect(fakeAghub.changesets).toHaveLength(0);
    expect(fakeAghub.proposals).toHaveLength(syncRes.proposalsCreated);
    expect(fakeAghub.proposals[0]?.governanceReason).toBe(
      "ro_mount_suggestion",
    );
    const firstProposed = fakeAghub.proposals[0]?.proposedPayload as Record<
      string,
      unknown
    >;
    expect(typeof firstProposed.title).toBe("string");
    expect(typeof firstProposed.l0Abstract).toBe("string");
    expect(firstProposed.payload).toBeTruthy();
  });

  it("persists Crystal LocalLibrary journals, CAS KV, reservations, binary exports (with mkdir + filename sanitization), and AgHub VFS read routes", async () => {
    const writtenBinaries = new Map<string, string>();
    const createdDirs: string[] = [];
    const fs: WorkspaceFsCapability = {
      ...createMemoryWorkspaceFs({ onMkdir: (dir) => createdDirs.push(dir) }),
      async writeBytes(relPath: string, bytes: Uint8Array | Buffer | string) {
        writtenBinaries.set(
          relPath,
          typeof bytes === "string"
            ? bytes
            : Buffer.from(bytes).toString("base64"),
        );
      },
    };
    const state = createMemoryState(2);
    const baseAghub = createFakeAghub("rw");
    const enhancedAghub: AghubCapability = {
      ...baseAghub.api,
      async listTree() {
        return [{ uri: "aghub://contexts/acme-q3/subjects/design-system" }];
      },
      async getOverview(input) {
        return { uri: input.uri, summary: "L1 overview" };
      },
      async readResource(input) {
        return {
          uri: input.uri,
          section: input.section ?? null,
          body: "L2 body",
        };
      },
      async getWhy(input) {
        return { uri: input.uri, facts: ["Evidence A"] };
      },
      async assembleMountPack() {
        return { markdown: "# L0 Mount Pack" };
      },
    };

    const mod = activate({ workspace: { fs }, state, aghub: enhancedAghub });

    // 1. Health reports enhanced capabilities
    const health = (await (
      await mod.fetch(new Request("http://localhost/api/health"))
    ).json()) as { hasWriteBytes: boolean; hasAghubVfs: boolean };
    expect(health.hasWriteBytes).toBe(true);
    expect(health.hasAghubVfs).toBe(true);

    // 2. LocalLibrary concurrent open + reserve + append -> restart -> reload durability
    const [openResp, reserveResp] = await Promise.all([
      mod.fetch(
        new Request("http://localhost/api/library/open", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ libraryId: "lib-space-1" }),
        }),
      ),
      mod.fetch(
        new Request("http://localhost/api/library/reservations/reserve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId: "ws-1", attemptId: "att-1" }),
        }),
      ),
    ]);
    expect(openResp.status).toBe(200);
    const reserve = (await reserveResp.json()) as {
      token: string;
      libraryId: string;
      workspaceId: string;
      attemptId: string;
    };
    expect(reserve.workspaceId).toBe("ws-1");

    const appendRes = (await (
      await mod.fetch(
        new Request("http://localhost/api/library/streams/append", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            streamId: "ws-1",
            operationId: "op-1",
            updateBase64: Buffer.from("yjs-delta-1").toString("base64"),
          }),
        }),
      )
    ).json()) as { sequence: string };
    expect(appendRes.sequence).toBe("1");

    // CAS KV write
    const casRes = (await (
      await mod.fetch(
        new Request("http://localhost/api/library/kv/cas", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            key: "meta:title",
            expectedVersion: null,
            valueBase64: Buffer.from("hello").toString("base64"),
          }),
        }),
      )
    ).json()) as { applied: boolean; version: string };
    expect(casRes.applied).toBe(true);

    // Simulate Aura restart against same aura.state
    const modAfterRestart = activate({
      workspace: { fs },
      state,
      aghub: enhancedAghub,
    });
    const loadedStream = (await (
      await modAfterRestart.fetch(
        new Request("http://localhost/api/library/streams/ws-1"),
      )
    ).json()) as { updatesBase64: string[] };
    expect(loadedStream.updatesBase64).toEqual([
      Buffer.from("yjs-delta-1").toString("base64"),
    ]);

    // 3. Binary export save creates designs/exports and sanitizes traversal paths
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const exportResp = await modAfterRestart.fetch(
      new Request("http://localhost/api/exports/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: "../../hero.png",
          bytesBase64: pngBase64,
        }),
      }),
    );
    expect(exportResp.status).toBe(200);
    expect(createdDirs).toContain("designs/exports");
    expect(writtenBinaries.get("designs/exports/hero.png")).toBe(pngBase64);

    // 4. AgHub VFS read endpoints
    const treeData = (await (
      await modAfterRestart.fetch(new Request("http://localhost/api/aghub/tree"))
    ).json()) as { available: boolean; nodes: unknown[] };
    expect(treeData.available).toBe(true);
    expect(treeData.nodes).toHaveLength(1);

    const readData = (await (
      await modAfterRestart.fetch(
        new Request(
          "http://localhost/api/aghub/read?uri=aghub://contexts/acme-q3/subjects/design-system&section=tokens",
        ),
      )
    ).json()) as { resource: { section: string; body: string } };
    expect(readData.resource).toMatchObject({
      section: "tokens",
      body: "L2 body",
    });

    // 5. Raw binary streaming via GET /api/workspace/file?path=...
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.readBytes = async (relPath: string) => {
      if (relPath === "assets/hero.png") return pngBytes;
      throw Object.assign(new Error(`ENOENT: ${relPath}`), { code: "ENOENT" });
    };
    fs.stat = async () => ({
      path: ".",
      kind: "directory",
      size: 0,
      modifiedAt: new Date().toISOString(),
    });

    const healthResp = (await (
      await modAfterRestart.fetch(new Request("http://localhost/api/health"))
    ).json()) as { hasWorkspaceFolder: boolean; hasReadBytes: boolean };
    expect(healthResp.hasWorkspaceFolder).toBe(true);
    expect(healthResp.hasReadBytes).toBe(true);

    const fileResp = await modAfterRestart.fetch(
      new Request("http://localhost/api/workspace/file?path=assets/hero.png"),
    );
    expect(fileResp.status).toBe(200);
    expect(fileResp.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await fileResp.arrayBuffer())).toEqual(pngBytes);

    const traversalResp = await modAfterRestart.fetch(
      new Request("http://localhost/api/workspace/file?path=../secret.txt"),
    );
    expect(traversalResp.status).toBe(400);

    const missingResp = await modAfterRestart.fetch(
      new Request("http://localhost/api/workspace/file?path=assets/missing.png"),
    );
    expect(missingResp.status).toBe(404);

    // ClientHost hooks pickFiles through aura.ui.pickSpaceFiles + /api/workspace/file.
    const clientHostSrc = readFileSync(
      path.resolve(__dirname, "../src/ui/full/createAuraCrystalClientHost.ts"),
      "utf8",
    );
    expect(clientHostSrc).toContain("sdk?.ui?.pickSpaceFiles");
    expect(clientHostSrc).toContain("/api/workspace/file?path=");
  });
});
