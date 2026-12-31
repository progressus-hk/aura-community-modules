/**
 * Aura App Host (`utilityProcess`) backend entrypoint for Crystal Design.
 *
 * Exposes:
 * - HTTP `/api/*` endpoints for the Crystal iframe (`AuraClientHost`)
 * - WebSocket `/ws/doc/:designId` for live Yjs & `.crystal` synchronization
 * - Tier-2 `contributes.agentTools` (`crystal_*`)
 * - Command Palette handlers (`crystal.syncAghub`, `crystal.pullTokensFromAghub`, `crystal.lintConstraints`)
 *
 * Licensed under GNU AGPL-3.0-only.
 */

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

export function activate(ctx: ModuleActivationContext): ModuleActivationExports {
  const workspaceFs =
    ctx.workspace?.fs ?? ctx.host?.workspace?.fs ?? ctx.capabilities?.workspace?.fs;
  const stateApi = ctx.state ?? ctx.host?.state ?? ctx.capabilities?.state;
  const aiApi = ctx.ai ?? ctx.host?.ai ?? ctx.capabilities?.ai;
  const aghubApi = ctx.aghub ?? ctx.host?.aghub ?? ctx.capabilities?.aghub;

  const hub = new CrystalDocumentHub(workspaceFs, stateApi);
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
      const pathname = url.pathname;
      const method = request.method.toUpperCase();

      if (method === "GET" && pathname === "/api/health") {
        return jsonResponse({
          ok: true,
          moduleId: ctx.moduleId ?? "crystal-design",
          hasWorkspaceFs: Boolean(workspaceFs),
          hasAghub: Boolean(aghubApi),
        });
      }

      if (method === "GET" && pathname === "/api/aghub/feed") {
        const contextId = url.searchParams.get("contextId") ?? undefined;
        const query = url.searchParams.get("q") ?? undefined;
        const feed = await aghubFeed.getContextFeed({ contextId, query });
        return jsonResponse(feed);
      }

      if (method === "GET" && pathname === "/api/designs") {
        const designs = await hub.listDesigns();
        return jsonResponse({ designs });
      }

      if (method === "POST" && pathname === "/api/designs") {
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

      const designMatch = /^\/api\/designs\/([^/]+)$/.exec(pathname);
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

      const tokensMatch = /^\/api\/designs\/([^/]+)\/tokens$/.exec(pathname);
      if (tokensMatch && method === "POST") {
        const designId = decodeURIComponent(tokensMatch[1]!);
        const body = await readJsonBody(request);
        const tokens = Array.isArray(body.tokens)
          ? (body.tokens as DesignToken[])
          : [];
        const doc = await hub.upsertTokens(designId, tokens, "editor");
        return jsonResponse({ design: doc });
      }

      const pullTokensMatch = /^\/api\/designs\/([^/]+)\/pull-tokens$/.exec(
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

      const commentsMatch = /^\/api\/designs\/([^/]+)\/comments$/.exec(pathname);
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
        /^\/api\/designs\/([^/]+)\/comments\/([^/]+)\/(resolve|reopen|reply)$/.exec(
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

      const lintMatch = /^\/api\/designs\/([^/]+)\/lint$/.exec(pathname);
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

      const syncMatch = /^\/api\/designs\/([^/]+)\/sync-aghub$/.exec(pathname);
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

      return jsonResponse({ error: "not_found", path: pathname }, 404);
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
    const match = /^\/ws\/doc\/([^/?#]+)/.exec(req.path);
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
