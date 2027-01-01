/**
 * Aura App Host (`utilityProcess`) backend entrypoint for Crystal Design.
 *
 * Exposes:
 * - HTTP `/api/*` endpoints for the Crystal iframe (`AuraClientHost`)
 * - WebSocket `/api/ws/doc/:designId` for live Yjs & `.crystal` synchronization
 * - Tier-2 `contributes.agentTools` (`crystal_*`)
 * - Command Palette handlers (`crystal.syncAghub`, `crystal.pullTokensFromAghub`, `crystal.lintConstraints`)
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import path from "node:path";
import type { DesignToken, SettledDesignDecisionInput } from "../shared/types";
import { createCrystalAgentTools } from "./agent-tools";
import { CrystalAghubFeedService } from "./aghub-feed";
import { CrystalDocumentHub } from "./document-hub";
import type {
  ModuleActivationContext,
  ModuleActivationExports,
  ModuleFetchHandler,
  ModuleWebSocketHandler,
} from "./host-types";
import {
  CrystalLocalLibraryStore,
  type LibraryReservation,
} from "./local-library-store";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const raw = (await request.json()) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeApiRoute(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/, 1)[0] ?? "/";
  const stripped = withoutQuery.replace(/^\/api(?=\/|$)/, "");
  return stripped.length > 0 ? stripped : "/";
}

function isSpaceRootMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; status?: unknown; message?: unknown };
  return (
    record.code === "space_root_missing" ||
    record.status === 409 ||
    (typeof record.message === "string" &&
      record.message.toLowerCase().includes("no attached folder"))
  );
}

function sanitizeExportFilename(raw: unknown): string {
  const base = path.posix.basename(String(raw ?? "").replace(/\\/g, "/"));
  return base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
}

export function activate(ctx: ModuleActivationContext): ModuleActivationExports {
  const workspaceFs =
    ctx.workspace?.fs ?? ctx.host?.workspace?.fs ?? ctx.capabilities?.workspace?.fs;
  const stateApi = ctx.state ?? ctx.host?.state ?? ctx.capabilities?.state;
  const aiApi = ctx.ai ?? ctx.host?.ai ?? ctx.capabilities?.ai;
  const aghubApi = ctx.aghub ?? ctx.host?.aghub ?? ctx.capabilities?.aghub;

  const hub = new CrystalDocumentHub(workspaceFs, stateApi);
  const libraryStore = new CrystalLocalLibraryStore(stateApi);
  const aghubFeed = new CrystalAghubFeedService(aghubApi, aiApi);
  const tools = createCrystalAgentTools({ hub, aghubFeed, workspaceFs });

  const commands: Record<string, (payload?: unknown) => Promise<unknown>> = {
    "crystal.syncAghub": async (payload) => {
      const rec =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : {};
      const designs = await hub.listDesigns();
      const designId =
        typeof rec.designId === "string" && rec.designId.trim()
          ? rec.designId.trim()
          : designs[0]?.id;
      if (!designId) {
        throw new Error("No Crystal design exists in this Space yet.");
      }
      const doc = await hub.getDesign(designId);
      if (!doc) throw new Error(`Design "${designId}" not found.`);
      const { result, questionUriByThreadId } =
        await aghubFeed.syncDesignToAghub(doc, {
          contextId:
            typeof rec.contextId === "string" ? rec.contextId : undefined,
          mode: rec.mode === "proposal" ? "proposal" : "changeset",
          triggeredBy: "user",
        });
      await hub.recordAghubSync(doc.id, result.sync, questionUriByThreadId);
      return result;
    },

    "crystal.pullTokensFromAghub": async (payload) => {
      const rec =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : {};
      const designs = await hub.listDesigns();
      const designId =
        typeof rec.designId === "string" && rec.designId.trim()
          ? rec.designId.trim()
          : designs[0]?.id;
      if (!designId) {
        throw new Error("No Crystal design exists in this Space yet.");
      }
      const feed = await aghubFeed.getContextFeed({
        contextId:
          typeof rec.contextId === "string" ? rec.contextId : undefined,
      });
      if (feed.tokens.length === 0) {
        return { imported: 0, tokens: [] };
      }
      const stripped: DesignToken[] = feed.tokens.map(
        ({ sourceUri: _src, ...tok }) => tok,
      );
      const updated = await hub.upsertTokens(designId, stripped, "aghub");
      return {
        imported: stripped.length,
        designId: updated.id,
        tokens: updated.tokens,
      };
    },

    "crystal.lintConstraints": async (payload) => {
      const rec =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : {};
      const designs = await hub.listDesigns();
      const designId =
        typeof rec.designId === "string" && rec.designId.trim()
          ? rec.designId.trim()
          : designs[0]?.id;
      if (!designId) {
        return { designId: null, findings: [] };
      }
      const doc = await hub.getDesign(designId);
      if (!doc) throw new Error(`Design "${designId}" not found.`);
      const findings = await aghubFeed.lintDesignAgainstConstraints(
        doc,
        typeof rec.contextId === "string" ? rec.contextId : undefined,
      );
      return { designId: doc.id, findings };
    },
  };

  const fetchHandler: ModuleFetchHandler = async (request) => {
    try {
      const url = new URL(request.url);
      const pathname = normalizeApiRoute(url.pathname);
      const method = request.method.toUpperCase();

      if (method === "GET" && pathname === "/health") {
        return jsonResponse({
          ok: true,
          moduleId: ctx.moduleId ?? "crystal-design",
          hasWorkspaceFs: Boolean(workspaceFs),
          hasWriteBytes: typeof workspaceFs?.writeBytes === "function",
          hasAghub: Boolean(aghubApi),
          hasAghubVfs: typeof aghubApi?.readResource === "function",
        });
      }

      // ---- Durable LocalLibraryHost endpoints for full Crystal WASM editor ----
      if (method === "POST" && pathname === "/library/open") {
        const body = await readJsonBody(request);
        const res = await libraryStore.open(
          typeof body.libraryId === "string" ? body.libraryId : undefined,
        );
        return jsonResponse(res);
      }

      const streamLoadMatch = /^\/library\/streams\/([^/]+)$/.exec(pathname);
      if (streamLoadMatch && method === "GET") {
        const streamId = decodeURIComponent(streamLoadMatch[1]!);
        return jsonResponse(await libraryStore.loadStream(streamId));
      }

      if (method === "POST" && pathname === "/library/streams/append") {
        const body = await readJsonBody(request);
        const receipt = await libraryStore.appendStream({
          streamId: String(body.streamId ?? ""),
          operationId: String(body.operationId ?? ""),
          updateBase64: String(body.updateBase64 ?? ""),
        });
        return jsonResponse(receipt);
      }

      if (method === "POST" && pathname === "/library/streams/migration") {
        const body = await readJsonBody(request);
        const receipt = await libraryStore.publishMigration({
          streamId: String(body.streamId ?? ""),
          operationId: String(body.operationId ?? ""),
          expectedSequence: String(body.expectedSequence ?? "0"),
          updateBase64: String(body.updateBase64 ?? ""),
        });
        return jsonResponse(receipt);
      }

      if (method === "POST" && pathname === "/library/streams/checkpoint") {
        const body = await readJsonBody(request);
        await libraryStore.checkpointStream({
          streamId: String(body.streamId ?? ""),
          throughSequence: String(body.throughSequence ?? "0"),
          snapshotBase64: String(body.snapshotBase64 ?? ""),
        });
        return jsonResponse({ ok: true });
      }

      const receiptMatch = /^\/library\/receipts\/([^/]+)$/.exec(pathname);
      if (receiptMatch && method === "GET") {
        const operationId = decodeURIComponent(receiptMatch[1]!);
        const receipt = await libraryStore.resolveReceipt(operationId);
        return jsonResponse({ receipt });
      }

      if (method === "POST" && pathname === "/library/kv/get-many") {
        const body = await readJsonBody(request);
        const keys = Array.isArray(body.keys)
          ? body.keys.filter((k): k is string => typeof k === "string")
          : [];
        return jsonResponse({ entries: await libraryStore.getManyKv(keys) });
      }

      if (method === "POST" && pathname === "/library/kv/cas") {
        const body = await readJsonBody(request);
        return jsonResponse(
          await libraryStore.compareExchangeKv({
            key: String(body.key ?? ""),
            expectedVersion:
              typeof body.expectedVersion === "string"
                ? body.expectedVersion
                : null,
            valueBase64:
              typeof body.valueBase64 === "string" ? body.valueBase64 : null,
          }),
        );
      }

      if (method === "POST" && pathname === "/library/reservations/reserve") {
        const body = await readJsonBody(request);
        return jsonResponse(
          await libraryStore.reserveWorkspace(
            String(body.workspaceId ?? ""),
            String(body.attemptId ?? ""),
          ),
        );
      }

      if (method === "POST" && pathname === "/library/reservations/inspect") {
        const body = await readJsonBody(request);
        const state = await libraryStore.inspectReservation(
          body.reservation as LibraryReservation,
        );
        return jsonResponse({ state });
      }

      if (
        method === "POST" &&
        pathname === "/library/reservations/transition"
      ) {
        const body = await readJsonBody(request);
        const action = body.action as
          | "restart"
          | "populated"
          | "published"
          | "release";
        await libraryStore.transitionReservation(
          body.reservation as LibraryReservation,
          action,
        );
        return jsonResponse({ ok: true });
      }

      // ---- Binary export persistence via Aura workspace.fs.writeBytes ----
      if (method === "POST" && pathname === "/exports/save") {
        const body = await readJsonBody(request);
        const filename = sanitizeExportFilename(body.filename);
        const bytesBase64 =
          typeof body.bytesBase64 === "string" ? body.bytesBase64 : "";
        if (!filename || !bytesBase64) {
          return jsonResponse(
            { error: "filename and bytesBase64 are required" },
            400,
          );
        }
        if (!workspaceFs?.writeBytes) {
          return jsonResponse(
            { error: "workspace_write_bytes_unavailable" },
            501,
          );
        }
        const relPath = `designs/exports/${filename}`;
        try {
          await workspaceFs.mkdir("designs/exports");
          await workspaceFs.writeBytes(relPath, bytesBase64);
          return jsonResponse({ ok: true, path: relPath });
        } catch (error) {
          if (isSpaceRootMissing(error)) {
            return jsonResponse(
              {
                error: "space_root_missing",
                message: "This Space has no attached folder for binary exports.",
              },
              409,
            );
          }
          throw error;
        }
      }

      // ---- AgHub Context Feed & VFS endpoints ----
      if (method === "GET" && pathname === "/aghub/feed") {
        const contextId = url.searchParams.get("contextId") ?? undefined;
        const query = url.searchParams.get("q") ?? undefined;
        const feed = await aghubFeed.getContextFeed({ contextId, query });
        return jsonResponse(feed);
      }

      if (method === "GET" && pathname === "/aghub/tree") {
        if (!aghubApi?.listTree) {
          return jsonResponse({ available: false, nodes: [] });
        }
        const uri = url.searchParams.get("uri") ?? undefined;
        return jsonResponse({
          available: true,
          nodes: await aghubApi.listTree(uri ? { uri } : undefined),
        });
      }

      if (method === "GET" && pathname === "/aghub/overview") {
        const uri = url.searchParams.get("uri") ?? "";
        if (!uri) return jsonResponse({ error: "uri is required" }, 400);
        if (!aghubApi?.getOverview) {
          return jsonResponse({ available: false, overview: null });
        }
        return jsonResponse({
          available: true,
          overview: await aghubApi.getOverview({ uri }),
        });
      }

      if (method === "GET" && pathname === "/aghub/read") {
        const uri = url.searchParams.get("uri") ?? "";
        if (!uri) return jsonResponse({ error: "uri is required" }, 400);
        const section = url.searchParams.get("section") ?? undefined;
        if (!aghubApi?.readResource) {
          return jsonResponse({ available: false, resource: null });
        }
        return jsonResponse({
          available: true,
          resource: await aghubApi.readResource({
            uri,
            ...(section ? { section } : {}),
          }),
        });
      }

      if (method === "GET" && pathname === "/aghub/why") {
        const uri = url.searchParams.get("uri") ?? "";
        if (!uri) return jsonResponse({ error: "uri is required" }, 400);
        if (!aghubApi?.getWhy) {
          return jsonResponse({ available: false, why: null });
        }
        return jsonResponse({
          available: true,
          why: await aghubApi.getWhy({ uri }),
        });
      }

      if (method === "GET" && pathname === "/aghub/mount-pack") {
        if (!aghubApi?.assembleMountPack) {
          return jsonResponse({ available: false, mountPack: null });
        }
        return jsonResponse({
          available: true,
          mountPack: await aghubApi.assembleMountPack(),
        });
      }

      if (method === "GET" && pathname === "/designs") {
        const designs = await hub.listDesigns();
        return jsonResponse({ designs });
      }

      if (method === "POST" && pathname === "/designs") {
        const body = await readJsonBody(request);
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim()
            : "Untitled Design";
        const doc = await hub.createDesign({
          id: typeof body.id === "string" ? body.id : undefined,
          title,
          crystalSource:
            typeof body.crystalSource === "string"
              ? body.crystalSource
              : undefined,
        });
        return jsonResponse({ design: doc }, 201);
      }

      const designMatch = /^\/designs\/([^/]+)$/.exec(pathname);
      if (designMatch) {
        const designId = decodeURIComponent(designMatch[1]!);
        if (method === "GET") {
          const doc = await hub.getDesign(designId);
          if (!doc) return jsonResponse({ error: "not_found" }, 404);
          return jsonResponse({ design: doc });
        }
        if (method === "PUT") {
          const body = await readJsonBody(request);
          if (typeof body.crystalSource !== "string") {
            return jsonResponse(
              { error: "crystalSource string is required" },
              400,
            );
          }
          const { doc } = await hub.upsertDesignSource({
            designId,
            title: typeof body.title === "string" ? body.title : undefined,
            crystalSource: body.crystalSource,
            origin: "editor",
          });
          return jsonResponse({ design: doc });
        }
      }

      const tokensMatch = /^\/designs\/([^/]+)\/tokens$/.exec(pathname);
      if (tokensMatch && method === "POST") {
        const designId = decodeURIComponent(tokensMatch[1]!);
        const body = await readJsonBody(request);
        const tokens = Array.isArray(body.tokens)
          ? (body.tokens as DesignToken[])
          : [];
        const doc = await hub.upsertTokens(designId, tokens, "editor");
        return jsonResponse({ design: doc });
      }

      const pullTokensMatch = /^\/designs\/([^/]+)\/pull-tokens$/.exec(
        pathname,
      );
      if (pullTokensMatch && method === "POST") {
        const designId = decodeURIComponent(pullTokensMatch[1]!);
        const body = await readJsonBody(request);
        const res = await commands["crystal.pullTokensFromAghub"]!({
          designId,
          contextId: body.contextId,
        });
        return jsonResponse(res);
      }

      const commentsMatch = /^\/designs\/([^/]+)\/comments$/.exec(pathname);
      if (commentsMatch && method === "POST") {
        const designId = decodeURIComponent(commentsMatch[1]!);
        const body = await readJsonBody(request);
        const text = typeof body.body === "string" ? body.body.trim() : "";
        if (!text) return jsonResponse({ error: "body is required" }, 400);
        const pageId =
          typeof body.pageId === "string" && body.pageId.trim()
            ? body.pageId.trim()
            : "page-1";
        const nodeId =
          typeof body.nodeId === "string" && body.nodeId.trim()
            ? body.nodeId.trim()
            : "frame-root";
        const { thread, doc } = await hub.createCommentThread(designId, {
          anchor: { kind: "node", pageId, nodeId },
          body: text,
          author: { kind: "person", name: "Designer" },
        });
        return jsonResponse({ thread, design: doc }, 201);
      }

      const commentActionMatch =
        /^\/designs\/([^/]+)\/comments\/([^/]+)\/(resolve|reopen|reply)$/.exec(
          pathname,
        );
      if (commentActionMatch && method === "POST") {
        const designId = decodeURIComponent(commentActionMatch[1]!);
        const threadId = decodeURIComponent(commentActionMatch[2]!);
        const action = commentActionMatch[3]!;
        if (action === "reply") {
          const body = await readJsonBody(request);
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!text) return jsonResponse({ error: "body is required" }, 400);
          const { thread } = await hub.replyToCommentThread(designId, threadId, {
            body: text,
            author: { kind: "person", name: "Designer" },
          });
          return jsonResponse({ thread });
        }
        const { thread } = await hub.setCommentStatus(
          designId,
          threadId,
          action === "resolve" ? "resolved" : "open",
        );
        return jsonResponse({ thread });
      }

      const lintMatch = /^\/designs\/([^/]+)\/lint$/.exec(pathname);
      if (lintMatch && method === "GET") {
        const designId = decodeURIComponent(lintMatch[1]!);
        const doc = await hub.getDesign(designId);
        if (!doc) return jsonResponse({ error: "not_found" }, 404);
        const contextId = url.searchParams.get("contextId") ?? undefined;
        const [findings, driftResult] = await Promise.all([
          aghubFeed.lintDesignAgainstConstraints(doc, contextId),
          aghubFeed.computeTokenDrift(doc, contextId),
        ]);
        return jsonResponse({
          designId: doc.id,
          findings,
          drift: driftResult.drift,
        });
      }

      const syncMatch = /^\/designs\/([^/]+)\/sync-aghub$/.exec(pathname);
      if (syncMatch && method === "POST") {
        const designId = decodeURIComponent(syncMatch[1]!);
        const doc = await hub.getDesign(designId);
        if (!doc) return jsonResponse({ error: "not_found" }, 404);
        const body = await readJsonBody(request);
        const contextId =
          typeof body.contextId === "string" ? body.contextId : undefined;
        const subjectSlug =
          typeof body.subjectSlug === "string" ? body.subjectSlug : undefined;
        const includeOpenComments = body.includeOpenComments !== false;
        const settledDecision =
          body.settledDecision && typeof body.settledDecision === "object"
            ? (body.settledDecision as SettledDesignDecisionInput)
            : undefined;

        if (body.mode === "preview") {
          const { preview } = await aghubFeed.planSync(doc, {
            contextId,
            subjectSlug,
            settledDecision,
            includeOpenComments,
            triggeredBy: "user",
          });
          return jsonResponse({ preview });
        }

        const { result, questionUriByThreadId } =
          await aghubFeed.syncDesignToAghub(doc, {
            contextId,
            mode: body.mode === "proposal" ? "proposal" : "changeset",
            subjectSlug,
            settledDecision,
            includeOpenComments,
            triggeredBy: "user",
          });
        const updated = await hub.recordAghubSync(
          doc.id,
          result.sync,
          questionUriByThreadId,
        );
        return jsonResponse({ ...result, design: updated });
      }

      return jsonResponse({ error: "not_found", path: url.pathname }, 404);
    } catch (error) {
      return jsonResponse(
        {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  };

  const wsHandler: ModuleWebSocketHandler = (ws, req) => {
    const wsRoute = normalizeApiRoute(req.path);
    const match = /^\/ws\/doc\/([^/?#]+)/.exec(wsRoute);
    const initialDesignId = match ? decodeURIComponent(match[1]!) : undefined;
    hub.attachWebSocket(ws, initialDesignId);
  };

  const deactivate = async () => {
    hub.dispose();
  };

  ctx.onFetch?.(fetchHandler);
  ctx.onWebSocket?.(wsHandler);
  for (const [name, handler] of Object.entries(tools)) {
    ctx.registerTool?.(name, handler);
  }
  for (const [id, handler] of Object.entries(commands)) {
    ctx.onCommand?.(id, handler);
  }
  ctx.onDeactivate?.(deactivate);

  return {
    fetch: fetchHandler,
    websocket: wsHandler,
    tools,
    commands,
    deactivate,
  };
}

export default activate;
