/**
 * Live `.crystal` workspace document hub for Aura's Space App Host.
 *
 * Dual-authority persistence (ADR 0027):
 * - Attached-folder Spaces: reads/writes human- and Git-friendly `.crystal` text
 *   files under `designs/<slug>.crystal` via `workspace.fs` while persisting
 *   comments, AgHub sync records, and optional Yjs snapshots in `aura.state`.
 * - Folderless Spaces (`space_root_missing`): transparently persists everything
 *   in `aura.state` so the module works offline and survives ephemeral router
 *   port changes across Aura restarts.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { randomUUID } from "node:crypto";
import {
  computeCrystalFingerprint,
  createStarterCrystalSource,
  extractCrystalTokensFromSource,
  inspectCrystalPages,
  slugifyAscii,
} from "../shared/crystal-parser";
import type {
  CanvasCommentThread,
  CommentAnchor,
  CrystalAghubSyncRecord,
  CrystalDesignDocument,
  CrystalDesignSummary,
  DesignToken,
  WsClientMessage,
  WsServerMessage,
} from "../shared/types";
import type {
  HostWebSocketConnection,
  StateCapability,
  WorkspaceFsCapability,
} from "./host-types";

const STATE_INDEX_KEY = "crystal:designs:index";
const STATE_DOC_PREFIX = "crystal:designs:doc:";
const DESIGNS_DIR = "designs";

function isSpaceRootMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown; status?: unknown };
  return (
    record.code === "space_root_missing" ||
    record.status === 409 ||
    (typeof record.message === "string" &&
      record.message.toLowerCase().includes("no attached folder"))
  );
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; status?: unknown };
  return record.code === "ENOENT" || record.status === 404;
}

function normalizeDesignId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^designs\//i, "")
    .replace(/\.crystal$/i, "");
  return slugifyAscii(cleaned, "design", 64);
}

function toSummary(doc: CrystalDesignDocument): CrystalDesignSummary {
  const { crystalSource, yjsSnapshotBase64: _yjs, ...rest } = doc;
  return {
    ...rest,
    openCommentCount: doc.comments.filter((c) => c.status === "open").length,
    tokenCount: doc.tokens.length,
    sourceBytes: Buffer.byteLength(crystalSource, "utf8"),
  };
}

function mergeTokens(
  existing: readonly DesignToken[],
  extracted: readonly DesignToken[],
): DesignToken[] {
  const map = new Map<string, DesignToken>();
  for (const token of existing) {
    map.set(`${token.theme ?? "default"}:${token.name}`, token);
  }
  for (const token of extracted) {
    map.set(`${token.theme ?? "default"}:${token.name}`, token);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export class CrystalDocumentHub {
  private readonly docs = new Map<string, CrystalDesignDocument>();
  private readonly subscribers = new Map<string, Set<HostWebSocketConnection>>();
  private readonly memoryState = new Map<string, unknown>();
  private hydratePromise: Promise<void> | null = null;

  constructor(
    private readonly workspaceFs?: WorkspaceFsCapability,
    private readonly state?: StateCapability,
  ) {}

  private async stateGet<T>(key: string): Promise<T | null> {
    if (this.state) {
      return this.state.get<T>(key);
    }
    return (this.memoryState.get(key) as T | undefined) ?? null;
  }

  private async stateSet(key: string, value: unknown): Promise<void> {
    if (this.state) {
      await this.state.set(key, value);
      return;
    }
    this.memoryState.set(key, value);
  }

  private async ensureHydrated(): Promise<void> {
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const index = (await this.stateGet<string[]>(STATE_INDEX_KEY)) ?? [];
        for (const id of index) {
          const saved = await this.stateGet<CrystalDesignDocument>(
            `${STATE_DOC_PREFIX}${id}`,
          );
          if (saved && typeof saved.id === "string") {
            this.docs.set(saved.id, saved);
          }
        }
        await this.discoverWorkspaceCrystalFiles();
      })().catch((err) => {
        this.hydratePromise = null;
        throw err;
      });
    }
    await this.hydratePromise;
  }

  /**
   * Scan `designs/*.crystal` inside the attached Space folder so files created
   * by Git, external editors, or Workspace Agents appear automatically.
   */
  async discoverWorkspaceCrystalFiles(): Promise<void> {
    if (!this.workspaceFs) return;
    let entries: Array<{ name: string; path: string; kind: string }>;
    try {
      entries = await this.workspaceFs.listDir(DESIGNS_DIR);
    } catch (error) {
      if (isSpaceRootMissing(error) || isNotFoundError(error)) {
        return;
      }
      return;
    }

    for (const entry of entries) {
      if (entry.kind !== "file" || !entry.name.endsWith(".crystal")) continue;
      const id = normalizeDesignId(entry.name);
      try {
        const source = await this.workspaceFs.readFile(entry.path);
        const fingerprint = computeCrystalFingerprint(source);
        const existing = this.docs.get(id);
        if (existing && existing.fingerprint === fingerprint) {
          if (existing.filePath !== entry.path) {
            existing.filePath = entry.path;
            await this.persistDoc(existing, false);
          }
          continue;
        }
        const now = new Date().toISOString();
        const extractedTokens = extractCrystalTokensFromSource(source);
        const next: CrystalDesignDocument = existing
          ? {
              ...existing,
              filePath: entry.path,
              version: existing.version + 1,
              fingerprint,
              updatedAt: now,
              crystalSource: source,
              pages: inspectCrystalPages(source),
              tokens: mergeTokens(existing.tokens, extractedTokens),
            }
          : {
              id,
              title: entry.name.replace(/\.crystal$/i, ""),
              filePath: entry.path,
              version: 1,
              fingerprint,
              createdAt: now,
              updatedAt: now,
              crystalSource: source,
              pages: inspectCrystalPages(source),
              tokens: extractedTokens,
              comments: [],
              aghubSync: null,
            };
        this.docs.set(id, next);
        await this.persistDoc(next, false);
      } catch {
        // Skip unreadable files without breaking the hub.
      }
    }
  }

  private async persistDoc(
    doc: CrystalDesignDocument,
    writeFileToWorkspace: boolean,
  ): Promise<void> {
    if (writeFileToWorkspace && this.workspaceFs) {
      const targetPath = doc.filePath ?? `${DESIGNS_DIR}/${doc.id}.crystal`;
      try {
        await this.workspaceFs.mkdir(DESIGNS_DIR);
        await this.workspaceFs.writeFile(targetPath, doc.crystalSource);
        doc.filePath = targetPath;
      } catch (error) {
        if (isSpaceRootMissing(error)) {
          doc.filePath = null;
        } else {
          throw error;
        }
      }
    }

    await this.stateSet(`${STATE_DOC_PREFIX}${doc.id}`, doc);
    await this.stateSet(STATE_INDEX_KEY, [...this.docs.keys()].sort());
  }

  async listDesigns(): Promise<CrystalDesignSummary[]> {
    await this.ensureHydrated();
    await this.discoverWorkspaceCrystalFiles();
    return [...this.docs.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toSummary);
  }

  async getDesign(designId: string): Promise<CrystalDesignDocument | null> {
    await this.ensureHydrated();
    const id = normalizeDesignId(designId);
    const found = this.docs.get(id);
    if (found) return found;
    await this.discoverWorkspaceCrystalFiles();
    return this.docs.get(id) ?? null;
  }

  async createDesign(input: {
    id?: string;
    title: string;
    crystalSource?: string;
    tokens?: DesignToken[];
  }): Promise<CrystalDesignDocument> {
    await this.ensureHydrated();
    const baseId = normalizeDesignId(input.id ?? input.title);
    let id = baseId;
    let suffix = 2;
    while (this.docs.has(id) && !input.id) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }

    const now = new Date().toISOString();
    const crystalSource =
      input.crystalSource ?? createStarterCrystalSource(input.title);
    const extracted = extractCrystalTokensFromSource(crystalSource);
    const tokens = mergeTokens(input.tokens ?? [], extracted);

    const doc: CrystalDesignDocument = {
      id,
      title: input.title.trim() || id,
      filePath: this.workspaceFs ? `${DESIGNS_DIR}/${id}.crystal` : null,
      version: 1,
      fingerprint: computeCrystalFingerprint(crystalSource),
      createdAt: now,
      updatedAt: now,
      crystalSource,
      pages: inspectCrystalPages(crystalSource),
      tokens,
      comments: [],
      aghubSync: null,
    };

    this.docs.set(id, doc);
    await this.persistDoc(doc, true);
    this.broadcastDesignUpdate(doc, "editor");
    return doc;
  }

  async upsertDesignSource(input: {
    designId: string;
    title?: string;
    crystalSource: string;
    tokens?: DesignToken[];
    origin: "editor" | "agent" | "aghub";
  }): Promise<{ doc: CrystalDesignDocument; created: boolean }> {
    await this.ensureHydrated();
    const id = normalizeDesignId(input.designId);
    const existing = this.docs.get(id);
    const now = new Date().toISOString();
    const extracted = extractCrystalTokensFromSource(input.crystalSource);

    if (!existing) {
      const createdDoc = await this.createDesign({
        id,
        title: input.title?.trim() || id,
        crystalSource: input.crystalSource,
        tokens: input.tokens ?? extracted,
      });
      if (input.origin !== "editor") {
        this.broadcastDesignUpdate(createdDoc, input.origin);
      }
      return { doc: createdDoc, created: true };
    }

    const updated: CrystalDesignDocument = {
      ...existing,
      title: input.title?.trim() || existing.title,
      version: existing.version + 1,
      fingerprint: computeCrystalFingerprint(input.crystalSource),
      updatedAt: now,
      crystalSource: input.crystalSource,
      pages: inspectCrystalPages(input.crystalSource),
      tokens: input.tokens
        ? mergeTokens(input.tokens, extracted)
        : mergeTokens(existing.tokens, extracted),
    };

    this.docs.set(id, updated);
    await this.persistDoc(updated, true);
    this.broadcastDesignUpdate(updated, input.origin);
    return { doc: updated, created: false };
  }

  async upsertTokens(
    designId: string,
    tokens: readonly DesignToken[],
    origin: "editor" | "agent" | "aghub" = "agent",
  ): Promise<CrystalDesignDocument> {
    const doc = await this.getDesign(designId);
    if (!doc) {
      throw new Error(`Design "${designId}" not found.`);
    }
    const merged = mergeTokens(doc.tokens, tokens);
    const updated: CrystalDesignDocument = {
      ...doc,
      version: doc.version + 1,
      updatedAt: new Date().toISOString(),
      tokens: merged,
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    this.broadcastDesignUpdate(updated, origin);
    return updated;
  }

  async deleteTokens(
    designId: string,
    tokenNames: readonly string[],
    origin: "editor" | "agent" | "aghub" = "agent",
  ): Promise<CrystalDesignDocument> {
    const doc = await this.getDesign(designId);
    if (!doc) {
      throw new Error(`Design "${designId}" not found.`);
    }
    const removeSet = new Set(tokenNames);
    const updated: CrystalDesignDocument = {
      ...doc,
      version: doc.version + 1,
      updatedAt: new Date().toISOString(),
      tokens: doc.tokens.filter((t) => !removeSet.has(t.name)),
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    this.broadcastDesignUpdate(updated, origin);
    return updated;
  }

  async createCommentThread(
    designId: string,
    input: {
      anchor: CommentAnchor;
      body: string;
      author: { kind: "person" | "agent"; name: string };
    },
  ): Promise<{ doc: CrystalDesignDocument; thread: CanvasCommentThread }> {
    const doc = await this.getDesign(designId);
    if (!doc) throw new Error(`Design "${designId}" not found.`);
    const now = new Date().toISOString();
    const thread: CanvasCommentThread = {
      id: `cmt_${randomUUID().slice(0, 8)}`,
      anchor: input.anchor,
      status: "open",
      createdAt: now,
      updatedAt: now,
      messages: [
        {
          id: `msg_${randomUUID().slice(0, 8)}`,
          author: input.author,
          body: input.body.trim(),
          createdAt: now,
        },
      ],
      aghubQuestionUri: null,
    };
    const updated: CrystalDesignDocument = {
      ...doc,
      version: doc.version + 1,
      updatedAt: now,
      comments: [...doc.comments, thread],
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    this.broadcastDesignUpdate(updated, input.author.kind === "agent" ? "agent" : "editor");
    return { doc: updated, thread };
  }

  async replyToCommentThread(
    designId: string,
    threadId: string,
    input: {
      body: string;
      author: { kind: "person" | "agent"; name: string };
    },
  ): Promise<{ doc: CrystalDesignDocument; thread: CanvasCommentThread }> {
    const doc = await this.getDesign(designId);
    if (!doc) throw new Error(`Design "${designId}" not found.`);
    const now = new Date().toISOString();
    let matched: CanvasCommentThread | null = null;
    const nextComments = doc.comments.map((thread) => {
      if (thread.id !== threadId) return thread;
      matched = {
        ...thread,
        updatedAt: now,
        messages: [
          ...thread.messages,
          {
            id: `msg_${randomUUID().slice(0, 8)}`,
            author: input.author,
            body: input.body.trim(),
            createdAt: now,
          },
        ],
      };
      return matched;
    });
    if (!matched) throw new Error(`Comment thread "${threadId}" not found.`);
    const updated: CrystalDesignDocument = {
      ...doc,
      version: doc.version + 1,
      updatedAt: now,
      comments: nextComments,
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    this.broadcastDesignUpdate(updated, input.author.kind === "agent" ? "agent" : "editor");
    return { doc: updated, thread: matched };
  }

  async setCommentStatus(
    designId: string,
    threadId: string,
    status: "open" | "resolved",
  ): Promise<{ doc: CrystalDesignDocument; thread: CanvasCommentThread }> {
    const doc = await this.getDesign(designId);
    if (!doc) throw new Error(`Design "${designId}" not found.`);
    const now = new Date().toISOString();
    let matched: CanvasCommentThread | null = null;
    const nextComments = doc.comments.map((thread) => {
      if (thread.id !== threadId) return thread;
      matched = { ...thread, status, updatedAt: now };
      return matched;
    });
    if (!matched) throw new Error(`Comment thread "${threadId}" not found.`);
    const updated: CrystalDesignDocument = {
      ...doc,
      version: doc.version + 1,
      updatedAt: now,
      comments: nextComments,
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    this.broadcastDesignUpdate(updated, "editor");
    return { doc: updated, thread: matched };
  }

  async recordAghubSync(
    designId: string,
    sync: CrystalAghubSyncRecord,
    questionUriByThreadId?: ReadonlyMap<string, string>,
  ): Promise<CrystalDesignDocument> {
    const doc = await this.getDesign(designId);
    if (!doc) throw new Error(`Design "${designId}" not found.`);
    const updated: CrystalDesignDocument = {
      ...doc,
      aghubSync: sync,
      comments: questionUriByThreadId
        ? doc.comments.map((c) => {
            const uri = questionUriByThreadId.get(c.id);
            return uri ? { ...c, aghubQuestionUri: uri } : c;
          })
        : doc.comments,
    };
    this.docs.set(doc.id, updated);
    await this.persistDoc(updated, false);
    return updated;
  }

  async saveYjsSnapshot(
    designId: string,
    yjsSnapshotBase64: string,
  ): Promise<void> {
    const doc = await this.getDesign(designId);
    if (!doc) return;
    doc.yjsSnapshotBase64 = yjsSnapshotBase64;
    await this.persistDoc(doc, false);
  }

  attachWebSocket(ws: HostWebSocketConnection, initialDesignId?: string): void {
    const subscribedIds = new Set<string>();

    const subscribe = async (designId: string) => {
      const id = designId === "*" ? "*" : normalizeDesignId(designId);
      let set = this.subscribers.get(id);
      if (!set) {
        set = new Set();
        this.subscribers.set(id, set);
      }
      set.add(ws);
      subscribedIds.add(id);
      const doc = id === "*" ? null : await this.getDesign(id);
      const msg: WsServerMessage = {
        type: "subscribed",
        designId: id,
        version: doc?.version ?? 0,
        fingerprint: doc?.fingerprint ?? "",
      };
      this.safeSend(ws, msg);
    };

    if (initialDesignId) {
      void subscribe(initialDesignId);
    }

    ws.on("message", (raw) => {
      if (typeof raw !== "string") {
        // Binary Yjs frame relay to peers subscribed to the same design.
        const updateBase64 = Buffer.from(raw).toString("base64");
        for (const id of subscribedIds) {
          this.broadcastYjsUpdate(id, updateBase64, "editor", ws);
        }
        return;
      }

      let parsed: WsClientMessage;
      try {
        parsed = JSON.parse(raw) as WsClientMessage;
      } catch {
        this.safeSend(ws, {
          type: "error",
          code: "invalid_json",
          message: "WebSocket frame must be valid JSON or binary Yjs delta.",
        });
        return;
      }

      switch (parsed.type) {
        case "subscribe":
          void subscribe(parsed.designId);
          break;
        case "unsubscribe": {
          const id = normalizeDesignId(parsed.designId);
          this.subscribers.get(id)?.delete(ws);
          subscribedIds.delete(id);
          break;
        }
        case "yjs_update": {
          const id = normalizeDesignId(parsed.designId);
          this.broadcastYjsUpdate(id, parsed.updateBase64, "editor", ws);
          break;
        }
        case "source_update": {
          void this.upsertDesignSource({
            designId: parsed.designId,
            crystalSource: parsed.crystalSource,
            tokens: parsed.tokens,
            origin: "editor",
          }).catch((err: unknown) => {
            this.safeSend(ws, {
              type: "error",
              code: "source_update_failed",
              message: err instanceof Error ? err.message : String(err),
            });
          });
          break;
        }
      }
    });

    ws.on("close", () => {
      for (const id of subscribedIds) {
        this.subscribers.get(id)?.delete(ws);
      }
      subscribedIds.clear();
    });
  }

  private broadcastDesignUpdate(
    doc: CrystalDesignDocument,
    origin: "editor" | "agent" | "aghub",
  ): void {
    const targets = new Set<HostWebSocketConnection>();
    for (const peer of this.subscribers.get(doc.id) ?? []) {
      targets.add(peer);
    }
    for (const peer of this.subscribers.get("*") ?? []) {
      targets.add(peer);
    }
    if (targets.size === 0) return;
    const msg: WsServerMessage = {
      type: "design_updated",
      designId: doc.id,
      version: doc.version,
      fingerprint: doc.fingerprint,
      origin,
      crystalSource: doc.crystalSource,
      tokens: doc.tokens,
      comments: doc.comments,
    };
    for (const peer of targets) {
      this.safeSend(peer, msg);
    }
  }

  private broadcastYjsUpdate(
    designId: string,
    updateBase64: string,
    origin: "editor" | "agent",
    exclude?: HostWebSocketConnection,
  ): void {
    const peers = this.subscribers.get(designId);
    if (!peers || peers.size === 0) return;
    const msg: WsServerMessage = {
      type: "yjs_update",
      designId,
      updateBase64,
      origin,
    };
    for (const peer of peers) {
      if (peer === exclude) continue;
      this.safeSend(peer, msg);
    }
  }

  private safeSend(ws: HostWebSocketConnection, msg: WsServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Ignore already-closed connections.
    }
  }

  dispose(): void {
    for (const peers of this.subscribers.values()) {
      for (const ws of peers) {
        try {
          ws.close(1001, "Module deactivated");
        } catch {
          // Ignore close errors.
        }
      }
    }
    this.subscribers.clear();
  }
}
