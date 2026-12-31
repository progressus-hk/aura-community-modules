import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import activate from "../modules/crystal-design/src/backend/index";
import type {
  AghubCapability,
  HostWebSocketConnection,
  ModuleActivationContext,
  StateCapability,
  WorkspaceFsCapability,
} from "../modules/crystal-design/src/backend/host-types";
import type { AgHubMountSummary } from "../modules/crystal-design/src/shared/types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_MANIFEST_PATH = path.resolve(__dirname, "../plugin.json");
const MANIFEST_PATH = path.resolve(__dirname, "../modules/crystal-design/aura-app.json");

function createMemoryState(): StateCapability {
  const store = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (store.get(key) as T | undefined) ?? null;
    },
    async set(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return [...store.keys()];
    },
  };
}

function createMemoryWorkspaceFs(options?: {
  folderless?: boolean;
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
    async mkdir() {
      failIfFolderless();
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
    this.sent.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }
  close(): void {
    this.closed = true;
    this.emit("close", 1000, "");
  }
}

function createFakeAghub(mode: "rw" | "ro" = "rw"): {
  api: AghubCapability;
  changesets: unknown[];
  proposals: unknown[];
  resources: Array<Record<string, unknown>>;
} {
  const changesets: unknown[] = [];
  const proposals: unknown[] = [];
  const resources: Array<Record<string, unknown>> = [
    {
      id: "res-ds-1",
      contextId: "ctx-1",
      uri: "aghub://contexts/acme-q3/subjects/design-system",
      kind: "subject",
      title: "Design System",
      l0Abstract: "Brand design tokens and workbench layout conventions.",
      payload: {
        tokens: [
          {
            name: "color.brand-primary",
            category: "color",
            value: "#3d63dd",
            theme: "light",
          },
        ],
      },
    },
    {
      id: "res-con-1",
      contextId: "ctx-1",
      uri: "aghub://contexts/acme-q3/constraints/one-accent-palette",
      kind: "constraint",
      title: "One Accent Palette Rule",
      l0Abstract:
        "All canvas colors must bind to semantic design tokens from the brand palette.",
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
    async commitChangeset(input) {
      changesets.push(input);
      // Mirror created open_question resources so subsequent resolve syncs can supersede them.
      for (const op of input.operations) {
        if (op.op === "create" && typeof op.uri === "string") {
          resources.push({
            id: `res-${resources.length + 1}`,
            contextId: "ctx-1",
            uri: op.uri,
            kind: op.kind,
            title: op.title,
            payload: op.payload,
          });
        }
      }
      return { ok: true, changesetId: `cs-${changesets.length}` };
    },
    async createProposal(input) {
      proposals.push(input);
      return { ok: true, proposalId: `prop-${proposals.length}` };
    },
  };

  return { api, changesets, proposals, resources };
}

describe("@aura-community/crystal-design", () => {
  it("declares valid Aura plugin.json and module aura-app.json manifests with version parity", () => {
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
    expect(manifest.contributes.views.map((v) => v.surface)).toEqual([
      "space-module",
      "artifact-tab",
    ]);
    for (const tool of manifest.contributes.agentTools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
    }

    const compositionSrc = readFileSync(
      path.resolve(
        __dirname,
        "../modules/crystal-design/src/ui/full/auraProductComposition.ts",
      ),
      "utf8",
    );
    const revMatch = /revision:\s*"([^"]+)"/.exec(compositionSrc);
    expect(revMatch?.[1]).toMatch(/^(0|[1-9][0-9]*)$/);
  });

  it("persists .crystal files to workspace.fs, broadcasts WebSocket updates, and emits Aura Deliverable Cards", async () => {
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
    const ws = new FakeWebSocket("ws-1", "/ws/doc/checkout");
    mod.websocket(ws, { path: "/ws/doc/checkout", headers: {} });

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

    // Verify WebSocket broadcast reached connected canvas
    expect(
      ws.sent.some((raw) => raw.includes('"type":"design_updated"')),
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

  it("falls back cleanly to aura.state in folderless Spaces", async () => {
    const fs = createMemoryWorkspaceFs({ folderless: true });
    const state = createMemoryState();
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

    // Re-activate fresh instance against same aura.state (simulating Aura restart)
    const mod2 = activate({ workspace: { fs }, state });
    const listResp = await mod2.fetch(new Request("http://localhost/api/designs"));
    const listed = (await listResp.json()) as { designs: Array<{ id: string }> };
    expect(listed.designs.map((d) => d.id)).toContain(created.design.id);
  });

  it("supports bidirectional AgHub Context feed: pull tokens, lint constraints, commit rw changeset, and supersede resolved comment questions", async () => {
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

    // Pull brand tokens from AgHub subjects/design-system
    const pullRes = (await mod.commands["crystal.pullTokensFromAghub"]!({
      designId: "onboarding",
    })) as { imported: number; tokens: Array<{ name: string; value: string }> };
    expect(pullRes.imported).toBe(1);
    expect(pullRes.tokens[0]?.name).toBe("color.brand-primary");

    // Lint catches the unbound raw hex `#ff0099` against AgHub's One Accent constraint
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

    // Resolve the comment thread and re-sync -> should supersede the AgHub open_question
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
      plannedOperations: Array<{ action: string; kind: string }>;
    };
    expect(
      resyncData.plannedOperations.some(
        (op) => op.kind === "open_question" && op.action === "supersede",
      ),
    ).toBe(true);
  });

  it("enforces ADR 0029 governance: routes ro mount syncs through createProposal", async () => {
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
    expect(
      (fakeAghub.proposals[0] as { governanceReason?: string }).governanceReason,
    ).toBe("ro_mount_suggestion");
  });

  it("persists Crystal LocalLibrary journals, CAS KV, reservations, binary exports, and AgHub VFS read routes", async () => {
    const writtenBinaries = new Map<string, string>();
    const fs: WorkspaceFsCapability = {
      ...createMemoryWorkspaceFs(),
      async writeBytes(relPath: string, bytesBase64: string) {
        writtenBinaries.set(relPath, bytesBase64);
      },
    };
    const state = createMemoryState();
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
        return { uri: input.uri, section: input.section ?? null, body: "L2 body" };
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

    // 2. LocalLibrary journal append -> restart -> reload durability
    await mod.fetch(
      new Request("http://localhost/api/library/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ libraryId: "lib-space-1" }),
      }),
    );
    const reserve = (await (
      await mod.fetch(
        new Request("http://localhost/api/library/reservations/reserve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceId: "ws-1", attemptId: "att-1" }),
        }),
      )
    ).json()) as { token: string; libraryId: string; workspaceId: string; attemptId: string };
    expect(reserve.libraryId).toBe("lib-space-1");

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
    const modAfterRestart = activate({ workspace: { fs }, state, aghub: enhancedAghub });
    const loadedStream = (await (
      await modAfterRestart.fetch(
        new Request("http://localhost/api/library/streams/ws-1"),
      )
    ).json()) as { updatesBase64: string[] };
    expect(loadedStream.updatesBase64).toEqual([
      Buffer.from("yjs-delta-1").toString("base64"),
    ]);

    // 3. Binary export save via workspace.fs.writeBytes
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const exportResp = await modAfterRestart.fetch(
      new Request("http://localhost/api/exports/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "hero.png", bytesBase64: pngBase64 }),
      }),
    );
    expect(exportResp.status).toBe(200);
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
    expect(readData.resource).toMatchObject({ section: "tokens", body: "L2 body" });
  });
});
