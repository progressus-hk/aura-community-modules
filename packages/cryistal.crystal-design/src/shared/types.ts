/**
 * Shared contracts for @aura-community/crystal-design (UI <-> App Host <-> AgHub).
 * Licensed under GNU AGPL-3.0-only.
 */

export type DesignTokenCategory =
  | "color"
  | "spacing"
  | "typography"
  | "radius"
  | "shadow"
  | "other";

export type DesignToken = {
  name: string;
  category: DesignTokenCategory;
  value: string;
  theme?: string;
  description?: string;
};

export type CommentAnchor =
  | { kind: "node"; pageId: string; nodeId: string }
  | { kind: "point"; pageId: string; x: number; y: number };

export type CanvasCommentMessage = {
  id: string;
  author: { kind: "person" | "agent"; name: string };
  body: string;
  createdAt: string;
};

export type CanvasCommentThread = {
  id: string;
  anchor: CommentAnchor;
  status: "open" | "resolved";
  createdAt: string;
  updatedAt: string;
  messages: CanvasCommentMessage[];
  aghubQuestionUri?: string | null;
};

export type CrystalPageSummary = {
  id: string;
  name: string;
  frameNames: string[];
  nodeCount: number;
};

export type CrystalAghubSyncRecord = {
  contextId: string;
  contextSlug: string;
  contextTitle: string;
  mode: "changeset" | "proposal";
  syncedAt: string;
  fingerprint: string;
  subjectUri: string;
  referenceUri: string;
  decisionUris: string[];
  questionUris: string[];
};

export type CrystalDesignDocument = {
  id: string;
  title: string;
  /** Relative path in Space folder (e.g. `designs/checkout.crystal`), or null if folderless. */
  filePath: string | null;
  version: number;
  fingerprint: string;
  updatedAt: string;
  createdAt: string;
  crystalSource: string;
  pages: CrystalPageSummary[];
  tokens: DesignToken[];
  comments: CanvasCommentThread[];
  /** Optional raw Yjs snapshot base64 for lossless CRDT canvas hydration. */
  yjsSnapshotBase64?: string | null;
  aghubSync?: CrystalAghubSyncRecord | null;
};

export type CrystalDesignSummary = Omit<
  CrystalDesignDocument,
  "crystalSource" | "yjsSnapshotBase64"
> & {
  openCommentCount: number;
  tokenCount: number;
  sourceBytes: number;
};

export type AgHubMountSummary = {
  id: string;
  contextId: string;
  contextUri: string;
  mode: "ro" | "rw";
  isPrimary: boolean;
  context: {
    id: string;
    slug: string;
    uri: string;
    title: string;
    charter: string;
    primaryLanguage: string;
    headRevision: number;
  } | null;
};

export type AgHubResourceSectionSummary = {
  sectionSlug: string;
  heading: string;
  summary?: string;
  bodyMd: string;
};

export type AgHubResourceSummary = {
  id: string;
  contextId: string;
  uri: string;
  kind:
    | "subject"
    | "decision"
    | "constraint"
    | "preference"
    | "open_question"
    | "reference";
  title: string;
  revision?: number;
  l0Abstract?: string;
  summary?: string;
  status?: string;
  payload?: Record<string, unknown>;
  sections?: AgHubResourceSectionSummary[];
};

export type ConstraintLintSeverity = "error" | "warning" | "info";

export type ConstraintLintFinding = {
  id: string;
  severity: ConstraintLintSeverity;
  constraintUri: string;
  constraintTitle: string;
  message: string;
  target?: string;
};

export type TokenDriftItem = {
  tokenName: string;
  status: "missing_in_design" | "missing_in_aghub" | "value_mismatch";
  designValue?: string;
  aghubValue?: string;
  sourceUri?: string;
};

export type SettledDesignDecisionInput = {
  title: string;
  rationale: string;
  alternatives?: string[];
  consequences?: string[];
};

export type AgHubSyncPlannedOp = {
  kind: "subject" | "decision" | "constraint" | "open_question" | "reference";
  action: "create" | "update" | "patch_section" | "supersede";
  uri: string;
  title: string;
  summary: string;
};

export type AgHubSyncPreview = {
  contextId: string;
  contextSlug: string;
  contextTitle: string;
  mountMode: "ro" | "rw";
  effectiveMode: "changeset" | "proposal";
  designId: string;
  fingerprint: string;
  plannedOperations: AgHubSyncPlannedOp[];
};

export type AgHubSyncResult = {
  sync: CrystalAghubSyncRecord;
  operationsApplied: number;
  proposalsCreated: number;
  plannedOperations: AgHubSyncPlannedOp[];
};

/**
 * Matches Aura's `deliverableOutputSchema` in `src/shared/api/output-events.ts`.
 */
export type AuraDeliverableOutput = {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  icon?: string;
  version: number;
  producer: { kind: "code-module"; moduleId: string };
  target: {
    tab: string;
    params?: Record<string, unknown>;
  };
  actions?: Array<
    | { kind: "open-target"; label: string }
    | {
        kind: "module-command";
        label: string;
        commandId: string;
        args?: Record<string, unknown>;
        primary?: boolean;
      }
  >;
  autoOpen: boolean;
};

/**
 * WebSocket messages exchanged between the Crystal iframe (`AuraClientHost`)
 * and the Aura App Host `DocumentHub`.
 */
export type WsClientMessage =
  | { type: "subscribe"; designId: string }
  | { type: "unsubscribe"; designId: string }
  | { type: "yjs_update"; designId: string; updateBase64: string }
  | {
      type: "source_update";
      designId: string;
      crystalSource: string;
      tokens?: DesignToken[];
    };

export type WsServerMessage =
  | {
      type: "subscribed";
      designId: string;
      version: number;
      fingerprint: string;
    }
  | {
      type: "design_updated";
      designId: string;
      version: number;
      fingerprint: string;
      origin: "editor" | "agent" | "aghub";
      crystalSource: string;
      tokens: DesignToken[];
      comments: CanvasCommentThread[];
    }
  | {
      type: "yjs_update";
      designId: string;
      updateBase64: string;
      origin: "editor" | "agent";
    }
  | { type: "error"; code: string; message: string };
