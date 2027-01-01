/**
 * Aura Tier-2 `contributes.agentTools` handlers for Crystal Design.
 *
 * Replaces Crystal's closed-source local helper (`apps/server/local`) with
 * Aura-native tools invoked directly by Aura's Main Chat Agent, Workspace
 * Agent, and Page Agent (routed through HookService + Tool Policy/Approval).
 *
 * All tool inputs are validated with Zod before reading/writing Space files
 * or mutating design state.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import path from "node:path";
import { z } from "zod";
import { elideInlineDataUrls } from "../shared/crystal-parser";
import type {
  AuraDeliverableOutput,
  DesignToken,
  DesignTokenCategory,
  SettledDesignDecisionInput,
} from "../shared/types";
import type { CrystalAghubFeedService } from "./aghub-feed";
import type { CrystalDocumentHub } from "./document-hub";
import type { WorkspaceFsCapability } from "./host-types";

const nonEmptyTrimmed = z.string().trim().min(1);

const safeRelativeOutputPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(260)
  .refine(
    (val) => {
      if (val.includes("\0") || val.includes("\\")) return false;
      if (val.startsWith("/") || /^[a-zA-Z]:/.test(val)) return false;
      const normalized = val.startsWith("./") ? val.slice(2) : val;
      if (!normalized || normalized.endsWith("/")) return false;
      return normalized
        .split("/")
        .every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
    },
    { message: "outputPath must be a safe relative path inside the Space folder." },
  );

const readDesignInputSchema = z.object({
  designId: nonEmptyTrimmed,
  pageId: nonEmptyTrimmed.optional(),
  maxChars: z.number().int().positive().max(120_000).optional(),
});

const patchDesignInputSchema = z.object({
  designId: nonEmptyTrimmed,
  crystalSource: nonEmptyTrimmed,
  title: nonEmptyTrimmed.optional(),
  summary: nonEmptyTrimmed.optional(),
  pageId: nonEmptyTrimmed.optional(),
  autoOpen: z.boolean().optional(),
});

const VALID_TOKEN_CATEGORIES = new Set<DesignTokenCategory>([
  "color",
  "spacing",
  "typography",
  "radius",
  "shadow",
  "other",
]);

const designTokenSchema = z.object({
  name: nonEmptyTrimmed,
  category: z
    .string()
    .optional()
    .transform(
      (val): DesignTokenCategory =>
        val && VALID_TOKEN_CATEGORIES.has(val as DesignTokenCategory)
          ? (val as DesignTokenCategory)
          : "other",
    ),
  value: nonEmptyTrimmed,
  theme: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
});

const manageTokensInputSchema = z.object({
  designId: nonEmptyTrimmed,
  action: z.enum(["list", "upsert", "delete", "check_drift"]),
  tokens: z.array(designTokenSchema).optional(),
  tokenNames: z.array(nonEmptyTrimmed).optional(),
});

const manageCommentsInputSchema = z.object({
  designId: nonEmptyTrimmed,
  action: z.enum(["list", "create", "reply", "resolve", "reopen"]),
  status: z.enum(["open", "resolved", "all"]).optional(),
  threadId: nonEmptyTrimmed.optional(),
  nodeId: nonEmptyTrimmed.optional(),
  pageId: nonEmptyTrimmed.optional(),
  body: nonEmptyTrimmed.optional(),
});

const exportAssetsInputSchema = z.object({
  designId: nonEmptyTrimmed,
  format: z.enum(["crystal", "svg", "png", "pdf"]),
  outputPath: safeRelativeOutputPathSchema.optional(),
});

const settledDecisionSchema = z.object({
  title: nonEmptyTrimmed,
  rationale: nonEmptyTrimmed,
  alternatives: z.array(nonEmptyTrimmed).optional(),
  consequences: z.array(nonEmptyTrimmed).optional(),
});

const syncAghubInputSchema = z.object({
  designId: nonEmptyTrimmed,
  contextId: nonEmptyTrimmed.optional(),
  mode: z.enum(["preview", "changeset", "proposal"]).optional(),
  subjectSlug: nonEmptyTrimmed.optional(),
  settledDecision: settledDecisionSchema.optional(),
  includeOpenComments: z.boolean().optional(),
});

function parseInput<T extends z.ZodTypeAny>(
  schema: T,
  raw: unknown,
  toolName: string,
): z.output<T> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid arguments for ${toolName}: ${details}`);
  }
  return parsed.data as z.output<T>;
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
      const input = parseInput(
        readDesignInputSchema,
        rawInput,
        "crystal_read_design",
      );
      const maxChars = input.maxChars ?? 32_000;

      const doc = await hub.getDesign(input.designId);
      if (!doc) {
        throw new Error(`Design "${input.designId}" not found.`);
      }

      let source = elideInlineDataUrls(doc.crystalSource);
      if (input.pageId) {
        const escaped = input.pageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
      const input = parseInput(
        patchDesignInputSchema,
        rawInput,
        "crystal_patch_design",
      );
      const autoOpen = input.autoOpen !== false;

      const { doc, created } = await hub.upsertDesignSource({
        designId: input.designId,
        title: input.title,
        crystalSource: input.crystalSource,
        origin: "agent",
      });

      const subtitleText =
        input.summary ??
        `${doc.pages.length} page(s) · ${doc.tokens.length} token(s)${
          doc.filePath ? ` · ${doc.filePath}` : ""
        }`;

      const deliverable: AuraDeliverableOutput = {
        id: `crystal-design:${doc.id}`.slice(0, 200),
        title: doc.title.slice(0, 200),
        subtitle: subtitleText.slice(0, 300),
        badge: created ? "New Design" : `v${doc.version}`,
        icon: "pen-tool",
        version: doc.version,
        producer: { kind: "code-module", moduleId: "crystal-design" },
        target: {
          tab: "code-mod:crystal-design:preview",
          params: {
            designId: doc.id,
            ...(input.pageId ? { pageId: input.pageId } : {}),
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
      const input = parseInput(
        manageTokensInputSchema,
        rawInput,
        "crystal_manage_tokens",
      );

      if (input.action === "list") {
        const doc = await hub.getDesign(input.designId);
        if (!doc) throw new Error(`Design "${input.designId}" not found.`);
        return { designId: doc.id, tokens: doc.tokens };
      }

      if (input.action === "upsert") {
        const tokens: DesignToken[] = (input.tokens ?? []).map((t) => ({
          name: t.name,
          category: t.category,
          value: t.value,
          ...(t.theme ? { theme: t.theme } : {}),
          ...(t.description ? { description: t.description } : {}),
        }));
        const doc = await hub.upsertTokens(input.designId, tokens, "agent");
        return { designId: doc.id, version: doc.version, tokens: doc.tokens };
      }

      if (input.action === "delete") {
        const doc = await hub.deleteTokens(
          input.designId,
          input.tokenNames ?? [],
          "agent",
        );
        return { designId: doc.id, version: doc.version, tokens: doc.tokens };
      }

      const doc = await hub.getDesign(input.designId);
      if (!doc) throw new Error(`Design "${input.designId}" not found.`);
      const { drift, aghubTokens } = await aghubFeed.computeTokenDrift(doc);
      return {
        designId: doc.id,
        driftCount: drift.length,
        drift,
        aghubTokenCount: aghubTokens.length,
      };
    },

    async crystal_manage_comments(rawInput: unknown) {
      const input = parseInput(
        manageCommentsInputSchema,
        rawInput,
        "crystal_manage_comments",
      );

      if (input.action === "list") {
        const doc = await hub.getDesign(input.designId);
        if (!doc) throw new Error(`Design "${input.designId}" not found.`);
        const status = input.status ?? "open";
        const threads =
          status === "all"
            ? doc.comments
            : doc.comments.filter((c) => c.status === status);
        return { designId: doc.id, count: threads.length, threads };
      }

      if (input.action === "create") {
        if (!input.body) {
          throw new Error(
            'Invalid arguments for crystal_manage_comments: "body" is required for action "create".',
          );
        }
        const { thread } = await hub.createCommentThread(input.designId, {
          anchor: {
            kind: "node",
            pageId: input.pageId ?? "page-1",
            nodeId: input.nodeId ?? "frame-root",
          },
          body: input.body,
          author: { kind: "agent", name: "Aura Agent" },
        });
        return { ok: true, thread };
      }

      if (input.action === "reply") {
        if (!input.threadId || !input.body) {
          throw new Error(
            'Invalid arguments for crystal_manage_comments: "threadId" and "body" are required for action "reply".',
          );
        }
        const { thread } = await hub.replyToCommentThread(
          input.designId,
          input.threadId,
          {
            body: input.body,
            author: { kind: "agent", name: "Aura Agent" },
          },
        );
        return { ok: true, thread };
      }

      if (!input.threadId) {
        throw new Error(
          `Invalid arguments for crystal_manage_comments: "threadId" is required for action "${input.action}".`,
        );
      }
      const { thread } = await hub.setCommentStatus(
        input.designId,
        input.threadId,
        input.action === "resolve" ? "resolved" : "open",
      );
      return { ok: true, thread };
    },

    async crystal_export_assets(rawInput: unknown) {
      const input = parseInput(
        exportAssetsInputSchema,
        rawInput,
        "crystal_export_assets",
      );

      const doc = await hub.getDesign(input.designId);
      if (!doc) throw new Error(`Design "${input.designId}" not found.`);

      if (input.format === "crystal") {
        let writtenPath: string | null = doc.filePath;
        if (input.outputPath && workspaceFs) {
          const parentDir = path.posix.dirname(input.outputPath);
          if (parentDir && parentDir !== ".") {
            await workspaceFs.mkdir(parentDir);
          }
          await workspaceFs.writeFile(input.outputPath, doc.crystalSource);
          writtenPath = input.outputPath;
        }
        return {
          ok: true,
          format: "crystal",
          designId: doc.id,
          filePath: writtenPath,
          fingerprint: doc.fingerprint,
          bytes: Buffer.byteLength(doc.crystalSource, "utf8"),
          content: doc.crystalSource,
        };
      }

      // PNG/SVG/PDF raster/vector exports execute inside the iframe's Skia WASM
      // renderer (`render_core.wasm`) and return via the live canvas export bridge.
      return {
        ok: true,
        format: input.format,
        designId: doc.id,
        status: "requires_canvas_renderer",
        message: `Open "${doc.title}" in Crystal Design to export high-DPI ${input.format.toUpperCase()} via render_core.wasm, or use format: "crystal" for headless text export.`,
      };
    },

    async crystal_sync_aghub(rawInput: unknown) {
      const input = parseInput(
        syncAghubInputSchema,
        rawInput,
        "crystal_sync_aghub",
      );
      const doc = await hub.getDesign(input.designId);
      if (!doc) throw new Error(`Design "${input.designId}" not found.`);

      const mode = input.mode ?? "proposal";
      const includeOpenComments = input.includeOpenComments !== false;
      const settledDecision: SettledDesignDecisionInput | undefined =
        input.settledDecision;

      if (mode === "preview") {
        const { preview } = await aghubFeed.planSync(doc, {
          contextId: input.contextId,
          subjectSlug: input.subjectSlug,
          settledDecision,
          includeOpenComments,
          triggeredBy: "agent",
        });
        return { mode: "preview", preview };
      }

      const { result, questionUriByThreadId } =
        await aghubFeed.syncDesignToAghub(doc, {
          contextId: input.contextId,
          mode,
          subjectSlug: input.subjectSlug,
          settledDecision,
          includeOpenComments,
          triggeredBy: "agent",
        });

      await hub.recordAghubSync(doc.id, result.sync, questionUriByThreadId);
      return result;
    },
  };
}
