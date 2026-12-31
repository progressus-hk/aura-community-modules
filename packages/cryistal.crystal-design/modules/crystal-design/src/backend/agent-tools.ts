/**
 * Aura Tier-2 `contributes.agentTools` handlers for Crystal Design.
 *
 * Replaces Crystal's closed-source local helper (`apps/server/local`) with
 * Aura-native tools invoked directly by Aura's Main Chat Agent, Workspace
 * Agent, and Page Agent (routed through HookService + Tool Policy/Approval).
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { elideInlineDataUrls } from "../shared/crystal-parser";
import type {
  AuraDeliverableOutput,
  DesignToken,
  SettledDesignDecisionInput,
} from "../shared/types";
import type { CrystalAghubFeedService } from "./aghub-feed";
import type { CrystalDocumentHub } from "./document-hub";
import type { WorkspaceFsCapability } from "./host-types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Missing required string argument "${key}".`);
  }
  return val.trim();
}

export function createCrystalAgentTools(deps: {
  hub: CrystalDocumentHub;
  aghubFeed: CrystalAghubFeedService;
  workspaceFs?: WorkspaceFsCapability;
}): Record<string, (input: unknown) => Promise<unknown>> {
  const { hub, aghubFeed, workspaceFs } = deps;

  return {
    async crystal_list_designs() {
      const designs = await hub.listDesigns();
      return {
        count: designs.length,
        designs,
      };
    },

    async crystal_read_design(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const pageId =
        typeof input.pageId === "string" && input.pageId.trim()
          ? input.pageId.trim()
          : undefined;
      const maxChars =
        typeof input.maxChars === "number" && input.maxChars > 0
          ? Math.min(Math.floor(input.maxChars), 120_000)
          : 32_000;

      const doc = await hub.getDesign(designId);
      if (!doc) {
        throw new Error(`Design "${designId}" not found.`);
      }

      let source = elideInlineDataUrls(doc.crystalSource);
      if (pageId) {
        const escaped = pageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pageRegex = new RegExp(
          `<Page\\b[^>]*\\bid=["']${escaped}["'][^>]*>[\\s\\S]*?<\\/Page>`,
        );
        const match = pageRegex.exec(source);
        if (match) {
          source = match[0];
        }
      }

      const truncated = source.length > maxChars;
      return {
        id: doc.id,
        title: doc.title,
        filePath: doc.filePath,
        version: doc.version,
        fingerprint: doc.fingerprint,
        pages: doc.pages,
        tokens: doc.tokens,
        openComments: doc.comments.filter((c) => c.status === "open"),
        crystalSource: truncated ? source.slice(0, maxChars) : source,
        truncated,
      };
    },

    async crystal_patch_design(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const crystalSource = requireString(input, "crystalSource");
      const title =
        typeof input.title === "string" && input.title.trim()
          ? input.title.trim()
          : undefined;
      const summary =
        typeof input.summary === "string" && input.summary.trim()
          ? input.summary.trim()
          : undefined;
      const pageId =
        typeof input.pageId === "string" && input.pageId.trim()
          ? input.pageId.trim()
          : undefined;
      const autoOpen = input.autoOpen !== false;

      const { doc, created } = await hub.upsertDesignSource({
        designId,
        title,
        crystalSource,
        origin: "agent",
      });

      const deliverable: AuraDeliverableOutput = {
        id: `crystal-design:${doc.id}`,
        title: doc.title,
        subtitle:
          summary ??
          `${doc.pages.length} page(s) · ${doc.tokens.length} token(s)${
            doc.filePath ? ` · ${doc.filePath}` : ""
          }`,
        badge: created ? "New Design" : `v${doc.version}`,
        icon: "pen-tool",
        version: doc.version,
        producer: { kind: "code-module", moduleId: "crystal-design" },
        target: {
          tab: "code-mod:crystal-design:preview",
          params: {
            designId: doc.id,
            ...(pageId ? { pageId } : {}),
          },
        },
        actions: [
          { kind: "open-target", label: "Open Canvas" },
          {
            kind: "module-command",
            label: "Sync to AgHub",
            commandId: "crystal.syncAghub",
            args: { designId: doc.id },
          },
        ],
        autoOpen,
      };

      return {
        ok: true,
        created,
        designId: doc.id,
        filePath: doc.filePath,
        version: doc.version,
        fingerprint: doc.fingerprint,
        pages: doc.pages,
        tokenCount: doc.tokens.length,
        deliverable,
      };
    },

    async crystal_manage_tokens(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const action = requireString(input, "action");

      if (action === "list") {
        const doc = await hub.getDesign(designId);
        if (!doc) throw new Error(`Design "${designId}" not found.`);
        return { designId: doc.id, tokens: doc.tokens };
      }

      if (action === "upsert") {
        const rawTokens = Array.isArray(input.tokens) ? input.tokens : [];
        const tokens: DesignToken[] = rawTokens
          .map((t) => {
            const rec = asRecord(t);
            if (typeof rec.name !== "string" || typeof rec.value !== "string") {
              return null;
            }
            const category =
              rec.category === "color" ||
              rec.category === "spacing" ||
              rec.category === "typography" ||
              rec.category === "radius" ||
              rec.category === "shadow"
                ? rec.category
                : "other";
            return {
              name: rec.name.trim(),
              category,
              value: rec.value.trim(),
              ...(typeof rec.theme === "string" ? { theme: rec.theme } : {}),
              ...(typeof rec.description === "string"
                ? { description: rec.description }
                : {}),
            } satisfies DesignToken;
          })
          .filter((t): t is DesignToken => t !== null);
        const doc = await hub.upsertTokens(designId, tokens, "agent");
        return { designId: doc.id, version: doc.version, tokens: doc.tokens };
      }

      if (action === "delete") {
        const names = Array.isArray(input.tokenNames)
          ? input.tokenNames.filter((n): n is string => typeof n === "string")
          : [];
        const doc = await hub.deleteTokens(designId, names, "agent");
        return { designId: doc.id, version: doc.version, tokens: doc.tokens };
      }

      if (action === "check_drift") {
        const doc = await hub.getDesign(designId);
        if (!doc) throw new Error(`Design "${designId}" not found.`);
        const { drift, aghubTokens } = await aghubFeed.computeTokenDrift(doc);
        return {
          designId: doc.id,
          driftCount: drift.length,
          drift,
          aghubTokenCount: aghubTokens.length,
        };
      }

      throw new Error(`Unsupported token action "${action}".`);
    },

    async crystal_manage_comments(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const action = requireString(input, "action");

      if (action === "list") {
        const doc = await hub.getDesign(designId);
        if (!doc) throw new Error(`Design "${designId}" not found.`);
        const status =
          input.status === "open" ||
          input.status === "resolved" ||
          input.status === "all"
            ? input.status
            : "open";
        const threads =
          status === "all"
            ? doc.comments
            : doc.comments.filter((c) => c.status === status);
        return { designId: doc.id, count: threads.length, threads };
      }

      if (action === "create") {
        const body = requireString(input, "body");
        const pageId =
          typeof input.pageId === "string" && input.pageId.trim()
            ? input.pageId.trim()
            : "page-1";
        const nodeId =
          typeof input.nodeId === "string" && input.nodeId.trim()
            ? input.nodeId.trim()
            : "frame-root";
        const { thread } = await hub.createCommentThread(designId, {
          anchor: { kind: "node", pageId, nodeId },
          body,
          author: { kind: "agent", name: "Aura Agent" },
        });
        return { ok: true, thread };
      }

      if (action === "reply") {
        const threadId = requireString(input, "threadId");
        const body = requireString(input, "body");
        const { thread } = await hub.replyToCommentThread(designId, threadId, {
          body,
          author: { kind: "agent", name: "Aura Agent" },
        });
        return { ok: true, thread };
      }

      if (action === "resolve" || action === "reopen") {
        const threadId = requireString(input, "threadId");
        const { thread } = await hub.setCommentStatus(
          designId,
          threadId,
          action === "resolve" ? "resolved" : "open",
        );
        return { ok: true, thread };
      }

      throw new Error(`Unsupported comment action "${action}".`);
    },

    async crystal_export_assets(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const format = requireString(input, "format");
      const outputPath =
        typeof input.outputPath === "string" && input.outputPath.trim()
          ? input.outputPath.trim()
          : undefined;

      const doc = await hub.getDesign(designId);
      if (!doc) throw new Error(`Design "${designId}" not found.`);

      if (format === "crystal") {
        if (outputPath && workspaceFs) {
          await workspaceFs.writeFile(outputPath, doc.crystalSource);
        }
        return {
          ok: true,
          format: "crystal",
          designId: doc.id,
          filePath: outputPath ?? doc.filePath,
          fingerprint: doc.fingerprint,
          bytes: Buffer.byteLength(doc.crystalSource, "utf8"),
          content: doc.crystalSource,
        };
      }

      // PNG/SVG/PDF raster/vector exports execute inside the iframe's Skia WASM
      // renderer (`render_core.wasm`) and return via the live canvas export bridge.
      return {
        ok: true,
        format,
        designId: doc.id,
        status: "requires_canvas_renderer",
        message:
          `Open "${doc.title}" in Crystal Design to export high-DPI ${format.toUpperCase()} via render_core.wasm, or use format: "crystal" for headless text export.`,
      };
    },

    async crystal_sync_aghub(rawInput: unknown) {
      const input = asRecord(rawInput);
      const designId = requireString(input, "designId");
      const doc = await hub.getDesign(designId);
      if (!doc) throw new Error(`Design "${designId}" not found.`);

      const mode =
        input.mode === "preview" ||
        input.mode === "changeset" ||
        input.mode === "proposal"
          ? input.mode
          : "proposal";
      const contextId =
        typeof input.contextId === "string" && input.contextId.trim()
          ? input.contextId.trim()
          : undefined;
      const subjectSlug =
        typeof input.subjectSlug === "string" && input.subjectSlug.trim()
          ? input.subjectSlug.trim()
          : undefined;
      const includeOpenComments = input.includeOpenComments !== false;

      let settledDecision: SettledDesignDecisionInput | undefined;
      if (input.settledDecision && typeof input.settledDecision === "object") {
        const decRec = asRecord(input.settledDecision);
        if (
          typeof decRec.title === "string" &&
          typeof decRec.rationale === "string"
        ) {
          settledDecision = {
            title: decRec.title.trim(),
            rationale: decRec.rationale.trim(),
            ...(Array.isArray(decRec.alternatives)
              ? {
                  alternatives: decRec.alternatives.filter(
                    (x): x is string => typeof x === "string",
                  ),
                }
              : {}),
            ...(Array.isArray(decRec.consequences)
              ? {
                  consequences: decRec.consequences.filter(
                    (x): x is string => typeof x === "string",
                  ),
                }
              : {}),
          };
        }
      }

      if (mode === "preview") {
        const { preview } = await aghubFeed.planSync(doc, {
          contextId,
          subjectSlug,
          settledDecision,
          includeOpenComments,
          triggeredBy: "agent",
        });
        return { mode: "preview", preview };
      }

      const { result, questionUriByThreadId } =
        await aghubFeed.syncDesignToAghub(doc, {
          contextId,
          mode,
          subjectSlug,
          settledDecision,
          includeOpenComments,
          triggeredBy: "agent",
        });

      await hub.recordAghubSync(doc.id, result.sync, questionUriByThreadId);
      return result;
    },
  };
}
