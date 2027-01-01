/**
 * Bidirectional AgHub Context Feed Engine for Crystal Design.
 *
 * Follows Aura ADR 0029 & `bundled-modules/meeting-transcribe`'s governance:
 * - Never dumps raw `.crystal` node trees or image blobs into AgHub SQLite.
 * - Maps design artifacts onto bounded Living Subjects (`subjects/*`),
 *   settled Decisions (`decisions/*` with rejected variations in `alternatives[]`),
 *   Constraints (`constraints/*`), Open Questions (`questions/*` from canvas
 *   comment threads), and lightweight File References (`references/sources/*`).
 * - Strictly conforms to Aura's `AgHubStore` `ChangesetOperation`,
 *   `CreateProposalInput`, and `resource-schemas.ts` payloads.
 * - Commits via `aghub.commitChangeset` on `rw` mounts when user-confirmed, and
 *   routes through `aghub.createProposal` on `ro` mounts or agent-inferred runs.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { extractHexColors, slugifyAscii } from "../shared/crystal-parser";
import type {
  AgHubMountSummary,
  AgHubResourceSectionSummary,
  AgHubResourceSummary,
  AgHubSyncPlannedOp,
  AgHubSyncPreview,
  AgHubSyncResult,
  ConstraintLintFinding,
  CrystalAghubSyncRecord,
  CrystalDesignDocument,
  DesignToken,
  SettledDesignDecisionInput,
  TokenDriftItem,
} from "../shared/types";
import type { AghubCapability, AiCapability } from "./host-types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeSections(
  rawSections: unknown,
): AgHubResourceSectionSummary[] | undefined {
  if (!Array.isArray(rawSections)) return undefined;
  return rawSections
    .map((s) => {
      const sRec = asRecord(s);
      const sectionSlug =
        typeof sRec.sectionSlug === "string"
          ? sRec.sectionSlug
          : typeof sRec.slug === "string"
            ? sRec.slug
            : "";
      if (!sectionSlug) return null;
      const heading =
        typeof sRec.heading === "string"
          ? sRec.heading
          : typeof sRec.title === "string"
            ? sRec.title
            : sectionSlug;
      const bodyMd =
        typeof sRec.bodyMd === "string"
          ? sRec.bodyMd
          : typeof sRec.bodyMarkdown === "string"
            ? sRec.bodyMarkdown
            : "";
      const summary =
        typeof sRec.summary === "string" ? sRec.summary : undefined;
      return {
        sectionSlug,
        heading,
        ...(summary !== undefined ? { summary } : {}),
        bodyMd,
      } satisfies AgHubResourceSectionSummary;
    })
    .filter((s): s is AgHubResourceSectionSummary => s !== null);
}

function normalizeResource(raw: unknown): AgHubResourceSummary | null {
  const outer = asRecord(raw);
  // Unwrap `readResource` responses of shape `{ found: true, resource, sections }`
  const rec =
    outer.resource && typeof outer.resource === "object"
      ? asRecord(outer.resource)
      : outer;

  const id = typeof rec.id === "string" ? rec.id : "";
  const contextId = typeof rec.contextId === "string" ? rec.contextId : "";
  const uri = typeof rec.uri === "string" ? rec.uri : "";
  const kind = typeof rec.kind === "string" ? rec.kind : "";
  const title = typeof rec.title === "string" ? rec.title : uri;
  if (!uri || !kind) return null;

  const validKinds = new Set([
    "subject",
    "decision",
    "constraint",
    "preference",
    "open_question",
    "reference",
  ]);
  if (!validKinds.has(kind)) return null;

  const sections = normalizeSections(outer.sections ?? rec.sections);

  return {
    id,
    contextId,
    uri,
    kind: kind as AgHubResourceSummary["kind"],
    title,
    ...(typeof rec.revision === "number" ? { revision: rec.revision } : {}),
    ...(typeof rec.l0Abstract === "string" ? { l0Abstract: rec.l0Abstract } : {}),
    ...(typeof rec.summary === "string" ? { summary: rec.summary } : {}),
    ...(typeof rec.status === "string" ? { status: rec.status } : {}),
    ...(rec.payload && typeof rec.payload === "object"
      ? { payload: rec.payload as Record<string, unknown> }
      : {}),
    ...(sections ? { sections } : {}),
  };
}

/**
 * Extract structured design tokens from AgHub resources (`subjects/design-system`
 * or `constraints/*` containing JSON token blocks or Markdown token tables).
 */
export function extractTokensFromAghubResources(
  resources: readonly AgHubResourceSummary[],
): Array<DesignToken & { sourceUri: string }> {
  const found = new Map<string, DesignToken & { sourceUri: string }>();

  for (const res of resources) {
    // 1. Structured payload tokens (if stored in payload.tokens)
    const payloadTokens = res.payload?.tokens;
    if (Array.isArray(payloadTokens)) {
      for (const rawTok of payloadTokens) {
        const rec = asRecord(rawTok);
        if (typeof rec.name === "string" && typeof rec.value === "string") {
          const category =
            rec.category === "color" ||
            rec.category === "spacing" ||
            rec.category === "typography" ||
            rec.category === "radius" ||
            rec.category === "shadow"
              ? rec.category
              : "other";
          found.set(rec.name, {
            name: rec.name,
            category,
            value: rec.value,
            ...(typeof rec.theme === "string" ? { theme: rec.theme } : {}),
            ...(typeof rec.description === "string"
              ? { description: rec.description }
              : {}),
            sourceUri: res.uri,
          });
        }
      }
    }

    // 2. Markdown token tables (`| `token.name` | color | `#3d63dd` |`)
    const texts: string[] = [];
    if (res.l0Abstract) texts.push(res.l0Abstract);
    if (res.summary) texts.push(res.summary);
    if (typeof res.payload?.rule === "string") {
      texts.push(res.payload.rule);
    }
    if (typeof res.payload?.rationale === "string") {
      texts.push(res.payload.rationale);
    }
    if (typeof res.payload?.statement === "string") {
      texts.push(res.payload.statement);
    }
    if (typeof res.payload?.bodyMd === "string") {
      texts.push(res.payload.bodyMd);
    }
    if (typeof res.payload?.bodyMarkdown === "string") {
      texts.push(res.payload.bodyMarkdown);
    }
    for (const sec of res.sections ?? []) {
      texts.push(sec.bodyMd);
    }

    const combined = texts.join("\n");
    const rowRegex =
      /\|\s*`?([a-zA-Z0-9._-]+)`?\s*\|\s*(color|spacing|typography|radius|shadow|other)\s*\|\s*`?([^|`\n]+?)`?\s*\|/g;
    let match: RegExpExecArray | null = rowRegex.exec(combined);
    while (match !== null) {
      const name = match[1]?.trim();
      const category = match[2] as DesignToken["category"];
      const value = match[3]?.trim();
      if (name && value && !found.has(name)) {
        found.set(name, {
          name,
          category,
          value,
          sourceUri: res.uri,
        });
      }
      match = rowRegex.exec(combined);
    }
  }

  return [...found.values()];
}

export class CrystalAghubFeedService {
  constructor(
    private readonly aghub?: AghubCapability,
    private readonly _ai?: AiCapability,
  ) {}

  async getContextFeed(options?: {
    contextId?: string;
    query?: string;
  }): Promise<{
    available: boolean;
    mounts: AgHubMountSummary[];
    activeMount: AgHubMountSummary | null;
    resources: AgHubResourceSummary[];
    tokens: Array<DesignToken & { sourceUri: string }>;
    vfsEnhanced: boolean;
  }> {
    if (!this.aghub) {
      return {
        available: false,
        mounts: [],
        activeMount: null,
        resources: [],
        tokens: [],
        vfsEnhanced: false,
      };
    }

    const mounts = (await this.aghub.listMounts().catch(() => [])).filter(
      (m) => m.context !== null,
    );
    const activeMount = options?.contextId
      ? (mounts.find((m) => m.contextId === options.contextId) ?? null)
      : (mounts.find((m) => m.isPrimary) ?? mounts[0] ?? null);

    let rawResources: unknown[] = [];
    const vfsEnhanced = typeof this.aghub.search === "function";

    if (options?.query && this.aghub.search) {
      const res = await this.aghub
        .search({ query: options.query, limit: 30 })
        .catch(() => []);
      rawResources = Array.isArray(res) ? res : [];
    } else {
      rawResources = await this.aghub
        .listResources({ includeSuperseded: false })
        .catch(() => []);
    }

    let resources = rawResources
      .map(normalizeResource)
      .filter((r): r is AgHubResourceSummary => r !== null);

    if (options?.contextId) {
      resources = resources.filter((r) => r.contextId === options.contextId);
    }

    // Hydrate sections on `subjects/design-system` (and `subjects/ui-*`) via VFS
    // `readResource` when available so Markdown token tables are always discovered.
    if (this.aghub.readResource) {
      for (const res of resources) {
        if (
          res.kind === "subject" &&
          (res.uri.includes("/subjects/design-system") ||
            res.uri.includes("/subjects/ui-"))
        ) {
          const full = await this.aghub
            .readResource({ uri: res.uri })
            .catch(() => null);
          const hydrated = normalizeResource(full);
          if (hydrated?.sections && hydrated.sections.length > 0) {
            res.sections = hydrated.sections;
          }
        }
      }
    }

    const tokens = extractTokensFromAghubResources(resources);

    return {
      available: true,
      mounts,
      activeMount,
      resources,
      tokens,
      vfsEnhanced,
    };
  }

  async computeTokenDrift(
    doc: CrystalDesignDocument,
    contextId?: string,
  ): Promise<{
    drift: TokenDriftItem[];
    aghubTokens: Array<DesignToken & { sourceUri: string }>;
  }> {
    const feed = await this.getContextFeed({ contextId });
    const designMap = new Map(doc.tokens.map((t) => [t.name, t]));
    const aghubMap = new Map(feed.tokens.map((t) => [t.name, t]));
    const drift: TokenDriftItem[] = [];

    for (const [name, agTok] of aghubMap) {
      const dTok = designMap.get(name);
      if (!dTok) {
        drift.push({
          tokenName: name,
          status: "missing_in_design",
          aghubValue: agTok.value,
          sourceUri: agTok.sourceUri,
        });
      } else if (dTok.value.toLowerCase() !== agTok.value.toLowerCase()) {
        drift.push({
          tokenName: name,
          status: "value_mismatch",
          designValue: dTok.value,
          aghubValue: agTok.value,
          sourceUri: agTok.sourceUri,
        });
      }
    }

    for (const [name, dTok] of designMap) {
      if (!aghubMap.has(name)) {
        drift.push({
          tokenName: name,
          status: "missing_in_aghub",
          designValue: dTok.value,
        });
      }
    }

    return { drift, aghubTokens: feed.tokens };
  }

  async lintDesignAgainstConstraints(
    doc: CrystalDesignDocument,
    contextId?: string,
  ): Promise<ConstraintLintFinding[]> {
    const feed = await this.getContextFeed({ contextId });
    const findings: ConstraintLintFinding[] = [];
    const constraints = feed.resources.filter((r) => r.kind === "constraint");

    const definedColorHexes = new Set(
      [...doc.tokens, ...feed.tokens]
        .filter((t) => t.category === "color")
        .map((t) => t.value.toLowerCase()),
    );

    // Strip <Tokens>...</Tokens> block when scanning for raw hardcoded hexes in layers.
    const bodyWithoutTokens = doc.crystalSource.replace(
      /<Tokens>[\s\S]*?<\/Tokens>/g,
      "",
    );
    const rawHexes = extractHexColors(bodyWithoutTokens);

    for (const constraint of constraints) {
      const text = [
        constraint.title,
        constraint.l0Abstract ?? "",
        typeof constraint.payload?.rule === "string"
          ? constraint.payload.rule
          : "",
        typeof constraint.payload?.rationale === "string"
          ? constraint.payload.rationale
          : "",
        typeof constraint.payload?.statement === "string"
          ? constraint.payload.statement
          : "",
      ]
        .join(" ")
        .toLowerCase();

      if (
        (text.includes("token") ||
          text.includes("one accent") ||
          text.includes("palette") ||
          text.includes("brand color")) &&
        rawHexes.length > 0
      ) {
        const unbound = rawHexes.filter((hex) => !definedColorHexes.has(hex));
        for (const hex of unbound) {
          findings.push({
            id: `lint-hex-${hex.slice(1)}-${slugifyAscii(constraint.uri, "c", 16)}`,
            severity: "warning",
            constraintUri: constraint.uri,
            constraintTitle: constraint.title,
            message: `Unbound raw color "${hex}" found in canvas layers; bind to a semantic token defined in AgHub/TokenStore.`,
            target: hex,
          });
        }
      }
    }

    const { drift } = await this.computeTokenDrift(doc, contextId);
    for (const item of drift) {
      if (item.status === "value_mismatch") {
        findings.push({
          id: `lint-drift-${slugifyAscii(item.tokenName, "tok", 24)}`,
          severity: "warning",
          constraintUri:
            item.sourceUri ?? "aghub://contexts/primary/subjects/design-system",
          constraintTitle: "Design Token Drift",
          message: `Token "${item.tokenName}" is "${item.designValue}" in Crystal vs "${item.aghubValue}" in AgHub.`,
          target: item.tokenName,
        });
      }
    }

    return findings;
  }

  async planSync(
    doc: CrystalDesignDocument,
    options: {
      contextId?: string;
      mode?: "changeset" | "proposal";
      subjectSlug?: string;
      settledDecision?: SettledDesignDecisionInput;
      includeOpenComments?: boolean;
      triggeredBy?: "user" | "agent";
    } = {},
  ): Promise<{
    preview: AgHubSyncPreview;
    targetMount: AgHubMountSummary;
    operations: Array<{
      planned: AgHubSyncPlannedOp;
      changesetOp: Record<string, unknown>;
      proposalOp: {
        op: "create" | "update" | "supersede" | "patch_section";
        targetUri: string;
        targetResourceId?: string | null;
        baseRevision?: number | null;
        proposedPayload: Record<string, unknown>;
        facts?: Record<string, unknown>[];
      };
      threadId?: string;
    }>;
  }> {
    if (!this.aghub) {
      throw new Error("AgHub capability is not available in this host context.");
    }

    const feed = await this.getContextFeed({ contextId: options.contextId });
    const targetMount = feed.activeMount;
    if (!targetMount?.context) {
      throw new Error(
        "No AgHub Context is mounted in this Space. Mount an AgHub Context in Aura first.",
      );
    }

    const effectiveMode: "changeset" | "proposal" =
      options.mode === "proposal" ||
      targetMount.mode === "ro" ||
      (options.triggeredBy === "agent" && options.mode !== "changeset")
        ? "proposal"
        : "changeset";

    const contextSlug = targetMount.context.slug;
    const designSlug = slugifyAscii(doc.id, "design", 40);
    const subjectSlug = slugifyAscii(
      options.subjectSlug ?? `ui-${designSlug}`,
      `ui-${designSlug}`,
      48,
    );
    const refSlug = `design-${designSlug}`;
    const subjectUri = `aghub://contexts/${contextSlug}/subjects/${subjectSlug}`;
    const referenceUri = `aghub://contexts/${contextSlug}/references/sources/${refSlug}`;
    const sourceLocator = doc.filePath ?? `crystal-design:${doc.id}`;
    const origin =
      effectiveMode === "changeset" ? "user_confirmed" : "agent_inferred";

    const existingByUri = new Map<string, AgHubResourceSummary>();
    for (const res of feed.resources) {
      if (res.contextId === targetMount.contextId) {
        existingByUri.set(res.uri, res);
      }
    }

    const operations: Array<{
      planned: AgHubSyncPlannedOp;
      changesetOp: Record<string, unknown>;
      proposalOp: {
        op: "create" | "update" | "supersede" | "patch_section";
        targetUri: string;
        targetResourceId?: string | null;
        baseRevision?: number | null;
        proposedPayload: Record<string, unknown>;
        facts?: Record<string, unknown>[];
      };
      threadId?: string;
    }> = [];

    // 1. Living Subject (`subjects/<subjectSlug>`) — concise screen inventory + token table
    const pageSummaryLines = doc.pages.map(
      (p) =>
        `- **${p.name}** (\`${p.id}\`): ${
          p.frameNames.length > 0
            ? p.frameNames.join(", ")
            : `${p.nodeCount} layers`
        }`,
    );
    const tokenRows =
      doc.tokens.length > 0
        ? [
            "| Token | Category | Value | Theme |",
            "| :--- | :--- | :--- | :--- |",
            ...doc.tokens.map(
              (t) =>
                `| \`${t.name}\` | ${t.category} | \`${t.value}\` | ${t.theme ?? "default"} |`,
            ),
          ].join("\n")
        : "_No design tokens declared yet._";

    const subjectAbstract =
      `Crystal UI design "${doc.title}" (${doc.pages.length} page(s), ${doc.tokens.length} token(s), file ${sourceLocator}).`.slice(
        0,
        256,
      );

    const uiDesignBodyMd = [
      `Source: \`${sourceLocator}\` (fingerprint \`${doc.fingerprint}\`, v${doc.version})`,
      "",
      ...pageSummaryLines,
    ].join("\n");

    const subjectSections = [
      {
        sectionSlug: "ui-design",
        heading: "UI Design Structure",
        summary: subjectAbstract.slice(0, 180),
        bodyMd: uiDesignBodyMd,
        position: 0,
      },
      {
        sectionSlug: "tokens",
        heading: "Design Tokens",
        summary: `${doc.tokens.length} semantic design token(s)`,
        bodyMd: tokenRows,
        position: 1,
      },
    ];

    const subjectInnerPayload = {
      codePaths: doc.filePath ? [doc.filePath] : [],
      aliases: [doc.title, `crystal:${doc.id}`],
    };

    const subjectFact = {
      claim: subjectAbstract,
      origin,
      sourceType: "doc_file" as const,
      sourceLocator,
      occurredAt: doc.updatedAt,
      sectionSlug: "ui-design",
    };

    const existingSubject = existingByUri.get(subjectUri);
    if (!existingSubject) {
      operations.push({
        planned: {
          kind: "subject",
          action: "create",
          uri: subjectUri,
          title: `UI Design: ${doc.title}`,
          summary: subjectAbstract,
        },
        changesetOp: {
          op: "create",
          kind: "subject",
          slug: subjectSlug,
          origin,
          provisional: effectiveMode !== "changeset",
          title: `UI Design: ${doc.title}`,
          l0Abstract: subjectAbstract,
          l1Overview: `${uiDesignBodyMd}\n\n## Design Tokens\n\n${tokenRows}`.slice(
            0,
            4_000,
          ),
          payload: subjectInnerPayload,
          occurredAt: doc.updatedAt,
          sections: subjectSections,
          facts: [subjectFact],
        },
        proposalOp: {
          op: "create",
          targetUri: subjectUri,
          targetResourceId: null,
          baseRevision: null,
          proposedPayload: {
            title: `UI Design: ${doc.title}`,
            l0Abstract: subjectAbstract,
            l1Overview: `${uiDesignBodyMd}\n\n## Design Tokens\n\n${tokenRows}`.slice(
              0,
              4_000,
            ),
            payload: subjectInnerPayload,
            occurredAt: doc.updatedAt,
            sections: subjectSections,
          },
          facts: [subjectFact],
        },
      });
    } else {
      operations.push({
        planned: {
          kind: "subject",
          action: "patch_section",
          uri: `${subjectUri}#ui-design`,
          title: `UI Design: ${doc.title} (#ui-design)`,
          summary: subjectAbstract,
        },
        changesetOp: {
          op: "patch_section",
          uri: subjectUri,
          ...(typeof existingSubject.revision === "number"
            ? { baseRevision: existingSubject.revision }
            : {}),
          sectionSlug: "ui-design",
          heading: "UI Design Structure",
          summary: subjectAbstract.slice(0, 180),
          bodyMd: uiDesignBodyMd,
          l0Abstract: subjectAbstract,
          clearStale: true,
          facts: [subjectFact],
        },
        proposalOp: {
          op: "patch_section",
          targetUri: `${subjectUri}#ui-design`,
          targetResourceId: existingSubject.id || null,
          baseRevision: existingSubject.revision ?? null,
          proposedPayload: {
            sectionSlug: "ui-design",
            heading: "UI Design Structure",
            summary: subjectAbstract.slice(0, 180),
            bodyMd: uiDesignBodyMd,
            l0Abstract: subjectAbstract,
          },
          facts: [subjectFact],
        },
      });

      operations.push({
        planned: {
          kind: "subject",
          action: "patch_section",
          uri: `${subjectUri}#tokens`,
          title: `UI Design: ${doc.title} (#tokens)`,
          summary: `${doc.tokens.length} semantic design token(s)`,
        },
        changesetOp: {
          op: "patch_section",
          uri: subjectUri,
          sectionSlug: "tokens",
          heading: "Design Tokens",
          summary: `${doc.tokens.length} semantic design token(s)`,
          bodyMd: tokenRows,
          clearStale: true,
        },
        proposalOp: {
          op: "patch_section",
          targetUri: `${subjectUri}#tokens`,
          targetResourceId: existingSubject.id || null,
          baseRevision: existingSubject.revision ?? null,
          proposedPayload: {
            sectionSlug: "tokens",
            heading: "Design Tokens",
            summary: `${doc.tokens.length} semantic design token(s)`,
            bodyMd: tokenRows,
          },
        },
      });
    }

    // 2. Lightweight File Reference (`references/sources/design-<slug>`)
    const existingRef = existingByUri.get(referenceUri);
    const refAbstract =
      `Crystal design source at ${sourceLocator} (v${doc.version}, fp ${doc.fingerprint}).`.slice(
        0,
        256,
      );
    const refInnerPayload = {
      refKind: "sources" as const,
      provider: "file" as const,
      locator: sourceLocator,
      sourceVersion: `v${doc.version}:${doc.fingerprint}`,
      outcomeSummary: `${doc.pages.length} page(s): ${doc.pages.map((p) => p.id).join(", ")}`,
      relatedUris: [subjectUri],
    };

    operations.push({
      planned: {
        kind: "reference",
        action: existingRef ? "update" : "create",
        uri: referenceUri,
        title: `${doc.title} (.crystal)`,
        summary: `Pointer to ${sourceLocator} (fingerprint ${doc.fingerprint})`,
      },
      changesetOp: existingRef
        ? {
            op: "update",
            uri: referenceUri,
            ...(existingRef.id ? { resourceId: existingRef.id } : {}),
            ...(typeof existingRef.revision === "number"
              ? { baseRevision: existingRef.revision }
              : {}),
            title: `${doc.title} (.crystal)`,
            l0Abstract: refAbstract,
            parentUri: subjectUri,
            origin,
            payload: refInnerPayload,
            occurredAt: doc.updatedAt,
          }
        : {
            op: "create",
            kind: "reference",
            refKind: "sources",
            slug: refSlug,
            parentUri: subjectUri,
            origin,
            provisional: effectiveMode !== "changeset",
            title: `${doc.title} (.crystal)`,
            l0Abstract: refAbstract,
            payload: refInnerPayload,
            occurredAt: doc.updatedAt,
          },
      proposalOp: {
        op: existingRef ? "update" : "create",
        targetUri: referenceUri,
        targetResourceId: existingRef?.id || null,
        baseRevision: existingRef?.revision ?? null,
        proposedPayload: {
          title: `${doc.title} (.crystal)`,
          l0Abstract: refAbstract,
          parentUri: subjectUri,
          payload: refInnerPayload,
          occurredAt: doc.updatedAt,
        },
      },
    });

    // 3. Settled Visual/UX Decision (`decisions/ui-<slug>`) with rejected variations in alternatives[]
    if (options.settledDecision) {
      const decSlug = slugifyAscii(
        `ui-${designSlug}-${options.settledDecision.title}`,
        `ui-${designSlug}-decision`,
        56,
      );
      const decisionUri = `aghub://contexts/${contextSlug}/decisions/${decSlug}`;
      const existingDec = existingByUri.get(decisionUri);
      const decAbstract = options.settledDecision.rationale.slice(0, 240);
      const decInnerPayload = {
        decision: options.settledDecision.title,
        rationale: options.settledDecision.rationale,
        alternatives: (options.settledDecision.alternatives ?? []).map(
          (option) => ({
            option,
            reasonRejected: "Explored on Crystal canvas; not selected.",
          }),
        ),
        consequences: options.settledDecision.consequences ?? [],
      };
      const decFact = {
        claim: `${options.settledDecision.title}: ${options.settledDecision.rationale}`.slice(
          0,
          400,
        ),
        origin,
        sourceType: "doc_file" as const,
        sourceLocator,
        occurredAt: doc.updatedAt,
      };
      operations.push({
        planned: {
          kind: "decision",
          action: existingDec ? "update" : "create",
          uri: decisionUri,
          title: options.settledDecision.title,
          summary: options.settledDecision.rationale.slice(0, 140),
        },
        changesetOp: existingDec
          ? {
              op: "update",
              uri: decisionUri,
              ...(existingDec.id ? { resourceId: existingDec.id } : {}),
              ...(typeof existingDec.revision === "number"
                ? { baseRevision: existingDec.revision }
                : {}),
              title: options.settledDecision.title,
              l0Abstract: decAbstract,
              parentUri: subjectUri,
              origin,
              payload: decInnerPayload,
              occurredAt: doc.updatedAt,
              facts: [decFact],
            }
          : {
              op: "create",
              kind: "decision",
              slug: decSlug,
              parentUri: subjectUri,
              origin,
              provisional: effectiveMode !== "changeset",
              title: options.settledDecision.title,
              l0Abstract: decAbstract,
              payload: decInnerPayload,
              occurredAt: doc.updatedAt,
              facts: [decFact],
            },
        proposalOp: {
          op: existingDec ? "update" : "create",
          targetUri: decisionUri,
          targetResourceId: existingDec?.id || null,
          baseRevision: existingDec?.revision ?? null,
          proposedPayload: {
            title: options.settledDecision.title,
            l0Abstract: decAbstract,
            parentUri: subjectUri,
            payload: decInnerPayload,
            occurredAt: doc.updatedAt,
          },
          facts: [decFact],
        },
      });
    }

    // 4. Open / Resolved Canvas Comment Threads -> `questions/*`
    if (options.includeOpenComments !== false) {
      for (const thread of doc.comments) {
        const firstMsg = thread.messages[0];
        if (!firstMsg) continue;
        const qSlug = slugifyAscii(
          `design-${designSlug}-${thread.id}`,
          `design-${thread.id}`,
          56,
        );
        const questionUri =
          thread.aghubQuestionUri ??
          `aghub://contexts/${contextSlug}/questions/${qSlug}`;
        const existingQ = existingByUri.get(questionUri);

        if (thread.status === "open") {
          const anchorLabel =
            thread.anchor.kind === "node"
              ? `${thread.anchor.pageId}#${thread.anchor.nodeId}`
              : `${thread.anchor.pageId}@(${thread.anchor.x},${thread.anchor.y})`;
          const qTitle = firstMsg.body.slice(0, 90);
          const qAbstract =
            `Canvas review comment on ${anchorLabel}: ${firstMsg.body.slice(0, 180)}`.slice(
              0,
              256,
            );
          const qInnerPayload = {
            question: firstMsg.body,
            context: `Canvas review comment on ${anchorLabel} in "${doc.title}" (thread ${thread.id}).`,
            blockingUris: [subjectUri],
            conflictingResourceIds: [],
          };
          const facts = thread.messages.map((m) => ({
            claim: `${m.author.name}: ${m.body}`,
            origin,
            sourceType: "doc_file" as const,
            sourceLocator: `${sourceLocator}#${anchorLabel}`,
            occurredAt: m.createdAt,
          }));
          operations.push({
            threadId: thread.id,
            planned: {
              kind: "open_question",
              action: existingQ ? "update" : "create",
              uri: questionUri,
              title: qTitle,
              summary: `Open canvas comment on ${anchorLabel}`,
            },
            changesetOp: existingQ
              ? {
                  op: "update",
                  uri: questionUri,
                  ...(existingQ.id ? { resourceId: existingQ.id } : {}),
                  ...(typeof existingQ.revision === "number"
                    ? { baseRevision: existingQ.revision }
                    : {}),
                  title: qTitle,
                  l0Abstract: qAbstract,
                  parentUri: subjectUri,
                  origin,
                  payload: qInnerPayload,
                  occurredAt: thread.updatedAt,
                  facts,
                }
              : {
                  op: "create",
                  kind: "open_question",
                  slug: qSlug,
                  parentUri: subjectUri,
                  origin,
                  provisional: effectiveMode !== "changeset",
                  title: qTitle,
                  l0Abstract: qAbstract,
                  payload: qInnerPayload,
                  occurredAt: thread.createdAt,
                  facts,
                },
            proposalOp: {
              op: existingQ ? "update" : "create",
              targetUri: questionUri,
              targetResourceId: existingQ?.id || null,
              baseRevision: existingQ?.revision ?? null,
              proposedPayload: {
                title: qTitle,
                l0Abstract: qAbstract,
                parentUri: subjectUri,
                payload: qInnerPayload,
                occurredAt: thread.updatedAt,
              },
              facts,
            },
          });
        } else if (thread.status === "resolved" && existingQ) {
          const resolutionSummary =
            thread.messages[thread.messages.length - 1]?.body ??
            "Resolved on Crystal canvas.";
          const resolvedTitle = `Resolved: ${existingQ.title}`.slice(0, 120);
          const resolvedAbstract =
            `Resolved on Crystal canvas: ${resolutionSummary}`.slice(0, 256);
          const resolvedPayload = {
            question: firstMsg.body,
            context: `Resolved on Crystal canvas: ${resolutionSummary}`,
            blockingUris: [],
            conflictingResourceIds: [],
          };
          operations.push({
            threadId: thread.id,
            planned: {
              kind: "open_question",
              action: "supersede",
              uri: questionUri,
              title: existingQ.title,
              summary: "Canvas review thread resolved",
            },
            changesetOp: {
              op: "supersede",
              uri: questionUri,
              ...(existingQ.id ? { resourceId: existingQ.id } : {}),
              ...(typeof existingQ.revision === "number"
                ? { baseRevision: existingQ.revision }
                : {}),
              title: resolvedTitle,
              l0Abstract: resolvedAbstract,
              parentUri: subjectUri,
              origin,
              payload: resolvedPayload,
              occurredAt: thread.updatedAt,
            },
            proposalOp: {
              op: "supersede",
              targetUri: questionUri,
              targetResourceId: existingQ.id || null,
              baseRevision: existingQ.revision ?? null,
              proposedPayload: {
                title: resolvedTitle,
                l0Abstract: resolvedAbstract,
                parentUri: subjectUri,
                payload: resolvedPayload,
                occurredAt: thread.updatedAt,
              },
            },
          });
        }
      }
    }

    const preview: AgHubSyncPreview = {
      contextId: targetMount.context.id,
      contextSlug: targetMount.context.slug,
      contextTitle: targetMount.context.title,
      mountMode: targetMount.mode,
      effectiveMode,
      designId: doc.id,
      fingerprint: doc.fingerprint,
      plannedOperations: operations.map((o) => o.planned),
    };

    return { preview, targetMount, operations };
  }

  async syncDesignToAghub(
    doc: CrystalDesignDocument,
    options: {
      contextId?: string;
      mode?: "changeset" | "proposal";
      subjectSlug?: string;
      settledDecision?: SettledDesignDecisionInput;
      includeOpenComments?: boolean;
      triggeredBy?: "user" | "agent";
    } = {},
  ): Promise<{
    result: AgHubSyncResult;
    questionUriByThreadId: Map<string, string>;
  }> {
    if (!this.aghub) {
      throw new Error("AgHub capability is not available in this host context.");
    }

    const { preview, targetMount, operations } = await this.planSync(
      doc,
      options,
    );
    const sourceLocator = doc.filePath ?? `crystal-design:${doc.id}`;
    const questionUriByThreadId = new Map<string, string>();
    let operationsApplied = 0;
    let proposalsCreated = 0;

    if (preview.effectiveMode === "changeset") {
      await this.aghub.commitChangeset({
        contextId: preview.contextId,
        sourceLocator,
        reason: `Sync Crystal design "${doc.title}" (v${doc.version}, fp ${doc.fingerprint})`,
        operations: operations.map((o) => o.changesetOp),
      });
      operationsApplied = operations.length;
    } else {
      const governanceReason =
        targetMount.mode === "ro"
          ? "ro_mount_suggestion"
          : "unconfirmed_task_inference";
      for (const item of operations) {
        await this.aghub.createProposal({
          contextId: preview.contextId,
          op: item.proposalOp.op,
          targetUri: item.proposalOp.targetUri,
          targetResourceId: item.proposalOp.targetResourceId ?? null,
          baseRevision: item.proposalOp.baseRevision ?? null,
          proposedPayload: item.proposalOp.proposedPayload,
          ...(item.proposalOp.facts ? { facts: item.proposalOp.facts } : {}),
          governanceReason,
          sourceLocator,
        });
        proposalsCreated += 1;
      }
    }

    const decisionUris: string[] = [];
    const questionUris: string[] = [];
    let subjectUri = "";
    let referenceUri = "";

    for (const item of operations) {
      if (item.planned.kind === "subject" && !subjectUri) {
        subjectUri = item.planned.uri.split("#", 1)[0] ?? item.planned.uri;
      }
      if (item.planned.kind === "reference") referenceUri = item.planned.uri;
      if (item.planned.kind === "decision") decisionUris.push(item.planned.uri);
      if (item.planned.kind === "open_question") {
        questionUris.push(item.planned.uri);
        if (item.threadId) {
          questionUriByThreadId.set(item.threadId, item.planned.uri);
        }
      }
    }

    const sync: CrystalAghubSyncRecord = {
      contextId: preview.contextId,
      contextSlug: preview.contextSlug,
      contextTitle: preview.contextTitle,
      mode: preview.effectiveMode,
      syncedAt: new Date().toISOString(),
      fingerprint: doc.fingerprint,
      subjectUri,
      referenceUri,
      decisionUris,
      questionUris,
    };

    return {
      result: {
        sync,
        operationsApplied,
        proposalsCreated,
        plannedOperations: preview.plannedOperations,
      },
      questionUriByThreadId,
    };
  }
}
